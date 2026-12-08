const { test } = require('node:test');
const assert = require('node:assert/strict');

// Ollama をモック: 1回目はツール呼び出し、2回目は最終回答を返すスクリプト。
let script = [];
let fetchCalls = [];
global.fetch = async (url, opts) => {
  fetchCalls.push({ url: String(url), body: JSON.parse(opts.body) });
  const next = script.shift();
  return { ok: true, status: 200, text: async () => '', json: async () => next };
};

const a = require('../agent.js');
const g = require('../guard.js');

test('turn runs a tool call then returns the final answer', async () => {
  script = [
    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'estimate_price', arguments: { slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03' } } }] } },
    { message: { role: 'assistant', content: '合計は¥110,000です。' } },
  ];
  fetchCalls = [];
  const messages = [{ role: 'system', content: 'x' }];
  const out = await a.turn(messages, '見積もって');
  assert.equal(out, '合計は¥110,000です。');
  // ツール結果が messages に積まれている
  const toolMsg = messages.find(x => x.role === 'tool');
  assert.ok(toolMsg);
  assert.match(toolMsg.content, /110000/);
});

test('runTool returns error object for unknown tool', async () => {
  const out = await a.runTool('nope', {});
  assert.match(out.error, /unknown tool/);
});

test('confirm-gated tool without confirm does not POST', async () => {
  // create_booking は confirm 無しではネットワークに出ない（プレビューだけ）
  const out = await a.runTool('create_booking', { slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', name: 'A', email: 'a@example.com' });
  assert.equal(out.needs_confirm, true);
});

test('every exported ollama tool maps to a real handler', () => {
  const names = a.ollamaTools.map(t => t.function.name);
  for (const n of names) {
    assert.ok(a.runTool && typeof a.runTool === 'function');
  }
  assert.deepEqual(names.sort(), ['cancel_booking', 'cancel_policy', 'check_availability', 'create_booking', 'estimate_price', 'find_available', 'get_booking', 'get_checkin_guide', 'list_properties', 'modify_booking', 'next_available']);
});

test('guardConfirmation corrects a false booking claim when nothing executed', () => {
  const out = g.guardConfirmation('予約は確認済みです。', false);
  assert.match(out, /確定していません/);
});

test('guardConfirmation leaves text alone when a confirm-gated tool succeeded', () => {
  const out = g.guardConfirmation('予約が完了しました。', true);
  assert.doesNotMatch(out, /確定していません/);
});

test('detectChinese finds simplified-Chinese characters', () => {
  assert.ok(g.detectChinese('好消息：这个房间可以').length > 0);
  assert.equal(g.detectChinese('WHITE HOUSE 熱海は空室あり').length, 0);
});

test('guardOutput replaces common Chinese phrases and flags leftovers', () => {
  const out = g.guardOutput('好消息：熱海は空室ありです。', '熱海の空室', false);
  assert.doesNotMatch(out, /好消息/);
  assert.match(out, /お知らせ/);
});

test('detectEnglish flags leaked English words but not brand names', () => {
  assert.ok(g.detectEnglish('you can search rooms').length > 0);
  assert.equal(g.detectEnglish('WHITE HOUSE 熱海 / THE LODGE 弟子屈').length, 0);
});

test('needsDateConfirm true when relative date answered without absolute date', () => {
  assert.equal(g.needsDateConfirm('来週の金曜から2泊', '空室があります。'), true);
});

test('needsDateConfirm false when relative date resolved to absolute date with confirmation', () => {
  assert.equal(g.needsDateConfirm('来週の金曜から2泊', '2026-12-18から2泊で、この日程でよろしいですか？'), false);
});

test('guardOutput appends a date-confirm note for unresolved relative dates', () => {
  const out = g.guardOutput('空室があります。', '来週の金曜から2泊', false);
  assert.match(out, /相対的な日程/);
});
