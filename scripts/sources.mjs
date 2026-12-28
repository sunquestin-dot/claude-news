// 分野別の無料ニュース検索（Google News RSS・主要メディアRSS・公式サイト直接取得）
// ＋ 選ばれた記事・イベントの元ページ本文を直接取得して精読データ化するモジュール
// 外部ライブラリ不要（Node.js 22 標準 fetch のみ）

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const decodeEntities = (s = "") =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      try {
        return String.fromCodePoint(Number(n));
      } catch {
        return "";
      }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 16));
      } catch {
        return "";
      }
    })
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .trim();

const stripTags = (html = "") =>
  decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();

const clip = (s = "", max = 260) => (s.length > max ? s.slice(0, max - 1) + "…" : s);

const extractTag = (block, name) => {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decodeEntities(m[1]) : "";
};

const extractAttr = (block, re) => {
  const m = block.match(re);
  return m ? decodeEntities(m[1]) : "";
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchText(url, timeoutMs = 11000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ja,en-US;q=0.8,en;q=0.6"
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentType = res.headers.get("content-type") || "";
    if (/application\/pdf|image\/|audio\/|video\//i.test(contentType)) {
      throw new Error("Binary content");
    }
    return { text: await res.text(), finalUrl: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

export function buildGoogleNewsRssUrl(query, { hl = "ja", gl = "JP", ceid = "JP:ja" } = {}) {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;
}

export function parseRssOrAtom(xml, fallbackSource = "") {
  const isAtom = /<feed[\s>]/i.test(xml);
  const blocks = xml.match(isAtom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi) ?? [];

  return blocks
    .map((b) => {
      let title = extractTag(b, "title");
      const rawLink = isAtom
        ? extractAttr(b, /<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i) ||
          extractAttr(b, /<link[^>]*href=["']([^"']+)["']/i)
        : extractTag(b, "link");
      const pubStr =
        extractTag(b, "published") ||
        extractTag(b, "pubDate") ||
        extractTag(b, "dc:date") ||
        extractTag(b, "updated");
      const timestamp = Date.parse(pubStr) || 0;
      const sourceTag = extractTag(b, "source");
      let source = sourceTag || fallbackSource;

      if (sourceTag && title.endsWith(` - ${sourceTag}`)) {
        title = title.slice(0, -(sourceTag.length + 3)).trim();
      } else if (!source && title.includes(" - ")) {
        const idx = title.lastIndexOf(" - ");
        if (idx > 8 && title.length - idx < 32) {
          source = title.slice(idx + 3).trim();
          title = title.slice(0, idx).trim();
        }
      }

      const rawDesc =
        extractTag(b, "description") ||
        extractTag(b, "summary") ||
        extractTag(b, "content:encoded") ||
        extractTag(b, "content");
      let snippet = stripTags(rawDesc);
      if (snippet === title || snippet.startsWith(title)) {
        snippet = snippet.slice(title.length).trim();
      }

      return {
        title: clip(title, 180),
        url: rawLink.trim(),
        source: source || fallbackSource || "Web",
        publishedAt: timestamp ? new Date(timestamp).toISOString() : "",
        timestamp,
        snippet: clip(snippet, 300)
      };
    })
    .filter((it) => it.title && it.url.startsWith("https://"));
}

let gnewsQueue = Promise.resolve();
let lastGnewsAt = 0;

function paceGoogleNews(fn) {
  const run = gnewsQueue.then(async () => {
    const wait = Math.max(0, 650 - (Date.now() - lastGnewsAt));
    if (wait > 0) await sleep(wait);
    lastGnewsAt = Date.now();
    return fn();
  });
  gnewsQueue = run.catch(() => {});
  return run;
}

async function fetchRssSource(url, fallbackSource, limit = 15) {
  const isGnews = url.includes("news.google.com/");
  const attemptFetch = async () => {
    const { text } = await fetchText(url);
    return parseRssOrAtom(text, fallbackSource).slice(0, limit);
  };
  try {
    return isGnews ? await paceGoogleNews(attemptFetch) : await attemptFetch();
  } catch {
    if (isGnews) {
      await sleep(1800);
      try {
        return await paceGoogleNews(attemptFetch);
      } catch {
        return [];
      }
    }
    return [];
  }
}

const EN_MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
};

/**
 * 日本語・ISO・英語表記（December 24, 2026 等）の日付文字列を JST 基準の { timestamp, publishedAt } に変換する
 */
export function parseFlexibleDate(text = "") {
  if (typeof text !== "string" || !text) return { timestamp: 0, publishedAt: "" };

  // 1) ISO 8601 フル日時（タイムゾーン付き優先）
  const isoFull = text.match(/(202\d-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/);
  if (isoFull) {
    const ts = Date.parse(isoFull[1]);
    if (ts && !Number.isNaN(ts)) {
      return { timestamp: ts, publishedAt: new Date(ts).toISOString() };
    }
  }

  // 2) YYYY年M月D日 / YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD
  const jpOrNum = text.match(/(202\d)[年./-](\d{1,2})[月./-](\d{1,2})(?:日)?(?:\s*(\d{1,2}):(\d{2}))?/);
  if (jpOrNum) {
    const y = Number(jpOrNum[1]);
    const mo = Number(jpOrNum[2]);
    const d = Number(jpOrNum[3]);
    const hh = jpOrNum[4] ? Number(jpOrNum[4]) : 12;
    const mm = jpOrNum[5] ? Number(jpOrNum[5]) : 0;
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+09:00`;
      const ts = Date.parse(iso) || 0;
      if (ts) return { timestamp: ts, publishedAt: new Date(ts).toISOString() };
    }
  }

  // 3) 英語表記: December 24, 2026 / Dec 24 2026
  const enDate = text.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(202\d)\b/i);
  if (enDate) {
    const mo = EN_MONTHS[enDate[1].toLowerCase()];
    const d = Number(enDate[2]);
    const y = Number(enDate[3]);
    if (mo && d >= 1 && d <= 31) {
      const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}T12:00:00Z`;
      const ts = Date.parse(iso) || 0;
      if (ts) return { timestamp: ts, publishedAt: new Date(ts).toISOString() };
    }
  }

  // 4) URL 内の YYYYMMDD（例: /20261227/）
  const compact = text.match(/(?:^|[^\d])(202\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:[^\d]|$)/);
  if (compact) {
    const iso = `${compact[1]}-${compact[2]}-${compact[3]}T12:00:00+09:00`;
    const ts = Date.parse(iso) || 0;
    if (ts) return { timestamp: ts, publishedAt: new Date(ts).toISOString() };
  }

  return { timestamp: 0, publishedAt: "" };
}

/**
 * 記事ページ HTML の meta / JSON-LD / <time> から実際の公開日時を抽出する
 */
export function extractPublishedDateFromHtml(html = "") {
  if (typeof html !== "string" || !html) return { timestamp: 0, publishedAt: "" };

  const patterns = [
    /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:published_time["']/i,
    /<meta[^>]+name=["'](?:pubdate|publishdate|publish-date|date|DC\.date\.issued|cXenseParse:recs:publishtime)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["'](?:pubdate|publishdate|publish-date|date|DC\.date\.issued|cXenseParse:recs:publishtime)["']/i,
    /"datePublished"\s*:\s*"([^"]+)"/i,
    /<time[^>]+datetime=["']([^"']+)["']/i
  ];

  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const parsed = parseFlexibleDate(m[1]);
      if (parsed.timestamp > 0) return parsed;
    }
  }
  return { timestamp: 0, publishedAt: "" };
}

/**
 * 公式サイトの HTML から最近のニュース・イベントリンク一覧を安全に抽出する
 */
async function fetchHtmlLinks({ url, sourceName, baseUrl, linkPattern, excludePattern, filterKeyword, limit = 14 }) {
  try {
    const { text: html, finalUrl } = await fetchText(url);
    const base = baseUrl || finalUrl || url;
    const results = [];
    const seen = new Set();

    const anchorRe = /<a\s+[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(html)) !== null) {
      const href = decodeEntities(m[1]).trim();
      const rawLabel = stripTags(m[2]);
      if (!href || !rawLabel || rawLabel.length < 5) continue;
      if (/^(javascript:|mailto:|tel:)/i.test(href)) continue;

      let absUrl;
      try {
        absUrl = new URL(href, base).href;
      } catch {
        continue;
      }
      if (!absUrl.startsWith("https://")) continue;
      if (linkPattern && !linkPattern.test(absUrl)) continue;
      if (excludePattern && excludePattern.test(absUrl)) continue;
      if (seen.has(absUrl)) continue;

      const ctxStart = Math.max(0, m.index - 220);
      const ctxEnd = Math.min(html.length, m.index + m[0].length + 180);
      const ctx = stripTags(html.slice(ctxStart, ctxEnd));

      if (filterKeyword && !filterKeyword.test(`${rawLabel} ${ctx}`)) {
        continue;
      }

      const parsedDate = parseFlexibleDate(ctx).timestamp ? parseFlexibleDate(ctx) : parseFlexibleDate(absUrl);

      seen.add(absUrl);
      results.push({
        title: clip(rawLabel, 180),
        url: absUrl,
        source: sourceName,
        publishedAt: parsedDate.publishedAt,
        timestamp: parsedDate.timestamp,
        snippet: clip(ctx, 260)
      });
      if (results.length >= limit) break;
    }

    return results;
  } catch {
    return [];
  }
}

/**
 * 記事・公式イベントページの HTML から本文テキスト（段落・テーブル・定義リスト・meta概要）を抽出する
 */
export function extractArticleTextFromHtml(html, maxChars = 2200) {
  if (typeof html !== "string" || !html) return "";

  const metaDesc =
    extractAttr(html, /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
    extractAttr(html, /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i) ||
    extractAttr(html, /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
    extractAttr(html, /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);

  // ノイズ領域を除去
  let cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  // <article> または <main> があれば優先的にスコープを絞る
  const articleMatch = cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const scope =
    (articleMatch && stripTags(articleMatch[1]).length > 180 && articleMatch[1]) ||
    (mainMatch && stripTags(mainMatch[1]).length > 180 && mainMatch[1]) ||
    cleaned;

  // テーブル行・定義リスト・見出し・段落を構造を保って読みやすくテキスト化
  const formatted = decodeEntities(
    scope
      .replace(/<\/(tr|dt|dd|p|li|h[1-6]|div|section|br)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(th|td)>/gi, "：")
      .replace(/<[^>]+>/g, " ")
  );

  const lines = formatted
    .split(/\n+/)
    .map((l) => l.replace(/[ \t]+/g, " ").replace(/：+/g, "：").trim())
    .filter((l) => l.length >= 6 && !/^(メニュー|トップへ|閉じる|ホーム|検索|シェア|ツイート|ログイン|会員登録|広告|PR)$/.test(l));

  // 重複行を省いて連結
  const uniqueLines = [];
  const seen = new Set();
  if (metaDesc && metaDesc.length >= 15) {
    uniqueLines.push(`【概要】${metaDesc}`);
    seen.add(metaDesc.slice(0, 40));
  }
  for (const line of lines) {
    const key = line.slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueLines.push(line);
    if (uniqueLines.join("\n").length >= maxChars) break;
  }

  return clip(uniqueLines.join("\n"), maxChars);
}

/**
 * 単一 URL から記事本文と実際の公開日時を安全にフェッチして抽出する
 */
export async function fetchArticlePage(url, maxChars = 2400) {
  if (!url || !url.startsWith("https://") || url.includes("news.google.com/")) {
    return { body: "", actualPublishedAt: "", actualTimestamp: 0 };
  }
  try {
    const { text: html } = await fetchText(url, 9000);
    const body = extractArticleTextFromHtml(html, maxChars);
    const pub = extractPublishedDateFromHtml(html);
    return {
      body,
      actualPublishedAt: pub.publishedAt,
      actualTimestamp: pub.timestamp
    };
  } catch {
    return { body: "", actualPublishedAt: "", actualTimestamp: 0 };
  }
}

export async function fetchArticleBody(url, maxChars = 2400) {
  const { body } = await fetchArticlePage(url, maxChars);
  return body;
}

/**
 * 複数アイテムの元ページ本文と実際の公開日時を並列数制限付きで取得して付与する
 */
export async function enrichItemsWithBodies(items, { concurrency = 5, maxChars = 2400 } = {}) {
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = items[idx++];
      if (!current || current.body) continue;
      const targetUrl = current.url || current.sources?.[0]?.url;
      if (!targetUrl) continue;
      const { body, actualPublishedAt, actualTimestamp } = await fetchArticlePage(targetUrl, maxChars);
      if (body && body.length > (current.snippet?.length || 0)) {
        current.body = body;
      }
      if (actualTimestamp > 0) {
        current.actualTimestamp = actualTimestamp;
        current.actualPublishedAt = actualPublishedAt;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return items;
}

/**
 * PERSONAL_CONTEXT から地域・イベント検索用の補助語をメモリ上だけで抽出する（ログには一切出さない）
 */
function extractPrivateBoostKeywords(personalContext = "") {
  if (!personalContext || typeof personalContext !== "string") {
    return { areaTerms: [], outingTerms: [], ageTerms: [] };
  }
  const areaTerms = [];
  const wardMatches = personalContext.match(/[一-龥ぁ-んァ-ヶ]{1,5}区/g) ?? [];
  for (const w of wardMatches) {
    if (!areaTerms.includes(w) && w !== "札幌市") areaTerms.push(w);
  }
  const lineMatches = personalContext.match(/(?:地下鉄[一-龥ァ-ヶ]+線|JR[一-龥ァ-ヶ]*線?)/g) ?? [];
  for (const l of lineMatches) {
    if (!areaTerms.includes(l)) areaTerms.push(l);
  }

  const outingTerms = [];
  // 一般的な施設カテゴリ語やカタカナ複合語を PERSONAL_CONTEXT から動的に拾う（ログ非出力）
  const facilityMatches =
    personalContext.match(
      /[一-龥ぁ-んァ-ヶー]{2,12}(?:動物園|科学館|公園|児童会館|博物館|美術館|水族館|図書館|モール|プラザ|センター)|[ァ-ヶー]{4,14}/g
    ) ?? [];
  for (const f of facilityMatches) {
    if (!outingTerms.includes(f) && !/^(イベント|アクセス|スポット|エリア|キッズ)$/.test(f)) {
      outingTerms.push(f);
    }
  }

  const ageTerms = [];
  if (/未就学|幼児|歳|子ども|親子|キッズ/.test(personalContext)) {
    ageTerms.push("未就学児", "親子", "キッズ", "幼児");
  }

  return {
    areaTerms: areaTerms.slice(0, 4),
    outingTerms: outingTerms.slice(0, 6),
    ageTerms: ageTerms.slice(0, 4)
  };
}

function dedupeAndFilter(items, { cutoffMs = 0, allowUndated = false, maxItems = 30 } = {}) {
  const seenUrl = new Set();
  const seenTitle = new Set();
  const out = [];

  for (const it of items) {
    if (!it || !it.url || !it.url.startsWith("https://") || !it.title) continue;
    const normTitle = it.title.replace(/\s+/g, "").slice(0, 45);
    if (seenUrl.has(it.url) || seenTitle.has(normTitle)) continue;
    if (cutoffMs > 0) {
      if (it.timestamp > 0 && it.timestamp < cutoffMs) continue;
      if (it.timestamp === 0 && !allowUndated) continue;
    }
    seenUrl.add(it.url);
    seenTitle.add(normTitle);
    out.push(it);
  }

  out.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  return out.slice(0, maxItems);
}

/**
 * 選択された Google News RSS URL を元記事の正規 URL へ解決する
 */
export async function decodeGoogleNewsUrl(url, timeoutMs = 9000) {
  if (typeof url !== "string" || !url.startsWith("https://news.google.com/")) {
    return url;
  }

  const idMatch = url.match(/\/(?:rss\/)?articles\/([^?]+)/);
  if (!idMatch) return url;
  const articleId = idMatch[1];

  // 1) レガシー Base64 Protobuf 内に平文 URL があるケース（varint 長さで正確に切り出す）
  try {
    const b64 = articleId.replace(/-/g, "+").replace(/_/g, "/");
    const buf = Buffer.from(b64, "base64");
    const httpIdx = buf.indexOf("https://");
    if (httpIdx > 0) {
      let urlLen = buf[httpIdx - 1];
      if (httpIdx >= 2 && (buf[httpIdx - 2] & 0x80) !== 0) {
        urlLen = (buf[httpIdx - 2] & 0x7f) | (buf[httpIdx - 1] << 7);
      }
      if (urlLen > 10 && httpIdx + urlLen <= buf.length) {
        const candidate = buf.subarray(httpIdx, httpIdx + urlLen).toString("utf8");
        if (
          candidate.startsWith("https://") &&
          !/[\s\x00-\x1f\x7f]/.test(candidate) &&
          !candidate.includes("news.google.com") &&
          !candidate.includes("AU_yqL")
        ) {
          return candidate;
        }
      }
    }
  } catch {
    // 次へ
  }

  // 2) 2-step batchexecute (Fbv4je) デコード
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const pageRes = await fetch(`https://news.google.com/rss/articles/${articleId}`, {
      headers: { "User-Agent": UA },
      signal: controller.signal
    });
    if (!pageRes.ok) return url;
    const html = await pageRes.text();
    const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
    const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
    if (!sg || !ts) return url;

    const inner = JSON.stringify([
      "garturlreq",
      [["X", "X", ["X", "X"], null, null, 1, 1, "JP:ja", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
      articleId,
      Number(ts),
      sg
    ]);
    const fReq = JSON.stringify([[["Fbv4je", inner, null, "generic"]]]);
    const rpcRes = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "User-Agent": UA
      },
      body: `f.req=${encodeURIComponent(fReq)}`,
      signal: controller.signal
    });
    if (!rpcRes.ok) return url;
    const rpcText = await rpcRes.text();
    const resolved = parseBatchexecuteUrl(rpcText);
    if (resolved && resolved.startsWith("https://") && !resolved.includes("news.google.com")) {
      return resolved;
    }
    return url;
  } catch {
    return url;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Google News batchexecute (Fbv4je) レスポンスから元記事 URL を安全に取り出す
 */
export function parseBatchexecuteUrl(rpcText = "") {
  if (typeof rpcText !== "string" || !rpcText) return "";

  // 1) 行ごとの JSON パース（\u003d, \u0026, \/ などのエスケープを厳密に展開）
  for (const line of rpcText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("[")) continue;
    try {
      const outer = JSON.parse(trimmed);
      if (!Array.isArray(outer)) continue;
      for (const entry of outer) {
        if (Array.isArray(entry) && entry[0] === "wrb.fr" && typeof entry[2] === "string") {
          const inner = JSON.parse(entry[2]);
          if (Array.isArray(inner) && inner[0] === "garturlres" && typeof inner[1] === "string") {
            return inner[1].trim();
          }
        }
      }
    } catch {
      // 次の行へ
    }
  }

  // 2) フォールバック正規表現（バックスラッシュエスケープ付き URL を途中で切らない）
  const match = rpcText.match(/garturlres\\",\\"(https?:\/\/(?:\\[^"]|[^\\"])+)/);
  if (!match) return "";
  return match[1]
    .replace(/\\{1,2}u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, "/")
    .trim();
}

/**
 * 選ばれたアイテム（または候補）の Google News URL を解決する
 */
export async function resolveItemUrls(items) {
  const urlCache = new Map();
  for (const item of items) {
    if (item?.url && item.url.startsWith("https://news.google.com/")) {
      if (!urlCache.has(item.url)) {
        urlCache.set(item.url, await decodeGoogleNewsUrl(item.url));
        await sleep(320);
      }
      item.url = urlCache.get(item.url);
    }
    if (!Array.isArray(item?.sources)) continue;
    for (const src of item.sources) {
      if (!src?.url || !src.url.startsWith("https://news.google.com/")) continue;
      if (!urlCache.has(src.url)) {
        urlCache.set(src.url, await decodeGoogleNewsUrl(src.url));
        await sleep(320);
      }
      src.url = urlCache.get(src.url);
    }
  }
  return items;
}

/**
 * 分野ごとの候補記事リストを収集する
 */
export async function collectCategoryCandidates(categoryKey, ctx) {
  const { nowMs, isMonday, personalContext = "" } = ctx;
  const newsHours = isMonday ? 72 : 24;
  // 鮮度を厳守するためマージンは2時間のみ（通常26時間・月曜74時間）
  const newsCutoffMs = nowMs - (newsHours + 2) * 3600 * 1000;
  const whenParam = isMonday ? "when:3d" : "when:1d";
  const privateTerms = extractPrivateBoostKeywords(personalContext);

  switch (categoryKey) {
    case "ai": {
      const OLSHANSK = "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/";
      const tasks = [
        // Google AI エコシステム公式＆最新報道を最厚で収集
        fetchRssSource("https://blog.google/technology/ai/rss/", "Google AI Blog", 12),
        fetchRssSource("https://blog.google/technology/developers/rss/", "Google Developers Blog", 10),
        fetchRssSource("https://deepmind.google/blog/rss.xml", "Google DeepMind", 12),
        fetchHtmlLinks({
          url: "https://antigravity.google/docs/changelog/",
          sourceName: "Google Antigravity Changelog",
          linkPattern: /^https:\/\/antigravity\.google\//,
          limit: 8
        }),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `("Google Antigravity" OR Gemini OR NotebookLM OR "Google AI" OR "Google DeepMind" OR "Vertex AI" OR "AI Studio") ${whenParam}`
          ),
          "Google News (Google AI)",
          20
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `("Google Antigravity" OR "Google Gemini" OR "Google DeepMind" OR NotebookLM OR "Google AI Studio") ${whenParam}`,
            { hl: "en-US", gl: "US", ceid: "US:en" }
          ),
          "Google News (Google AI EN)",
          16
        ),
        // Claude / Claude Code・その他主要LLM
        fetchRssSource("https://github.com/anthropics/claude-code/releases.atom", "Claude Code GitHub", 10),
        fetchRssSource(OLSHANSK + "feed_anthropic_news.xml", "Anthropic News", 8),
        fetchRssSource(OLSHANSK + "feed_anthropic_engineering.xml", "Anthropic Engineering", 8),
        fetchRssSource(
          buildGoogleNewsRssUrl(`("Claude Code" OR Anthropic OR "AIエージェント" OR "コーディングエージェント" OR OpenAI) ${whenParam}`),
          "Google News (AI)",
          16
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(`("Claude Code" OR Anthropic) ${whenParam}`, {
            hl: "en-US",
            gl: "US",
            ceid: "US:en"
          }),
          "Google News (AI EN)",
          10
        ),
        fetchRssSource("https://rss.itmedia.co.jp/rss/2.0/aiplus.xml", "ITmedia AI+", 12),
        fetchRssSource("https://cloud.watch.impress.co.jp/data/rss/1.0/clw/feed.rdf", "クラウド Watch", 12),
        fetchRssSource("https://forest.watch.impress.co.jp/data/rss/1.0/wf/feed.rdf", "窓の杜", 10)
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        maxItems: 48,
        filterFn: (it) => {
          if (it.source === "クラウド Watch" || it.source === "窓の杜") {
            return /AI|Gemini|Google|Antigravity|NotebookLM|DeepMind|Vertex|Claude|Anthropic|OpenAI|Copilot|LLM|エージェント|MCP|GPT/i.test(
              `${it.title} ${it.snippet}`
            );
          }
          if (/Yahoo!ファイナンス|株価・株式情報/.test(`${it.source} ${it.title}`)) return false;
          return true;
        }
      });
    }

    case "tech": {
      const tasks = [
        fetchRssSource(
          "https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=ja&gl=JP&ceid=JP:ja",
          "Google News Tech",
          16
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `(IT業界 OR スタートアップ OR 半導体 OR 新製品 OR "クラウドサービス" OR AWS OR Azure OR Apple) -クラウドファンディング -CAMPFIRE -READYFOR ${whenParam}`
          ),
          "Google News",
          14
        ),
        fetchRssSource("https://www.publickey1.jp/atom.xml", "Publickey", 12),
        fetchRssSource("https://rss.itmedia.co.jp/rss/2.0/news_bursts.xml", "ITmedia NEWS", 12),
        fetchRssSource("https://www.watch.impress.co.jp/data/rss/1.0/ipw/feed.rdf", "Impress Watch", 12),
        fetchRssSource("https://pc.watch.impress.co.jp/data/rss/1.0/pcw/feed.rdf", "PC Watch", 10),
        fetchRssSource("https://cloud.watch.impress.co.jp/data/rss/1.0/clw/feed.rdf", "クラウド Watch", 10)
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 36,
        filterFn: (it) => !/CAMPFIRE|READYFOR|Makuake|クラウドファンディング/i.test(`${it.source} ${it.title}`)
      });
    }

    case "domestic": {
      const tasks = [
        fetchRssSource("https://www.nhk.or.jp/rss/news/cat0.xml", "NHKニュース", 14),
        fetchRssSource("https://www.nhk.or.jp/rss/news/cat4.xml", "NHK政治", 10),
        fetchRssSource("https://www.nhk.or.jp/rss/news/cat1.xml", "NHK社会", 10),
        fetchRssSource(
          "https://news.google.com/rss/headlines/section/topic/NATION?hl=ja&gl=JP&ceid=JP:ja",
          "Google News 国内",
          14
        )
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 32
      });
    }

    case "hokkaido": {
      const tasks = [
        fetchRssSource(
          buildGoogleNewsRssUrl(`(札幌 OR 北海道) (北海道新聞 OR HTB OR HBC OR STV OR UHB OR TVh OR NHK札幌) ${whenParam}`),
          "Google News 北海道",
          18
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(`札幌 (市政 OR JR北海道 OR 地下鉄 OR 除雪 OR 大雪 OR 天気 OR 災害 OR 経済) ${whenParam}`),
          "Google News 札幌",
          16
        ),
        fetchHtmlLinks({
          url: "https://www.city.sapporo.jp/",
          sourceName: "札幌市公式",
          linkPattern: /^https:\/\/www\.city\.sapporo\.jp\//,
          limit: 12
        })
      ];
      if (privateTerms.areaTerms.length > 0) {
        const areaQuery = `札幌 (${privateTerms.areaTerms.slice(0, 3).join(" OR ")}) ${whenParam}`;
        tasks.push(fetchRssSource(buildGoogleNewsRssUrl(areaQuery), "Google News 地域", 12));
      }
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 34
      });
    }

    case "ntt_nexia": {
      const weekCutoffMs = nowMs - 8 * 24 * 3600 * 1000;
      const tasks = [
        fetchRssSource(
          buildGoogleNewsRssUrl(`("NTTネクシア" OR "エヌ・ティ・ティ・ネクシア" OR "NTT Nexia") when:7d`),
          "Google News",
          15
        ),
        // トップページに最新の /information/info/ お知らせ一覧が出るため直接監視
        fetchHtmlLinks({
          url: "https://www.ntt-nexia.co.jp/",
          sourceName: "NTTネクシア公式",
          linkPattern: /^https:\/\/www\.ntt-nexia\.co\.jp\/information\//,
          excludePattern: /\/information\/?$/,
          limit: 15
        }),
        fetchHtmlLinks({
          url: "https://www.ntt-nexia.co.jp/information/",
          sourceName: "NTTネクシア公式",
          linkPattern: /^https:\/\/www\.ntt-nexia\.co\.jp\/information\//,
          excludePattern: /\/information\/?$/,
          limit: 15
        }),
        fetchHtmlLinks({
          url: "https://www.ntt-nexia.co.jp/recruit/",
          sourceName: "NTTネクシア採用",
          linkPattern: /^https:\/\/www\.ntt-nexia\.co\.jp\/recruit\//,
          excludePattern: /\/recruit\/?$/,
          limit: 8
        }),
        fetchHtmlLinks({
          url: "https://www.ntt-east.co.jp/info/group.html",
          sourceName: "NTT東日本グループ発表",
          filterKeyword: /ネクシア|Nexia/i,
          limit: 10
        }),
        fetchHtmlLinks({
          url: "https://group.ntt/jp/newsrelease/",
          sourceName: "NTTグループ公式",
          filterKeyword: /ネクシア|Nexia/i,
          limit: 8
        })
      ];
      const all = (await Promise.all(tasks)).flat();
      // 常設の採用案内ページ等の日付不明リンクを弾き、過去7日以内の日付が確認できる情報のみ残す
      return dedupeAndFilter(all, { cutoffMs: weekCutoffMs, allowUndated: false, maxItems: 20 });
    }

    case "ntt_group": {
      // スポーツ部・株価・dメニュー無関係記事を除外し、NTTグループ各社の事業・技術・公式発表を厚く収集
      const nttNoiseExclude = "-バドミントン -バレー -ラグビー -野球 -サッカー -dメニュー -ｄメニュー -株価 -信用残";
      const nttKeywordRe = /NTT|ＮＴＴ|ドコモ|docomo|IOWN|ネクシア|ahamo|irumo|eximo|d払い|dポイント|エヌ・ティ・ティ/i;
      const tasks = [
        fetchRssSource(
          buildGoogleNewsRssUrl(`("NTTドコモ" OR "ドコモビジネス" OR "NTT" 発表 OR "NTT" 社長) ${nttNoiseExclude} ${whenParam}`),
          "Google News NTT",
          18
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(`("NTT東日本" OR "NTT西日本" OR "NTTデータ" OR "IOWN" OR "NTTコミュニケーションズ") ${nttNoiseExclude} ${whenParam}`),
          "Google News NTT",
          18
        ),
        fetchRssSource("https://k-tai.watch.impress.co.jp/data/rss/1.0/ktw/feed.rdf", "ケータイ Watch", 16),
        fetchRssSource("https://cloud.watch.impress.co.jp/data/rss/1.0/clw/feed.rdf", "クラウド Watch", 14),
        fetchHtmlLinks({
          url: "https://www.docomo.ne.jp/info/news_release/",
          sourceName: "NTTドコモ公式",
          linkPattern: /^https:\/\/www\.docomo\.ne\.jp\/info\/news_release\//,
          excludePattern: /\/news_release\/?$/,
          limit: 12
        }),
        fetchHtmlLinks({
          url: "https://www.nttdata.com/jp/ja/news/",
          sourceName: "NTTデータ公式",
          linkPattern: /^https:\/\/www\.nttdata\.com\/jp\/ja\/news\//,
          excludePattern: /\/news\/?$/,
          limit: 12
        }),
        fetchHtmlLinks({
          url: "https://www.ntt-west.co.jp/news/",
          sourceName: "NTT西日本公式",
          linkPattern: /^https:\/\/www\.ntt-west\.co\.jp\/news\//,
          excludePattern: /\/news\/?$/,
          limit: 10
        }),
        fetchHtmlLinks({
          url: "https://www.ntt-east.co.jp/info/group.html",
          sourceName: "NTT東日本グループ",
          limit: 10
        }),
        fetchHtmlLinks({
          url: "https://group.ntt/jp/newsrelease/",
          sourceName: "NTTグループ公式",
          linkPattern: /^https:\/\/group\.ntt\/jp\/newsrelease\//,
          limit: 10
        })
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 36,
        filterFn: (it) => {
          const text = `${it.title} ${it.snippet}`;
          if (/Yahoo!ファイナンス|株価・株式情報|信用残ランキング|バドミントン|全日本総合|ラグビー|リーグワン|を振り返る/i.test(`${it.source} ${it.title}`)) {
            return false;
          }
          if (/dメニュー|ｄメニュー|ケータイ Watch|クラウド Watch/i.test(it.source)) {
            return nttKeywordRe.test(text);
          }
          return true;
        }
      });
    }

    case "cx": {
      const tasks = [
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `("コールセンター" OR "コンタクトセンター" OR "カスタマーエクスペリエンス") -ごみ収集 -ゴミ収集 -粗大ごみ ${whenParam}`
          ),
          "Google News CX",
          16
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `("コンタクトセンター" OR "カスタマーサポート" OR "BPO" OR "Zendesk" OR "Genesys" OR "PKSHA") (AI OR 生成AI OR 音声認識 OR 導入 OR 連携) -ごみ収集 ${whenParam}`
          ),
          "Google News CX AI",
          16
        )
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 28,
        filterFn: (it) => !/ごみ収集|ゴミ収集|粗大ごみ/.test(it.title)
      });
    }

    case "game": {
      const tasks = [
        // FF14 公式 Lodestone RSS（トピックス＆お知らせ）
        fetchRssSource("https://jp.finalfantasyxiv.com/lodestone/news/topics.xml", "FF14 Lodestone公式", 12),
        fetchRssSource("https://jp.finalfantasyxiv.com/lodestone/news/news.xml", "FF14 Lodestoneお知らせ", 10),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `("FF14" OR "ファイナルファンタジーXIV" OR "ファイナルファンタジー14" OR "FFXIV") -YouTube ${whenParam}`
          ),
          "Google News FF14",
          16
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `("スクウェア・エニックス" OR "スクエニ" OR "ドラゴンクエスト" OR "ファイナルファンタジー" OR "キングダムハーツ" OR "ニーア") -FF14 -YouTube ${whenParam}`
          ),
          "Google News スクエニ",
          16
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(`ゲーム (新作 OR 発表 OR 発売 OR 任天堂 OR PlayStation OR Steam OR Switch) ${whenParam}`),
          "Google News ゲーム",
          16
        ),
        fetchRssSource("https://automaton-media.com/feed/", "AUTOMATON", 12),
        fetchRssSource("https://www.4gamer.net/rss/index.xml", "4Gamer.net", 12),
        fetchRssSource("https://game.watch.impress.co.jp/data/rss/1.0/gmw/feed.rdf", "GAME Watch", 12)
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 46,
        filterFn: (it) => {
          if (/YouTube/i.test(it.source)) return false;
          if (/が発売された日です|を振り返る|今日は何の日|画像\d+\s*\//.test(it.title)) return false;
          // 海外DC単体の緊急メンテなど日本プレイヤーに関係薄い細かい告知を除外
          if (
            it.source === "FF14 Lodestoneお知らせ" &&
            /^\[(Primal|Aether|Crystal|Dynamis|Chaos|Light|Materia)\]/i.test(it.title)
          ) {
            return false;
          }
          return true;
        }
      });
    }

    case "parenting": {
      const parentingRe = /子ども|子供|育児|子育て|保育|幼児|乳幼児|小児|学校|教育|予防接種|インフル|RSウイルス|児童|出産|妊娠|少子化|こども家庭庁/i;
      const tasks = [
        fetchHtmlLinks({
          url: "https://www.cfa.go.jp/news/",
          sourceName: "こども家庭庁公式",
          linkPattern: /^https:\/\/www\.cfa\.go\.jp\//,
          excludePattern: /\/news\/?$/,
          limit: 12
        }),
        fetchRssSource("https://www.nhk.or.jp/rss/news/cat2.xml", "NHK 暮らし", 18),
        fetchRssSource("https://www.nhk.or.jp/rss/news/cat3.xml", "NHK 科学・医療", 18),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `(子育て OR 育児 OR 保育 OR 教育 OR こども家庭庁) (制度 OR 政策 OR 支援 OR 研究 OR 話題) -漫画 -マンガ -コミック ${whenParam}`
          ),
          "Google News 子育て",
          18
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `(少子化対策 OR 児童手当 OR 保育園 OR 小児医療 OR 予防接種) -漫画 -マンガ ${whenParam}`
          ),
          "Google News 育児",
          14
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `(子ども OR 幼児 OR 育児 OR 保育 OR 小児科) (支援 OR 無償化 OR 手当 OR 予防 OR 注意 OR 対策) -漫画 -マンガ ${whenParam}`
          ),
          "Google News 子育て支援",
          14
        )
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: newsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 34,
        filterFn: (it) => {
          if (/漫画|マンガ|コミック|画像\d+\s*\//.test(it.title)) return false;
          if (it.source === "NHK 暮らし" || it.source === "NHK 科学・医療") {
            return parentingRe.test(`${it.title} ${it.snippet}`);
          }
          return true;
        }
      });
    }

    case "deals": {
      const dealsCutoffMs = nowMs - 10 * 24 * 3600 * 1000;
      const saleWordRe = /セール|初売り|割引|OFF|オフ|無料配布|キャンペーン|ポイント|福袋|値下げ|期間限定価格|タイムセール|Amazon|楽天|ニトリ/i;
      const tasks = [
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `(Amazon OR アマゾン) (セール OR 初売り OR タイムセール OR スマイルSALE OR ポイントアップ OR 福袋) -YouTube when:5d`
          ),
          "Google News Amazon",
          16
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `("楽天市場" OR "楽天ブックス" OR "楽天トラベル" OR "お買い物マラソン" OR "楽天スーパーSALE" OR "楽天" 初売り) (セール OR 初売り OR キャンペーン OR ポイント OR 割引) -YouTube when:7d`
          ),
          "Google News 楽天",
          16
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `ニトリ (セール OR 初売り OR 値下げ OR キャンペーン OR 期間限定価格 OR 福袋) -YouTube when:10d`
          ),
          "Google News ニトリ",
          14
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(
            `(Steam OR ニンテンドーeショップ OR "PlayStation Store" OR "Epic Games") (セール OR 無料配布 OR オフ) -YouTube when:5d`
          ),
          "Google News ゲームセール",
          16
        ),
        fetchRssSource("https://www.watch.impress.co.jp/data/rss/1.0/ipw/feed.rdf", "Impress Watch", 12),
        fetchRssSource("https://game.watch.impress.co.jp/data/rss/1.0/gmw/feed.rdf", "GAME Watch", 12),
        fetchRssSource("https://kaden.watch.impress.co.jp/data/rss/1.0/kdw/feed.rdf", "家電 Watch", 10)
      ];
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: dealsCutoffMs,
        allowUndated: false,
        requireJapanese: true,
        maxItems: 42,
        filterFn: (it) => {
          if (/YouTube|Yahoo!ファイナンス|株価/i.test(`${it.source} ${it.title}`)) return false;
          if (/画像\d+\s*\/|を振り返る/.test(it.title)) return false;
          if (/Watch$/.test(it.source)) {
            return saleWordRe.test(`${it.title} ${it.snippet}`);
          }
          return true;
        }
      });
    }

    case "outing": {
      const eventPubCutoffMs = nowMs - 45 * 24 * 3600 * 1000;
      const tasks = [
        fetchHtmlLinks({
          url: "https://www.sapporo.travel/event/",
          sourceName: "ようこそさっぽろ",
          linkPattern: /^https:\/\/www\.sapporo\.travel\/event\//,
          excludePattern: /\/event\/?$/,
          limit: 18
        }),
        fetchHtmlLinks({
          url: "https://www.visit-hokkaido.jp/event/",
          sourceName: "北海道公式観光",
          linkPattern: /^https:\/\/www\.visit-hokkaido\.jp\/event\//,
          excludePattern: /\/event\/?$/,
          filterKeyword: /札幌/,
          limit: 12
        }),
        fetchHtmlLinks({
          url: "https://kosodate.city.sapporo.jp/event/calendar.html",
          sourceName: "さっぽろ子育て情報サイト",
          linkPattern: /^https:\/\/kosodate\.city\.sapporo\.jp\/event\//,
          excludePattern: /calendar\.html|index\.html$/,
          limit: 18
        }),
        fetchHtmlLinks({
          url: "https://www.city.sapporo.jp/cgi-bin/event_cal_multi/calendar.cgi?type=1",
          sourceName: "札幌市イベントカレンダー",
          linkPattern: /^https:\/\/www\.city\.sapporo\.jp\//,
          excludePattern: /calendar\.cgi|index\.html$/,
          limit: 18
        }),
        fetchHtmlLinks({
          url: "https://www.city.sapporo.jp/kyoiku/kanko/event/index.html",
          sourceName: "札幌市観光イベント",
          linkPattern: /^https:\/\/www\.city\.sapporo\.jp\//,
          excludePattern: /index\.html$/,
          limit: 10
        }),
        fetchHtmlLinks({
          url: "https://association.sapporo.travel/",
          sourceName: "札幌観光協会",
          linkPattern: /^https:\/\/association\.sapporo\.travel\//,
          limit: 8
        }),
        fetchRssSource(
          buildGoogleNewsRssUrl(`札幌 イベント (親子 OR 子ども OR キッズ OR 幼児 OR 無料 OR 体験) -YouTube when:21d`),
          "Google News 札幌おでかけ",
          18
        ),
        fetchRssSource(
          buildGoogleNewsRssUrl(`札幌 (イベント OR 展示 OR イルミネーション OR まつり OR フェス OR グルメ OR 屋内) (開催 OR 無料 OR 体験) -YouTube when:21d`),
          "Google News 札幌イベント",
          18
        )
      ];
      if (privateTerms.areaTerms.length > 0) {
        const qArea = `札幌 (${privateTerms.areaTerms.slice(0, 3).join(" OR ")}) (イベント OR 子ども OR 遊び OR 開催) -YouTube when:21d`;
        tasks.push(fetchRssSource(buildGoogleNewsRssUrl(qArea), "Google News 地域イベント", 12));
      }
      if (privateTerms.outingTerms.length > 0) {
        const qFac = `札幌 (${privateTerms.outingTerms.slice(0, 4).join(" OR ")}) (イベント OR 開催 OR 体験 OR 展示) -YouTube when:21d`;
        tasks.push(fetchRssSource(buildGoogleNewsRssUrl(qFac), "Google News 施設イベント", 12));
      }
      const all = (await Promise.all(tasks)).flat();
      return dedupeAndFilter(all, {
        cutoffMs: eventPubCutoffMs,
        allowUndated: true,
        requireJapanese: true,
        maxItems: 56,
        filterFn: (it) => !/YouTube|画像\d+\s*\//.test(`${it.source} ${it.title}`)
      });
    }

    default:
      return [];
  }
}
