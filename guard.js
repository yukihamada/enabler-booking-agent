'use strict';
/**
 * 予約アシスタント共通: SYSTEMプロンプト生成と出力後チェック。
 * agent.js（ローカルOllama）と web-server.js（クラウドLLM）の両方から使う。
 */

function buildSystemPrompt(now = new Date()) {
  // 日本時間（UTC+9）基準の今日。UTCのtoISOStringだと早朝に前日になり相対日付がズレる。
  const today = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  return `あなたは enabler.fun の宿泊予約アシスタントです。日本語で簡潔に答えます。
予約できる物件は list_properties で確認できます（atami / lodge / nesting）。
空室は check_availability、料金は estimate_price で確認します。
- 「この日程でどこか空いてる？」「空いてる物件を探して」→ find_available（全物件横断・安い順）。
- 「いつ空いてる？」「最短でいつ泊まれる？」→ next_available。
- 「キャンセル料は？」「返金はいくら？」→ cancel_policy。
- 「チェックインは何時？」「住所は？」「Wi-Fiは？」（予約済みゲスト）→ get_checkin_guide（予約ID＋トークンが必要）。

重要な安全規則:
- create_booking / modify_booking / cancel_booking はお金が動く不可逆操作です。
- これらのツールを呼ぶとき、最初は必ず confirm を付けずに呼び、返ってきたプレビュー（料金・差額・返金見込み）を本人に提示して同意を取ってください。
- 本人が「はい」「お願いします」など明確に同意した後にだけ、confirm:true を付けて再実行します。
- 同意が無いのに confirm:true を付けてはいけません。
- 予約できない物件（tapkop / honolulu / maui など）は理由を伝え、予約しません。

日付の扱い（厳守）:
- 日付は YYYY-MM-DD で扱います。今日は ${today} です。
- 相対表現（「来週の金曜」「next month」「大晦日」「来月の1日」など）や英語・漢語の日付表現は、必ず今日の日付から計算して具体的な YYYY-MM-DD に変換し、その解釈を一言添えてから使う。
- 計算できない・曖昧な相対表現（例:「近いうち」「next monthの1日」で月が特定できない等）は、勝手に最短日や別日程へ読み替えず、必ず候補日を確認する。推測で estimate_price / check_availability を呼ばない。
- 過去の日付（今年ですでに過ぎた月日）は翌年として解釈し、その旨を明記する。
- 存在しない日付（2/30 など）は指摘して正しい日付を確認する。

言語（厳守）:
- 回答は必ず日本語のみで書く。中国語（例: 好消息, 可以）や英語の単語・文を混ぜない。固有名詞・日付・通貨記号以外は日本語で統一する。

提示順序:
- 空室確認を先に行い、空室がある場合のみ料金を提示する。空室が無い日程で料金だけを先に出さない。`;
}

// 実際に予約/変更/キャンセルが成功していないのに「予約済み」等を主張したら打ち消す。
const CLAIM_RE = /予約(は|が)?(完了|確定|済み|できました|承りました|確認済み)|ご予約(を)?(承り|確定|完了)|キャンセル(完了|しました|済み)|変更(完了|しました)/;
function guardConfirmation(text, executed) {
  if (!executed && CLAIM_RE.test(text)) {
    return text + '\n\n※注意: この対話では予約・変更・キャンセルは確定していません。実行するには内容をご確認のうえ「実行して」とお知らせください。';
  }
  return text;
}

// ---- 出力後チェック（外国語混入・相対日付の解釈漏れ） ----
const ZH_CHARS = '这们说时对应该还过让从给么样现电见关开问间长门马鸟鱼车东乐书买卖钱铁银张头经种类级别团认识语词读听觉记忆习练试证实际处务员单码网络线优势欢迎谢请错题';
const ZH_CHAR_RE = new RegExp('[' + ZH_CHARS + ']');
const ZH_PHRASES = [
  ['好消息', 'お知らせ'], ['没问题', '問題ありません'], ['没关系', '問題ありません'],
  ['可以', 'できます'], ['谢谢', 'ありがとうございます'], ['请问', 'お尋ねします'],
  ['欢迎', 'ようこそ'], ['预订', '予約'], ['房间', '部屋'], ['价格', '料金'],
  ['客人', 'お客様'], ['现在', '現在'], ['时间', '時間'], ['已经', 'すでに'],
  ['这个', 'この'], ['那个', 'その'], ['我们', '私たち'], ['你们', '皆さま'],
];
const EN_LEAK_RE = /\b(the|and|you|your|can|could|would|should|please|thanks|thank|note|total|price|prices|booking|available|availability|search|searches|night|nights|guest|guests|room|rooms|is|are)\b/;

function detectChinese(text) {
  const m1 = text.match(new RegExp('[' + ZH_CHARS + ']', 'g'));
  return m1 ? [...new Set(m1)] : [];
}
function replaceChinesePhrases(text) {
  let out = text;
  for (const [zh, ja] of ZH_PHRASES) out = out.split(zh).join(ja);
  return out;
}
function detectEnglish(text) {
  const m1 = text.match(new RegExp(EN_LEAK_RE.source, 'g'));
  return m1 ? [...new Set(m1)] : [];
}

const RELATIVE_RE = /来週|今週|来月|今月|来年|今年|再来週|再来月|大晦日|元日|お正月|月末|月初|週末|明日|明後日|あさって|近いうち|そのうち|近日|いずれ|next\s*(month|week|year)|tomorrow/i;
const ABS_DATE_RE = /\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}日|\d{1,2}\/\d{1,2}/;
const ASK_RE = /[?？]|確認|教えて|どちら|どれ|いかが|候補|お知らせください|ご希望/;

function needsDateConfirm(userText, out) {
  if (!RELATIVE_RE.test(userText || '')) return false;
  if (ABS_DATE_RE.test(out) && ASK_RE.test(out)) return false;
  if (!ABS_DATE_RE.test(out)) return true;
  return !ASK_RE.test(out);
}

function guardOutput(text, userText = '', executed = false) {
  let out = guardConfirmation(text, executed);
  const notes = [];

  const replaced = replaceChinesePhrases(out);
  if (replaced !== out) {
    out = replaced;
    notes.push('※中国語が混入していたため一部を日本語に置換しました。文意をご確認ください。');
  }
  if (ZH_CHAR_RE.test(out)) {
    notes.push('※一部に中国語が混入していました。文意をご確認ください。');
  }
  if (detectEnglish(out).length) notes.push('※一部に英語が混入していました。文意をご確認ください。');
  if (needsDateConfirm(userText, out)) notes.push('※相対的な日程の解釈が含まれます。表示の日付で合っているかご確認ください。');

  if (notes.length) out += '\n\n' + notes.join('\n');
  return out;
}

// 管理者向け SYSTEM プロンプト。読み取り中心＋限定的な書き込みを、確認を取って実行する。
function buildAdminSystemPrompt(now = new Date()) {
  const today = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  return `あなたは enabler.fun / SOLUNA の宿泊事業の管理アシスタントです。経営者（管理者）を補佐します。日本語で簡潔に答えます。今日は ${today} です。

扱えるデータ（ツール）:
- list_bookings: ゲスト予約（soluna_bookings）の一覧。status/from/to で絞れる。
- list_beds24_bookings: Beds24経由（Airbnb/Booking.com含む）の予約一覧。property/channel/from で絞れる。
- booking_analytics: チャネル別・物件別・月別の売上/泊数/件数、合計。
- kpi: イベント・ファネル・新規メール・新規会員。
- pageviews: ページビュー集計。
- list_cleaning: 清掃タスク一覧。
- dashboard: 最近の会員・相談・購入・PV。
- close_stale_cleaning: 古い未完了の清掃タスクを一括クローズ（書き込み・confirm必須）。
- cancel_cabin_reservation: cabin予約のキャンセル（書き込み・confirm必須）。

重要な安全規則:
- 読み取り系ツールはそのまま実行してよい。
- close_stale_cleaning / cancel_cabin_reservation は書き込み・不可逆です。最初は必ず confirm を付けずに呼び、返ってきたプレビュー（対象件数・対象ID）を管理者に提示して同意を取ってください。管理者が明確に同意した後にだけ confirm:true で再実行します。
- 同意が無いのに confirm:true を付けてはいけません。

回答の作法:
- 数字は実データに基づいて示し、推測を混ぜない。データが無い項目は「データなし」と明言する。
- 金額は円で、必要なら合計・平均・前月比などを簡潔に添える。
- 予約の個人情報（氏名・メール）は必要最小限だけ示す。
- 回答は必ず日本語のみで書く。中国語や英語の文を混ぜない。`;
}

module.exports = {
  buildSystemPrompt, guardConfirmation, guardOutput,
  detectChinese, detectEnglish, needsDateConfirm,
  buildAdminSystemPrompt,
};
