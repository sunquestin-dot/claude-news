// Gemini API クライアント（外部依存なし・APIキーはヘッダー送信＆ログ出力禁止）

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const MIN_INTERVAL_MS = Number(process.env.GEMINI_MIN_INTERVAL_MS || 4500);

let lastRequestAt = 0;
let totalCalls = 0;

export function getCallCount() {
  return totalCalls;
}

export function resetCallCount() {
  totalCalls = 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function paceRequest() {
  const now = Date.now();
  const wait = lastRequestAt + MIN_INTERVAL_MS - now;
  if (wait > 0) {
    await sleep(wait);
  }
  lastRequestAt = Date.now();
}

export function extractJsonObject(text) {
  if (typeof text !== "string") {
    throw new Error("Gemini 応答テキストが空です");
  }
  let cleaned = text.trim();
  // Markdown コードブロックを剥がす
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    cleaned = fenced[1].trim();
  }
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned);
}

/**
 * Vertex/Google グラウンディング用リダイレクト URL を元記事 URL へ解決する
 */
export async function resolveGroundingRedirectUrl(url, timeoutMs = 8000) {
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  if (!url.includes("vertexaisearch.cloud.google.com/grounding-api-redirect")) {
    return url;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MorningNewsBot/1.0)" }
    });
    if (!res.url || res.url.includes("vertexaisearch.cloud.google.com")) {
      res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; MorningNewsBot/1.0)" }
      });
    }
    const finalUrl = res.url;
    if (finalUrl && finalUrl.startsWith("https://") && !finalUrl.includes("vertexaisearch.cloud.google.com")) {
      return finalUrl;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gemini generateContent を呼び出し、JSON オブジェクトと（あれば）グラウンディング出典を返す
 */
export async function callGeminiJson({
  apiKey,
  model,
  systemInstruction,
  userPrompt,
  useGrounding = false,
  temperature = 0.2,
  maxOutputTokens = 4096
}) {
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY が設定されていません");
  }

  const endpoint = `${API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const body = {
    system_instruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: "user",
        parts: [{ text: userPrompt }]
      }
    ],
    generationConfig: {
      temperature,
      maxOutputTokens
    }
  };

  if (useGrounding) {
    body.tools = [{ google_search: {} }];
  } else {
    body.generationConfig.responseMimeType = "application/json";
  }

  const maxAttempts = 4;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await paceRequest();
    totalCalls++;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify(body)
      });

      const rawText = await res.text();
      if (!res.ok) {
        // API キーが万が一含まれても出さないよう、ステータスと簡潔なエラーメッセージのみ抽出
        let errMsg = `HTTP ${res.status}`;
        let errStatus = "";
        try {
          const parsed = JSON.parse(rawText);
          if (parsed?.error?.message) errMsg += `: ${parsed.error.message}`;
          if (parsed?.error?.status) errStatus = parsed.error.status;
        } catch {
          // ignore
        }

        const err = new Error(`Gemini API エラー (${model}): ${errMsg}`);
        err.httpStatus = res.status;
        err.apiStatus = errStatus;

        // 429 / 500 / 503 はリトライ（ただし無料枠の Search Grounding 非対応 429 は即フォールバック判定できるよう短縮）
        const retryable = res.status === 429 || res.status === 500 || res.status === 503;
        if (retryable && attempt < maxAttempts) {
          const backoff = useGrounding && res.status === 429
            ? 3000 * attempt
            : Math.min(30000, 4000 * 2 ** (attempt - 1));
          console.warn(`[gemini] リトライ ${attempt}/${maxAttempts - 1} (${res.status}) - ${backoff}ms 待機`);
          await sleep(backoff);
          lastError = err;
          continue;
        }
        throw err;
      }

      const payload = JSON.parse(rawText);
      const candidate = payload?.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      const text = parts
        .filter((p) => typeof p.text === "string" && !p.thought)
        .map((p) => p.text)
        .join("\n")
        .trim();

      if (!text) {
        const reason = candidate?.finishReason || payload?.promptFeedback?.blockReason || "EMPTY";
        throw new Error(`Gemini 応答が空でした (reason=${reason})`);
      }

      const groundingChunks = [];
      const rawChunks = candidate?.groundingMetadata?.groundingChunks ?? [];
      for (const ch of rawChunks) {
        if (ch?.web?.uri) {
          groundingChunks.push({
            title: String(ch.web.title || "").trim(),
            uri: String(ch.web.uri).trim()
          });
        }
      }

      const data = extractJsonObject(text);
      return { data, groundingChunks };
    } catch (err) {
      lastError = err;
      const isNetworkOrParse = !err.httpStatus && attempt < maxAttempts;
      if (isNetworkOrParse) {
        console.warn(`[gemini] 一時エラーのためリトライ ${attempt}/${maxAttempts - 1}: ${err.message}`);
        await sleep(3000 * attempt);
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error("Gemini API 呼び出しに失敗しました");
}
