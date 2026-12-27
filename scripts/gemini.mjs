// Gemini API クライアント（外部依存なし・APIキーはヘッダー送信＆ログ出力禁止）
// モデル別のレート制限ペーシングと上位モデル→フォールバック切替に対応

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const lastCallByModel = new Map();
const callCountsByModel = new Map();

export function getCallCounts() {
  return Object.fromEntries(callCountsByModel.entries());
}

export function getCallCount() {
  let sum = 0;
  for (const n of callCountsByModel.values()) sum += n;
  return sum;
}

export function resetCallCount() {
  callCountsByModel.clear();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getMinIntervalMs(model) {
  if (process.env.GEMINI_MIN_INTERVAL_MS) {
    return Number(process.env.GEMINI_MIN_INTERVAL_MS);
  }
  // Flash-Lite は 15 RPM 目安（4.5秒間隔）、上位モデル (Helium / 3.8 Flash 等) は 5 RPM 目安（13秒間隔）
  if (/flash-lite/i.test(model)) return 4500;
  return 13000;
}

async function paceRequest(model) {
  const interval = getMinIntervalMs(model);
  const last = lastCallByModel.get(model) || 0;
  const wait = last + interval - Date.now();
  if (wait > 0) {
    await sleep(wait);
  }
  lastCallByModel.set(model, Date.now());
}

export function extractJsonObject(text) {
  if (typeof text !== "string") {
    throw new Error("Gemini 応答テキストが空です");
  }
  let cleaned = text.trim();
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
  maxOutputTokens = 16384,
  thinkingLevel = "",
  timeoutMs = 55000
}) {
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY が設定されていません");
  }

  const endpoint = `${API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = {
    temperature,
    maxOutputTokens
  };
  if (thinkingLevel) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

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
    generationConfig
  };

  if (useGrounding) {
    body.tools = [{ google_search: {} }];
  } else {
    body.generationConfig.responseMimeType = "application/json";
  }

  const maxAttempts = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await paceRequest(model);
    callCountsByModel.set(model, (callCountsByModel.get(model) || 0) + 1);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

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

        const retryable = res.status === 429 || res.status === 500 || res.status === 503;
        if (retryable && attempt < maxAttempts) {
          const backoff = useGrounding && res.status === 429
            ? 3000 * attempt
            : Math.min(25000, 4000 * 2 ** (attempt - 1));
          console.warn(`[gemini:${model}] リトライ ${attempt}/${maxAttempts - 1} (${res.status}) - ${backoff}ms 待機`);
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
        throw new Error(`Gemini 応答が空でした (${model}, reason=${reason})`);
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
      return { data, groundingChunks, model };
    } catch (err) {
      lastError = err;
      const isNetworkOrParse = !err.httpStatus && attempt < maxAttempts;
      if (isNetworkOrParse) {
        console.warn(`[gemini:${model}] 一時エラーのためリトライ ${attempt}/${maxAttempts - 1}: ${err.message}`);
        await sleep(3000 * attempt);
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error(`Gemini API 呼び出しに失敗しました (${model})`);
}

/**
 * 候補モデルの優先順位リストを順に試し、混雑 (503) や上限 (429) や未提供 (404) の場合は次へフォールバックする
 */
export async function callGeminiJsonWithFallback({ models, ...rest }) {
  const uniqueModels = [...new Set(models.filter(Boolean))];
  let lastErr = null;
  for (let i = 0; i < uniqueModels.length; i++) {
    const model = uniqueModels[i];
    try {
      return await callGeminiJson({ ...rest, model });
    } catch (err) {
      lastErr = err;
      if (i < uniqueModels.length - 1) {
        console.warn(`[gemini] ${model} で失敗したため ${uniqueModels[i + 1]} へフォールバックします: ${err.message}`);
        continue;
      }
    }
  }
  throw lastErr || new Error("すべてのモデルで Gemini API 呼び出しに失敗しました");
}
