#!/usr/bin/env node
/**
 * enabler.fun 予約エージェント（ローカルLLM = Ollama）
 *
 * 会話で物件確認・空室・見積・予約・変更・キャンセルを行う。ツールは mcp-server.js の
 * ハンドラを直接使う（同一プロセス）。個人情報はローカルと enabler.fun の間だけを通す。
 *
 * 重要: 不可逆操作（create/modify/cancel）は confirm:true が必須。エージェントは本人の
 * 明示同意なしに confirm:true を付けてはいけない。ツールは confirm 無しではプレビューだけ返す。
 *
 * 使い方:
 *   node agent.js                 # 対話モード
 *   node agent.js "熱海の2/1-2/3を2名で見積もって"   # 単発
 * 環境変数: OLLAMA_HOST(既定 http://127.0.0.1:11434), OLLAMA_MODEL(既定 qwen4:35b-a3b-q4_K_M)
 */
'use strict';

const readline = require('node:readline');
const m = require('./mcp-server.js');

const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const MODEL = process.env.OLLAMA_MODEL || 'qwen4:35b-a3b-q4_K_M';

const SYSTEM = `あなたは enabler.fun の宿泊予約アシスタントです。日本語で簡潔に答えます。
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
- 日付は YYYY-MM-DD で扱います。今日は ${new Date().toISOString().slice(0, 10)} です。
- 相対表現（「来週の金曜」「next month」「大晦日」「来月の1日」など）や英語・漢語の日付表現は、必ず今日の日付から計算して具体的な YYYY-MM-DD に変換し、その解釈を一言添えてから使う。
- 計算できない・曖昧な相対表現（例:「近いうち」「next monthの1日」で月が特定できない等）は、勝手に最短日や別日程へ読み替えず、必ず候補日を確認する。推測で estimate_price / check_availability を呼ばない。
- 過去の日付（今年ですでに過ぎた月日）は翌年として解釈し、その旨を明記する。
- 存在しない日付（2/30 など）は指摘して正しい日付を確認する。

言語（厳守）:
- 回答は必ず日本語のみで書く。中国語（例: 好消息, 可以）や英語の単語・文を混ぜない。固有名詞・日付・通貨記号以外は日本語で統一する。

提示順序:
- 空室確認を先に行い、空室がある場合のみ料金を提示する。空室が無い日程で料金だけを先に出さない。`;


const ollamaTools = m.TOOLS.map(t => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.inputSchema },
}));

async function callOllama(messages) {
  const r = await fetch(`${OLLAMA_HOST}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, tools: ollamaTools, stream: false, options: { temperature: 0.2 } }),
  });
  if (!r.ok) throw new Error(`Ollama ${r.status}: ${await r.text()}`);
  return r.json();
}

async function runTool(name, args) {
  const tool = m.TOOLS.find(t => t.name === name);
  if (!tool) return { error: `unknown tool: ${name}` };
  try {
    return await tool.handler(args || {});
  } catch (e) {
    return { error: e.message, status: e.status || null };
  }
}

async function turn(messages, userText) {
  messages.push({ role: 'user', content: userText });
  let executed = false; // confirm:true の不可逆ツールが実際に成功したか
  for (let step = 0; step < 8; step++) {
    const res = await callOllama(messages);
    const msg = res.message || {};
    messages.push(msg);
    const toolCalls = msg.tool_calls || [];
    if (!toolCalls.length) {
      return guardOutput(msg.content || '', userText, executed);
    }
    for (const tc of toolCalls) {
      const name = tc.function?.name;
      let args = tc.function?.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
      const out = await runTool(name, args);
      if (args && args.confirm === true && out && out.ok === true) executed = true;
      messages.push({ role: 'tool', tool_name: name, content: JSON.stringify(out) });
    }
  }
  return '（処理が長くなりました。条件を分けてお試しください。）';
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
// 日本語では使わない簡体字（簡体字固有）。これが1字でも出たら中国語混入とみなす。
const ZH_CHARS = '这们说时对应该还过让从给么样现电见关开问间长门马鸟鱼车东乐书买卖钱铁银张头经种类级别团认识语词读听觉记忆习练试证实际处务员单码网络线优势欢迎谢请错题';
const ZH_CHAR_RE = new RegExp('[' + ZH_CHARS + ']');
// よく出る中国語の定型句を日本語へ置換（意味を保てる範囲だけ）。
const ZH_PHRASES = [
  ['好消息', 'お知らせ'], ['没问题', '問題ありません'], ['没关系', '問題ありません'],
  ['可以', 'できます'], ['谢谢', 'ありがとうございます'], ['请问', 'お尋ねします'],
  ['欢迎', 'ようこそ'], ['预订', '予約'], ['房间', '部屋'], ['价格', '料金'],
  ['客人', 'お客様'], ['现在', '現在'], ['时间', '時間'], ['已经', 'すでに'],
  ['这个', 'この'], ['那个', 'その'], ['我们', '私たち'], ['你们', '皆さま'],
];
// 英語の文が漏れたことを示す語（物件名 WHITE HOUSE 等の大文字や slug は対象外）。
const EN_LEAK_RE = /\b(the|and|you|your|can|could|would|should|please|thanks|thank|note|total|price|prices|booking|available|availability|search|searches|night|nights|guest|guests|room|rooms|is|are)\b/;

function detectChinese(text) {
  const hits = [];
  const m1 = text.match(new RegExp('[' + ZH_CHARS + ']', 'g'));
  if (m1) hits.push(...m1);
  return [...new Set(hits)];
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

// 相対・曖昧な日付表現。回答に絶対日付が無い/確認が無いのに断定していたら注意を促す。
const RELATIVE_RE = /来週|今週|来月|今月|来年|今年|再来週|再来月|大晦日|元日|お正月|月末|月初|週末|明日|明後日|あさって|近いうち|そのうち|近日|いずれ|next\s*(month|week|year)|tomorrow/i;
const ABS_DATE_RE = /\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}日|\d{1,2}\/\d{1,2}/;
const ASK_RE = /[?？]|確認|教えて|どちら|どれ|いかが|候補|お知らせください|ご希望/;

function needsDateConfirm(userText, out) {
  if (!RELATIVE_RE.test(userText || '')) return false;
  // 回答が絶対日付を含み、かつ確認・質問を含むなら問題なし。
  if (ABS_DATE_RE.test(out) && ASK_RE.test(out)) return false;
  // 回答に絶対日付が無い、または断定だけで確認が無い → 解釈の確認を促す。
  if (!ABS_DATE_RE.test(out)) return true;
  return !ASK_RE.test(out);
}

// 出力全体の後処理: 予約断定の打ち消し＋外国語混入＋相対日付の確認。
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

async function main() {
  const oneShot = process.argv.slice(2).join(' ').trim();
  const messages = [{ role: 'system', content: SYSTEM }];
  if (oneShot) {
    console.log(await turn(messages, oneShot));
    return;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('enabler.fun 予約アシスタント（ローカルLLM）。終了は Ctrl+D または "exit"。');
  const ask = () => {
    rl.question('あなた> ', async (line) => {
      if (/^(exit|quit|終了)$/i.test(line.trim())) { rl.close(); return; }
      if (!line.trim()) { ask(); return; }
      try { console.log('アシスタント> ' + await turn(messages, line.trim())); }
      catch (e) { console.error('エラー: ' + e.message); }
      ask();
    });
  };
  ask();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { turn, runTool, guardConfirmation, guardOutput, detectChinese, detectEnglish, needsDateConfirm, SYSTEM, ollamaTools };
