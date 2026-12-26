# 朝のニュース

毎朝 6:20 ごろ（日本時間）にニュースブリーフを自動生成し、GitHub Pages 上でそのまま読める・聴ける無料のウェブアプリ（PWA）です。

- **表示側**：フレームワークなしの HTML / CSS / JS（ライト／ダーク両対応、音声読み上げ、オフライン閲覧、既読管理）
- **生成側**：GitHub Actions（定時実行＋手動実行）が無料の公開ニュース検索・公式サイトから記事を集め、Gemini API 無料枠（`gemini-3.5-flash-lite`）で要約・重複除外・読み上げ原稿を作成し、`briefs/` に JSON として保存

---

## 最初にやること（設定手順）

### 1. Gemini API キーを取得する（無料）
1. [Google AI Studio](https://aistudio.google.com/apikey) を開き、Google アカウントでログインします。
2. **「Create API key」**（API キーを作成）を押して新しいキーを発行し、コピーします。
   - **課金アカウントは紐付け不要**です（Free Tier のまま使えば超過しても 429 エラーになるだけで課金されません）。

### 2. GitHub Secrets を登録する
このリポジトリの **Settings → Secrets and variables → Actions → New repository secret** から、次の 2 つを登録します。

1. **`GEMINI_API_KEY`**
   - 手順 1 でコピーした Gemini API キー
2. **`PERSONAL_CONTEXT`**（任意）
   - ニュースやおでかけ情報の優先度づけに使うメモ（住んでいる地域や関心事など）。
   - 公開リポジトリのファイルには一切書かず、生成時のプロンプトにのみ差し込まれます（ログにも出力されません）。

### 3. GitHub Pages を有効化する
1. リポジトリの **Settings → Pages** を開きます。
2. **Source** を `Deploy from a branch`、**Branch** を `main` / `/ (root)` に設定して **Save** します（既に有効な場合はそのままで構いません）。
3. 公開 URL にアクセスして、スマホのブラウザから「ホーム画面に追加」するとアプリのように使えます。

### 4. 手動実行で最初の 1 日分を作る
1. リポジトリの **Actions** タブを開き、左のメニューから **「毎朝のニュースブリーフを生成」** を選びます。
2. 右上の **「Run workflow」** を押し、そのまま **「Run workflow」** を実行します（2〜3 分ほどで完了します）。
3. 完了すると `briefs/YYYY-MM-DD.json` と `briefs/index.json` が自動コミットされ、数十秒後に公開ページへ反映されます。

> 同じ日に手動実行をやり直すと、その日の JSON を上書きします。

---

## 無料枠と API 呼び出し回数（2026年12月時点）

- **使用モデル（デフォルト）**：`gemini-3.5-flash-lite`（Free Tier：入力・出力ともに無料、目安 **15 RPM / 250,000 TPM / 500 RPD** ※最新の正確な上限は Google AI Studio の Rate Limits 画面で確認可能）
- **1 回の実行での呼び出し回数**：**計 11 回**（各分野ごとの抽出 10 回 ＋ 最終統合・注目・読み上げ原稿生成 1 回。検証 NG で 1 回再生成しても最大 22 回）
- **Google 検索グラウンディングについて**：2026年12月現在、Gemini 3 / 4 系の無料枠では API からの Google 検索グラウンディングが利用不可（有料ティアのみ）のため、標準では無料の RSS 検索・公式サイト直接取得と `gemini-3.5-flash-lite` を組み合わせています。過去に Gemini 2.5 を利用したプロジェクトの API キーをお持ちの場合は、手動実行時の入力 `use_grounding` を `true` または `auto` に切り替えることで `gemini-2.5-flash-lite` でのグラウンディング実行にも対応しています。
