# enabler-booking-agent

**会話で宿泊予約を完結する AI エージェント。** 空室確認・見積・予約・変更・キャンセルを、LLM の tool calling で操作します。個人情報はクラウドに出さず、ローカル LLM だけで動かすこともできます。

- 依存ゼロ（Node.js 標準モジュールのみ）
- 3 つの動かし方: **MCP サーバー** / **ローカル LLM エージェント** / **Web アプリ**
- お金が動く操作は `confirm: true` 必須。LLM が独断で課金・返金を確定できない設計
- 本物の予約 API が無くても、**デモサーバー**で全ツールをすぐ試せる

> 宿泊施設の予約サイト（例: enabler.fun）の予約 API を題材にした、実運用可能なリファレンス実装です。API のエンドポイント形状を差し替えれば、他の予約システムにも応用できます。

---

## 目次

- [できること](#できること)
- [クイックスタート（デモで即体験）](#クイックスタートデモで即体験)
- [3 つの動かし方](#3-つの動かし方)
- [ツール一覧](#ツール一覧)
- [安全設計（重要）](#安全設計重要)
- [設定（環境変数）](#設定環境変数)
- [本物の予約 API につなぐ](#本物の予約-api-につなぐ)
- [デプロイ（Fly.io）](#デプロイflyio)
- [テスト](#テスト)
- [ディレクトリ構成](#ディレクトリ構成)
- [セキュリティ](#セキュリティ)
- [ライセンス](#ライセンス)

---

## できること

| やりたいこと | ツール | 種類 |
|---|---|---|
| 予約できる物件と料金を見る | `list_properties` | 読取 |
| 指定日の空室を見る | `check_availability` | 読取 |
| 日程・人数から料金を計算 | `estimate_price` | 読取 |
| 空いてる物件を横断検索（安い順） | `find_available` | 読取 |
| 次に泊まれる最短日を探す | `next_available` | 読取 |
| キャンセル料・返金見込み | `cancel_policy` | 読取 |
| 予約内容を確認 | `get_booking` | 読取 |
| チェックイン案内（住所・Wi-Fi SSID） | `get_checkin_guide` | 読取 |
| 予約する（決済 URL 発行） | `create_booking` | **書込・要確認** |
| 日程・人数を変更（差額決済） | `modify_booking` | **書込・要確認** |
| キャンセル（返金） | `cancel_booking` | **書込・要確認** |

管理者向けには、予約一覧・売上集計・清掃タスクなどを扱う **管理アシスタント**（`admin-web-server.js`）も同梱しています。

---

## クイックスタート（デモで即体験）

本物の予約 API も LLM も無しで、まず全体を試せます。**10 秒で会話体験**まで。

```bash
git clone https://github.com/yukihamada/enabler-booking-agent.git
cd enabler-booking-agent

# 1) デモ予約APIを起動（別ターミナル）
node demo-server.js
# → デモ予約API: http://127.0.0.1:8799

# 2) 会話形式のデモエージェント（LLM不要・ルールベース）
BOOKING_BASE_URL=http://127.0.0.1:8799 node demo-agent.js
#   あなた> 2027-02-01 から 2027-02-03 空いてる？
#   デモ> 2027-02-01〜2027-02-03 の空き（安い順）: ...
```

ツールを直接叩くこともできます:

```bash
BOOKING_BASE_URL=http://127.0.0.1:8799 node -e '
const m = require("./mcp-server.js");
(async () => {
  console.log(await m.estimatePrice({ slug: "atami", check_in: "2027-02-01", check_out: "2027-02-03", guests: 2 }));
})();
'
```

デモは**実在の予約・課金・個人情報を一切扱いません**。データはメモリ上のみで、再起動すると消えます。

---

## 3 つの動かし方

### 1. MCP サーバー（stdio）

Claude Desktop・その他 MCP クライアントから、予約ツール群を呼べるようにします。

```bash
node mcp-server.js
```

MCP クライアントの設定例（Claude Desktop の `claude_desktop_config.json`）:

```json
{
  "mcpServers": {
    "enabler-booking": {
      "command": "node",
      "args": ["/absolute/path/to/enabler-booking-agent/mcp-server.js"],
      "env": { "BOOKING_BASE_URL": "https://enabler.fun" }
    }
  }
}
```

### 2. ローカル LLM エージェント（Ollama）

個人情報を一切クラウドに出さず、手元の LLM だけで会話予約します。Ollama が無い環境では、先の `demo-agent.js`（ルールベース）でフローだけ試せます。

```bash
# Ollama を起動し、ツール対応モデルを取得しておく
ollama pull qwen4:35b-a3b-q4_K_M

# 対話モード
node agent.js

# 単発
node agent.js "熱海を2/1から2泊、2名でいくら？"
```

環境変数 `OLLAMA_HOST`（既定 `http://127.0.0.1:11434`）、`OLLAMA_MODEL` で切り替え。

### 3. Web アプリ（クラウド LLM）

ブラウザから使えるチャット UI。サーバー側で OpenAI 互換 API（teai / OpenAI / OpenRouter など）を呼びます。

```bash
cp .env.example .env
# .env に APP_USER / APP_PASS / TEAI_API_KEY を設定
node web-server.js
# → http://127.0.0.1:8787 （Basic 認証）
```

---

## ツール一覧

すべてのツールは `mcp-server.js` に実装され、MCP・エージェント・Web で共通利用されます。

### 読取（即実行）

| ツール | 引数 | 返すもの |
|---|---|---|
| `list_properties` | – | 予約可能物件（料金・定員・場所）と予約不可物件の理由 |
| `check_availability` | `slug`, `from?`, `to?` | 予約済み（blocked）日付の一覧 |
| `estimate_price` | `slug`, `check_in`, `check_out`, `guests?` | 宿泊料・清掃費・合計（円） |
| `find_available` | `check_in`, `check_out`, `guests?` | 空いてる物件を安い順に |
| `next_available` | `slug?`, `nights?` | 各物件の次に泊まれる最短日 |
| `cancel_policy` | `slug?`, `check_in?`, `check_out?` | キャンセルポリシーと返金見込み |
| `get_booking` | `booking_id`, `guest_token` | 予約内容 |
| `get_checkin_guide` | `booking_id`, `guest_token` | 住所・地図・時刻・Wi-Fi SSID（ドアコード/パスワードは返さない） |

### 書込（`confirm: true` 必須）

| ツール | 引数 | 動作 |
|---|---|---|
| `create_booking` | `slug`, `check_in`, `check_out`, `name`, `email`, `phone?`, `guests?`, `confirm` | 予約作成＋決済 URL 発行 |
| `modify_booking` | `booking_id`, `guest_token`, `check_in?`, `check_out?`, `guests?`, `confirm` | 日程・人数変更（差額決済/返金） |
| `cancel_booking` | `booking_id`, `guest_token`, `confirm` | キャンセル（返金） |

`confirm` を付けずに呼ぶと、**プレビュー（料金・差額・返金見込み）だけ**を返し、実行しません。

---

## 安全設計（重要）

このプロジェクトは「LLM が勝手にお金を動かさない」ことを最優先にしています。

1. **二段階確認**: 書込ツールは `confirm: true` が無いと実行されない。LLM はまずプレビューを出し、利用者の明示同意後にだけ `confirm: true` を付ける。
2. **出力ガード**（`guard.js`）: 実際に予約・変更・キャンセルが成功していないのに「予約完了」等を主張したら、打ち消し注記を自動で付ける。
3. **秘密の非表示**: チェックイン案内はドアコード・Wi-Fi パスワードを返さない。予約トークン・API キーはログに出さない。
4. **個人情報の局所化**: ローカル LLM 版（`agent.js`）は、氏名・メール・予約内容をクラウドに一切送らない。

---

## 設定（環境変数）

`.env.example` をコピーして使います（`.env` は `.gitignore` 済み）。

| 変数 | 用途 | 既定 |
|---|---|---|
| `APP_USER` / `APP_PASS` | Web アプリの Basic 認証 | （必須） |
| `ADMIN_WEB_USER` / `ADMIN_WEB_PASS` | 管理アシスタントの Basic 認証 | （必須） |
| `ADMIN_KEY` | 管理 API キー | （管理利用時必須） |
| `TEAI_API_KEY` | クラウド LLM の API キー | （クラウド版必須） |
| `TEAI_BASE_URL` | OpenAI 互換 API のベース URL | `https://api.teai.io/v1` |
| `TEAI_MODEL` | モデル名 | `teai/auto` |
| `OLLAMA_HOST` / `OLLAMA_MODEL` | ローカル LLM | `http://127.0.0.1:11434` / `qwen4:35b-a3b-q4_K_M` |
| `BOOKING_BASE_URL` | 予約 API のベース URL | `https://enabler.fun` |
| `ADMIN_BASE_URL` | 管理 API のベース URL | `https://soluna-web.fly.dev` |
| `PORT` / `ADMIN_PORT` | 待受ポート | `8787` / `8788` |

`.env` を置いておけば、各エントリポイントが自動で読み込みます（実環境変数が優先）。

---

## 本物の予約 API につなぐ

`mcp-server.js` は以下のエンドポイント形状を前提にしています。自分の予約システムに合わせて `api()` のパスやボディを差し替えてください。

| メソッド | パス | 用途 |
|---|---|---|
| `GET` | `/api/availability/:slug` | 空室（`{ blocked: [...] }`） |
| `POST` | `/api/stay/guest` | 予約作成 |
| `POST` | `/api/stay/guest/checkout` | 決済 URL 発行 |
| `GET` | `/api/stay/guest/get` | 予約取得 |
| `GET` | `/api/stay/guest/guide` | チェックイン案内 |
| `POST` | `/api/stay/guest/modify` | 変更 |
| `POST` | `/api/stay/guest/cancel` | キャンセル |

物件の料金・定員は `mcp-server.js` 冒頭の `PROPERTIES` で定義しています。

---

## デプロイ（Fly.io）

Web アプリと管理アシスタントは Fly.io にそのままデプロイできます。

```bash
# ゲスト向け
fly launch --copy-config --name your-booking-web
fly secrets set APP_USER=... APP_PASS=... TEAI_API_KEY=...
fly deploy

# 管理アシスタント（別アプリ）
fly launch --copy-config --config fly.admin.toml --name your-admin-web
fly secrets set ADMIN_WEB_USER=... ADMIN_WEB_PASS=... ADMIN_KEY=... TEAI_API_KEY=...
fly deploy --config fly.admin.toml
```

`fly.toml` / `fly.admin.toml` はテンプレートです。アプリ名・リージョンは自分の環境に合わせて変更してください。

---

## テスト

```bash
npm test
```

`node --test` による単体テスト（64 件）。外部 API はモック化しているので、ネットワーク不要で実行できます。

---

## ディレクトリ構成

```
mcp-server.js        # 11ツールの実装＋MCP stdioサーバー（中核）
agent.js             # ローカルLLM（Ollama）エージェント
web-server.js        # クラウドLLM版 Web アプリ（ゲスト向け）
admin-tools.js       # 管理用ツール（予約一覧・売上・清掃など。ADMIN_KEY 必須）
admin-web-server.js  # 管理アシスタント Web アプリ
guard.js             # SYSTEMプロンプトと出力ガード（安全設計）
demo-server.js       # デモ用モック予約API（資格情報不要）
demo-agent.js        # ルールベースのデモエージェント（LLM不要）
env.js               # ゼロ依存 .env ローダー
test/                # 単体テスト
```

> `admin-tools.js` / `admin-web-server.js` は運営者向けです。`ADMIN_KEY`（管理 API キー）が
> 必要で、ゲスト向けの予約ツールとは認証系統が別です。OSS として使うだけなら不要です。

---

## セキュリティ

脆弱性の報告方法は [SECURITY.md](SECURITY.md) を参照してください。秘密情報（API キー・パスワード）は必ず環境変数で渡し、コミットしないでください。

---

## ライセンス

[MIT](LICENSE)
