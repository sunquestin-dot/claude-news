// ブリーフ JSON のスキーマ・品質・ルール検証モジュール

export const SECTION_NAMES = [
  "AI・開発ツール",
  "テック全般",
  "国内",
  "北海道・札幌",
  "NTTグループ",
  "コールセンター・CX",
  "ゲーム",
  "子育て",
  "札幌のおでかけ"
];

export const NEWS_SECTION_NAMES = SECTION_NAMES.slice(0, 8);
export const OUTING_SECTION_NAME = "札幌のおでかけ";
export const NTT_SECTION_NAME = "NTTグループ";
export const NEXIA_TAG = "NTTネクシア";
export const NEXIA_NONE_TEXT = "NTTネクシアの新しい情報はありませんでした";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LABEL_RE = /^\d{4}年\d{1,2}月\d{1,2}日（[日月火水木金土]）$/;
const FORBIDDEN_SCRIPT_RE = /https?:\/\/|[\(\)（）\[\]【】#*|→]/;
const RAW_NTT_RE = /\bNTT\b/i;

export function isValidHttpsUrl(value) {
  if (typeof value !== "string" || !value.startsWith("https://")) return false;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:") return false;
    // 未解決の Gemini グラウンディング用リダイレクト URL は不可
    if (u.hostname === "vertexaisearch.cloud.google.com" && u.pathname.includes("grounding-api-redirect")) {
      return false;
    }
    return Boolean(u.hostname && u.hostname.includes("."));
  } catch {
    return false;
  }
}

export function normalizeScript(raw) {
  if (typeof raw !== "string") return "";
  let s = raw
    .replace(/\r?\n+/g, "")
    .replace(/\s+/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[（\(][^）\)]*[）\)]/g, "")
    .replace(/[【\[][^】\]]*[】\]]/g, "")
    .replace(/[#*|→・]/g, " ")
    .replace(/ＮＴＴ/g, "エヌティーティー")
    .replace(/\bNTT\b/gi, "エヌティーティー")
    .replace(/NTT(?=[ネクシアグループドコモ東日本西日本データ])/gi, "エヌティーティー")
    .replace(/(?<![A-Za-z])AI(?![A-Za-z])/g, "エーアイ")
    .replace(/\s*。\s*/g, "。")
    .replace(/。{2,}/g, "。")
    .trim();

  if (s && !s.endsWith("。")) {
    s += "。";
  }
  return s;
}

/**
 * ブリーフ JSON の厳密な検証を行い、エラー文字列の配列を返す（空なら合格）。
 * @param {any} brief
 * @param {{ expectedDate?: string, allowedUrls?: Set<string>, strictUrlAllowlist?: boolean }} [options]
 * @returns {string[]}
 */
export function validateBrief(brief, options = {}) {
  const errors = [];
  const { expectedDate, allowedUrls, strictUrlAllowlist = false } = options;

  if (!brief || typeof brief !== "object" || Array.isArray(brief)) {
    return ["ブリーフ全体が JSON オブジェクトではありません"];
  }

  // 1. 必須トップレベルキー
  if (typeof brief.date !== "string" || !DATE_RE.test(brief.date)) {
    errors.push(`date の形式が不正です: ${brief.date}`);
  } else if (expectedDate && brief.date !== expectedDate) {
    errors.push(`date が対象日 (${expectedDate}) と一致しません: ${brief.date}`);
  }

  if (typeof brief.label !== "string" || !LABEL_RE.test(brief.label)) {
    errors.push(`label の形式が不正です: ${brief.label}`);
  }

  if (typeof brief.scope !== "string" || brief.scope.trim().length < 5) {
    errors.push("scope が空または短すぎます");
  }

  if (!Array.isArray(brief.picks) || brief.picks.length < 1 || brief.picks.length > 4) {
    errors.push("picks は 1〜4 件の配列である必要があります");
  } else {
    brief.picks.forEach((p, idx) => {
      if (typeof p !== "string" || !p.trim()) {
        errors.push(`picks[${idx}] が空です`);
      }
    });
  }

  if (!Array.isArray(brief.sections) || brief.sections.length === 0) {
    errors.push("sections が空です");
  }

  if (typeof brief.footer !== "string" || !brief.footer.trim()) {
    errors.push("footer が空です");
  }

  // 2. sections の分野名・順序・各記事の検証
  let lastSectionIdx = -1;
  let totalNewsCount = 0;
  let hasNexiaItem = false;

  if (Array.isArray(brief.sections)) {
    for (let i = 0; i < brief.sections.length; i++) {
      const sec = brief.sections[i];
      if (!sec || typeof sec !== "object") {
        errors.push(`sections[${i}] がオブジェクトではありません`);
        continue;
      }

      const orderIdx = SECTION_NAMES.indexOf(sec.name);
      if (orderIdx === -1) {
        errors.push(`sections[${i}] の分野名が規定外です: ${sec.name}`);
      } else {
        if (orderIdx <= lastSectionIdx) {
          errors.push(`sections[${i}] (${sec.name}) の順番が規定順と一致しないか重複しています`);
        }
        lastSectionIdx = orderIdx;
      }

      if (!Array.isArray(sec.items) || sec.items.length === 0) {
        errors.push(`sections[${i}] (${sec.name}) に記事がありません（記事のない分野は省略してください）`);
        continue;
      }

      let seenNonNexiaInNtt = false;
      for (let j = 0; j < sec.items.length; j++) {
        const item = sec.items[j];
        const path = `sections[${i}](${sec.name}).items[${j}]`;
        if (!item || typeof item !== "object") {
          errors.push(`${path} がオブジェクトではありません`);
          continue;
        }
        if (typeof item.title !== "string" || !item.title.trim()) {
          errors.push(`${path}.title が空です`);
        }
        if (typeof item.summary !== "string" || !item.summary.trim()) {
          errors.push(`${path}.summary が空です`);
        }
        if (item.tag !== undefined && typeof item.tag !== "string") {
          errors.push(`${path}.tag が文字列ではありません`);
        }
        if (item.followup !== undefined && typeof item.followup !== "boolean") {
          errors.push(`${path}.followup が真偽値ではありません`);
        }

        if (!Array.isArray(item.sources) || item.sources.length === 0) {
          errors.push(`${path}.sources が空です`);
        } else {
          for (let k = 0; k < item.sources.length; k++) {
            const src = item.sources[k];
            if (!src || typeof src !== "object") {
              errors.push(`${path}.sources[${k}] がオブジェクトではありません`);
              continue;
            }
            if (typeof src.label !== "string" || !src.label.trim()) {
              errors.push(`${path}.sources[${k}].label が空です`);
            }
            if (!isValidHttpsUrl(src.url)) {
              errors.push(`${path}.sources[${k}].url が不正な https URL です: ${src.url}`);
            } else if (strictUrlAllowlist && allowedUrls && !allowedUrls.has(src.url)) {
              errors.push(`${path}.sources[${k}].url が収集済みURL一覧に存在しません: ${src.url}`);
            }
          }
        }

        const isNexia = sec.name === NTT_SECTION_NAME && item.tag === NEXIA_TAG;
        if (sec.name === NTT_SECTION_NAME) {
          if (isNexia) {
            hasNexiaItem = true;
            if (seenNonNexiaInNtt) {
              errors.push(`${path}: NTTネクシアの記事は NTTグループ分野の先頭に置いてください`);
            }
          } else {
            seenNonNexiaInNtt = true;
          }
        }

        if (NEWS_SECTION_NAMES.includes(sec.name) && !isNexia) {
          totalNewsCount++;
        }
      }
    }
  }

  if (totalNewsCount > 30) {
    errors.push(`ニュース分野（1〜8、NTTネクシア除く）の本数が多すぎます: ${totalNewsCount}本（上限目安28本）`);
  }

  if (!hasNexiaItem && typeof brief.footer === "string" && !brief.footer.includes(NEXIA_NONE_TEXT)) {
    errors.push(`NTTネクシアの記事がないため、footer に「${NEXIA_NONE_TEXT}」を含めてください`);
  }

  // 3. 読み上げ原稿 (script) の検証
  if (typeof brief.script !== "string" || !brief.script.trim()) {
    errors.push("script が空です");
  } else {
    const script = brief.script.trim();
    if (!script.startsWith("おはようございます")) {
      errors.push("script は「おはようございます」で始めてください");
    }
    if (!script.endsWith("以上、今朝のニュースでした。")) {
      errors.push("script は「以上、今朝のニュースでした。」で終えてください");
    }
    if (FORBIDDEN_SCRIPT_RE.test(script)) {
      errors.push("script に URL・括弧・記号を含めないでください");
    }
    if (RAW_NTT_RE.test(script) || /NTT/i.test(script)) {
      errors.push("script 内の NTT は「エヌティーティー」と表記してください");
    }
    const sentences = script.split("。").map((s) => s.trim()).filter(Boolean);
    const minSentences = Math.max(4, (Array.isArray(brief.sections) ? brief.sections.length : 1) * 2);
    if (sentences.length < minSentences) {
      errors.push(`script の文数が少なすぎます（${sentences.length}文 / 最低${minSentences}文以上。全分野を読み上げてください）`);
    }
  }

  return errors;
}
