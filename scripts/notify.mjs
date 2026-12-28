// 毎朝のニュース更新を任意の無料通知先（ntfy.sh / Discord / Slack Webhook）へ送信する任意スクリプト
// Secret（NTFY_TOPIC または NOTIFY_WEBHOOK_URL）が未設定なら何もせず正常終了する。
// 外部ライブラリ不要（Node.js 22 標準 fetch のみ）。

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const BRIEFS_DIR = path.join(ROOT_DIR, "briefs");

async function loadLatestBrief() {
  const index = JSON.parse(await readFile(path.join(BRIEFS_DIR, "index.json"), "utf8"));
  if (!Array.isArray(index) || index.length === 0) return null;
  const latestDate = index[0].date;
  return JSON.parse(await readFile(path.join(BRIEFS_DIR, `${latestDate}.json`), "utf8"));
}

function buildMessageBody(brief, siteUrl) {
  const picks = Array.isArray(brief.picks) ? brief.picks : [];
  const totalItems = (brief.sections || []).reduce((sum, s) => sum + (s.items?.length || 0), 0);
  const lines = [
    `【${brief.label}の朝のニュース】（全${brief.sections?.length || 0}分野・${totalItems}件）`,
    "",
    ...picks.map((p, i) => `${i + 1}. ${p}`),
    "",
    siteUrl
  ];
  return lines.join("\n");
}

async function sendNtfy(topic, title, body, siteUrl) {
  const cleanTopic = topic.replace(/^https?:\/\/ntfy\.sh\//i, "").replace(/^\/+/, "").trim();
  if (!cleanTopic) return;
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(cleanTopic)}`, {
    method: "POST",
    headers: {
      "Title": `Morning News (${title})`,
      "Click": siteUrl,
      "Tags": "newspaper"
    },
    body,
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
  console.log("[notify] ntfy へのプッシュ通知を送信しました");
}

async function sendWebhook(webhookUrl, body) {
  const isDiscord = /discord(?:app)?\.com\/api\/webhooks\//i.test(webhookUrl);
  const payload = isDiscord ? { content: body } : { text: body };
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
  console.log("[notify] Webhook 通知を送信しました");
}

async function main() {
  const ntfyTopic = (process.env.NTFY_TOPIC || "").trim();
  const webhookUrl = (process.env.NOTIFY_WEBHOOK_URL || "").trim();
  if (!ntfyTopic && !webhookUrl) {
    console.log("[notify] 通知先 Secret（NTFY_TOPIC / NOTIFY_WEBHOOK_URL）未設定のためスキップします");
    return;
  }

  const brief = await loadLatestBrief();
  if (!brief) {
    console.log("[notify] 送信対象のブリーフが見つかりません");
    return;
  }

  const siteUrl = (process.env.SITE_URL || "").trim() || "https://sunquestin-dot.github.io/morning-news/";
  const body = buildMessageBody(brief, siteUrl);

  if (ntfyTopic) {
    try {
      await sendNtfy(ntfyTopic, brief.date, body, siteUrl);
    } catch (err) {
      console.warn(`[notify] ntfy 送信に失敗しました: ${err.message}`);
    }
  }

  if (webhookUrl && webhookUrl.startsWith("https://")) {
    try {
      await sendWebhook(webhookUrl, body);
    } catch (err) {
      console.warn(`[notify] Webhook 送信に失敗しました: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.warn(`[notify] 通知処理でエラーが発生しました: ${err.message}`);
});
