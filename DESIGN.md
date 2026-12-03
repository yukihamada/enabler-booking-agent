# enabler.fun 予約エージェント — ローカルLLMで何ができるか（定義）

作成: 2026-12-02 / 正本: `~/workspace/enabler-booking-agent`

## 目的
ローカルLLM（Ollama）だけで、enabler.fun の宿泊予約を「調べる・見積もる・作る・変更する・キャンセルする」まで
会話で完結させる。外部クラウドLLMに個人情報（氏名・メール・予約内容）を出さない。

## 対象物件（enabler.fun が公開中でオンライン予約可能なもの）
enabler.fun の空室カレンダーが `/api/availability/<slug>` で公開している3件:
- `atami`   WHITE HOUSE 熱海（¥55,000/泊）
- `lodge`   THE LODGE 弟子屈（¥35,000/泊）
- `nesting` NESTING 弟子屈（¥38,000/泊）

（`honolulu`/`maui` は受付停止、`tapkop` は問い合わせ制、`instant`/`kumaushi`/`village` は enabler.fun 非公開。
これらは「予約不可」と正しく案内し、勝手に予約しない。）

## できること（ツール）
| ツール | 内容 | 既存/新規 | 課金・可逆性 |
|---|---|---|---|
| `list_properties` | 予約可能物件と料金・定員を返す | 新規（静的+API） | 読取 |
| `check_availability` | 指定物件の空室（blocked日）を返す | 既存 `/api/availability/:slug` | 読取 |
| `estimate_price` | 日程から宿泊料・清掃費・合計を計算 | 新規（ローカル計算） | 読取 |
| `create_booking` | ゲスト予約を作成（pending仮押さえ）→ Stripe決済URL | 既存 `/api/stay/guest`＋`/checkout` | **不可逆（決済）** |
| `get_booking` | 予約ID＋ゲストトークンで予約内容を取得 | **新規** `/api/stay/guest/get` | 読取 |
| `get_checkin_guide` | 予約済みゲストのチェックイン案内（住所・地図・時刻・Wi-Fi SSID・注意）。ドアコード/Wi-Fiパスワードは返さない | **新規** `/api/stay/guest/guide` | 読取 |
| `modify_booking` | 日程・人数の変更（空室再確認→差分をStripeで追加決済/返金） | **新規** `/api/stay/guest/modify` | **不可逆（決済差額）** |
| `cancel_booking` | 予約キャンセル（7日前まで全額返金、以降1泊分差引） | 既存 `/api/stay/guest/cancel` | **不可逆（返金）** |
| `find_available` | 指定日程・人数で全物件を横断し、空いている物件を安い順に返す | 新規（`/api/availability/:slug` を集約） | 読取 |
| `next_available` | 各物件（または指定物件）の次に予約できる最短日を返す | 新規（同上） | 読取 |
| `cancel_policy` | キャンセルポリシーを返す。日程を渡すと返金見込みも計算 | 新規（ローカル計算） | 読取 |

## 承認の境界（SENTE.md準拠）
- 読取（一覧・空室・見積・予約取得）は即実行。
- `create_booking` は「決済URLの発行まで」。**実際の支払いは本人がStripe画面で押す**。エージェントは課金を確定しない。
- `modify_booking` は差分計算と決済/返金の**実行**を伴うため、変更内容（新旧日程・差額・返金額）を提示し、
  本人が「実行して」と明示承認した時のみ呼ぶ。LLMは自分判断で確定しない。
- `cancel_booking` も同様に、返金額とポリシーを提示して承認後のみ実行。
- ツール実装側で `confirm: true` を必須にし、LLMが勝手に不可逆操作を確定できないようにする。

## 技術構成
1. **soluna-web（バックエンド）**: ゲスト予約の `get` と `modify` を追加（guest_token認証・原子的更新）。
2. **enabler.fun（nginx）**: `/api/stay/guest/get`・`/api/stay/guest/modify` を soluna-web へ中継追加。
3. **ローカルMCPサーバー**（Node, stdio）: 上記APIを11ツールとして公開。Ollamaのtool callingから呼ぶ。
4. **ローカルLLMエージェント**（Node）: Ollama `/api/chat` の tools でMCPツールを実行するループ。
   既定モデル `qwen3.8:27b`（tools対応・日付計算が正確）。軽量な `qwen3.5:0.8b` は日付計算を誤り
   「予約済み」と捏造するため非推奨。エージェント側に安全ガードを持ち、confirm:true の不可逆ツールが
   実際に成功していないのに「予約確定/完了」等を主張したら打ち消し注記を付ける（guardConfirmation）。

## データの扱い
- 個人情報（氏名・メール・電話）はローカルMCPサーバーとenabler.fun/soluna-web間のみ。クラウドLLMに出さない。
- 予約トークンはメモリ上のみ。ログに残さない（redact）。

## 完了条件（テスト）
- 単体: soluna-web の新エンドポイント（get/modify）がモックDBで正しく動く（node --test）。
- 単体: MCPサーバーの各ツールがモックfetchで正しいリクエストを組み立てる。
- 統合（読み取りのみ・本番）: `list_properties` / `check_availability` / `estimate_price` が本番enabler.funで成功。
- エージェント: ローカルLLMが「熱海の12/20-22の空きと料金は？」をツール経由で答えられる（読み取り）。
- 不可逆系（create/modify/cancel）はモックで検証し、本番の実課金・実返金はテストで実行しない。

## 実装状況（2026-12-02）
- [x] soluna-web: `get`/`modify` 追加・テスト8件（PR #584 マージ・mainデプロイ成功）
- [x] enabler.fun: nginx 中継追加（PR #17 マージ・Flyデプロイ成功）
- [x] 本番検証: `/api/stay/guest/get`（400/404）、`/modify`（400）が enabler.fun 経由で正常応答
- [x] MCPサーバー: 10ツール・テスト20件・stdioハンドシェイク確認
- [x] エージェント: Ollamaループ・テスト6件・本番読み取り統合成功（既定 qwen3.8:27b）
- [x] 横断検索系（find_available / next_available / cancel_policy）追加・本番読み取りで動作確認
- [x] Sente MCP登録: `sente.json` の `mcp.enabler-booking`（反映はSente再起動後）
- [x] チェックイン案内: soluna-web `/api/stay/guest/guide`（PR #601）＋nginx中継（PR #18）＋MCP `get_checkin_guide`。本番デプロイ・検証済み（400/404・homepage 200）
- 実課金・実返金・実予約作成は本番テストで未実行（設計どおり）
