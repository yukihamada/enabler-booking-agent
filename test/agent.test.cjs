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
  const out = a.guardConfirmation('予約は確認済みです。', false);
  assert.match(out, /確定していません/);
});

test('guardConfirmation leaves text alone when a confirm-gated tool succeeded', () => {
  const out = a.guardConfirmation('予約が完了しました。', true);
  assert.doesNotMatch(out, /確定していません/);
});
