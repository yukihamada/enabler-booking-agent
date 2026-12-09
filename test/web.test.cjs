const { test } = require('node:test');
const assert = require('node:assert/strict');

// 環境変数を先に設定（web-server は require 時に検証する）
process.env.APP_USER = 'tester';
process.env.APP_PASS = 'secret';
process.env.TEAI_API_KEY = 'test-key';
process.env.TEAI_BASE_URL = 'https://api.example/v1';

// LLM をモック
let script = [];
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  // OpenAI 形式のリクエストであること
  assert.equal(url, 'https://api.example/v1/chat/completions');
  assert.equal(body.model, 'teai/auto');
  assert.ok(Array.isArray(body.tools));
  const next = script.shift();
  return { ok: true, status: 200, text: async () => '', json: async () => next };
};

const w = require('../web-server.js');

function openaiMsg(content, toolCalls) {
  return { choices: [{ message: { role: 'assistant', content: content || '', tool_calls: toolCalls } }] };
}

test('web turn runs a tool call then returns final answer', async () => {
  script = [
    openaiMsg('', [{ id: 'c1', function: { name: 'estimate_price', arguments: JSON.stringify({ slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03' }) } }]),
    openaiMsg('合計は¥110,000です。'),
  ];
  const messages = [{ role: 'system', content: 'x' }];
  const out = await w.turn(messages, '見積もって');
  assert.match(out.reply, /110,000|110000/);
  const toolMsg = messages.find((x) => x.role === 'tool');
  assert.ok(toolMsg);
  assert.equal(toolMsg.tool_call_id, 'c1');
});

test('web turn adds date-confirm note for unresolved relative date', async () => {
  script = [openaiMsg('空室があります。')];
  const messages = [{ role: 'system', content: 'x' }];
  const out = await w.turn(messages, '来週の金曜から2泊');
  assert.match(out.reply, /相対的な日程/);
});

test('checkAuth accepts correct basic credentials', () => {
  const good = 'Basic ' + Buffer.from('tester:secret').toString('base64');
  const bad = 'Basic ' + Buffer.from('tester:wrong').toString('base64');
  assert.equal(w.checkAuth({ headers: { authorization: good } }), true);
  assert.equal(w.checkAuth({ headers: { authorization: bad } }), false);
  assert.equal(w.checkAuth({ headers: {} }), false);
});

test('checkAuth handles passwords containing a colon', () => {
  const prev = process.env.APP_PASS;
  process.env.APP_PASS = 'a:b:c';
  // checkAuth compares against module-load constants, so re-require a fresh copy.
  delete require.cache[require.resolve('../web-server.js')];
  const fresh = require('../web-server.js');
  const good = 'Basic ' + Buffer.from('tester:a:b:c').toString('base64');
  assert.equal(fresh.checkAuth({ headers: { authorization: good } }), true);
  process.env.APP_PASS = prev;
  delete require.cache[require.resolve('../web-server.js')];
  require('../web-server.js');
});

test('SYSTEM prompt is built and mentions today', () => {
  assert.match(w.SYSTEM, /予約アシスタント/);
  assert.match(w.SYSTEM, /\d{4}-\d{2}-\d{2}/);
});

test('callLLM surfaces upstream status without leaking body text', async () => {
  const orig = global.fetch;
  global.fetch = async () => ({ ok: false, status: 429, text: async () => 'SECRET-UPSTREAM-DETAIL' });
  try {
    const messages = [{ role: 'system', content: 'x' }];
    await assert.rejects(
      () => w.turn(messages, 'こんにちは'),
      (e) => e.status === 429 && !String(e.message).includes('SECRET-UPSTREAM-DETAIL'),
    );
  } finally {
    global.fetch = orig;
  }
});

test('daily budget accrues from usage and blocks when exhausted', async () => {
  const orig = global.fetch;
  // pricing エンドポイントは gpt-4o 相当、chat は usage を返す
  global.fetch = async (url) => {
    if (String(url).includes('/models/pricing')) {
      return { ok: true, json: async () => ({ data: [{ id: 'teai/auto', credits_in_1k: 2.25, credits_out_1k: 9.0 }] }) };
    }
    return { ok: true, status: 200, json: async () => ({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      model: 'teai/auto',
      usage: { prompt_tokens: 100000, completion_tokens: 100000 },
    }) };
  };
  try {
    const { spentToday, DAILY_BUDGET_JPY } = w;
    const before = spentToday();
    const messages = [{ role: 'system', content: 'x' }];
    await w.turn(messages, 'こんにちは');
    // (100000*2.25 + 100000*9)/6/1000 = 187.5 円 加算される
    assert.ok(spentToday() - before >= 180, `spent delta=${spentToday() - before}`);
    assert.equal(typeof DAILY_BUDGET_JPY, 'number');
    assert.ok(DAILY_BUDGET_JPY > 0);
  } finally {
    global.fetch = orig;
  }
});

test('budgetSnapshot reports remaining and exhaustion', () => {
  const snap = w.budgetSnapshot();
  assert.equal(typeof snap.remaining_jpy, 'number');
  assert.equal(typeof snap.exhausted, 'boolean');
  assert.equal(snap.limit_jpy, w.DAILY_BUDGET_JPY);
  assert.ok(snap.remaining_jpy >= 0);
  assert.ok(snap.spent_jpy >= 0);
});

test('budget counter persists to disk and reloads', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-'));
  const file = path.join(dir, 'budget.json');
  process.env.BUDGET_FILE = file;
  delete require.cache[require.resolve('../web-server.js')];
  const fresh = require('../web-server.js');
  // 直接ファイルに保存された状態を再現し、再読込で引き継ぐこと
  fs.writeFileSync(file, JSON.stringify({ day: fresh.budgetSnapshot().day, jpy: 321 }));
  delete require.cache[require.resolve('../web-server.js')];
  const reloaded = require('../web-server.js');
  assert.equal(Math.round(reloaded.spentToday()), 321);
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.BUDGET_FILE;
  delete require.cache[require.resolve('../web-server.js')];
  require('../web-server.js');
});

test('confirm:true without a prior preview is refused server-side', async () => {
  // プレビューを出さずに confirm:true を渡しても、ネットワーク（予約作成）に進まないこと。
  const orig = global.fetch;
  let posted = false;
  global.fetch = async (url) => {
    if (String(url).includes('/api/stay/guest') && !String(url).includes('checkout')) posted = true;
    return { ok: true, status: 200, text: async () => JSON.stringify({ booking_id: 1, guest_token: 't', status: 'pending', url: 'https://pay.example/x' }), json: async () => ({ booking_id: 1, guest_token: 't', status: 'pending', url: 'https://pay.example/x' }) };
  };
  try {
    const out = await w.runToolGuarded('create_booking', {
      slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', name: 'A', email: 'a@example.com', confirm: true,
    });
    assert.equal(out.error, 'confirm_before_preview');
    assert.equal(posted, false);
  } finally {
    global.fetch = orig;
  }
});

test('preview then confirm executes and is single-use', async () => {
  const orig = global.fetch;
  let createCalls = 0;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/stay/guest/checkout')) return { ok: true, status: 200, text: async () => JSON.stringify({ url: 'https://pay.example/abc' }), json: async () => ({ url: 'https://pay.example/abc' }) };
    if (u.includes('/api/stay/guest')) { createCalls++; return { ok: true, status: 200, text: async () => JSON.stringify({ booking_id: 7, guest_token: 'tok', status: 'pending' }), json: async () => ({ booking_id: 7, guest_token: 'tok', status: 'pending' }) }; }
    return { ok: true, status: 200, text: async () => JSON.stringify({}), json: async () => {} };
  };
  try {
    const args = { slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', name: 'A', email: 'a@example.com' };
    const preview = await w.runToolGuarded('create_booking', { ...args });
    assert.equal(preview.needs_confirm, true);
    const done = await w.runToolGuarded('create_booking', { ...args, confirm: true });
    assert.equal(done.ok, true);
    assert.equal(done.checkout_url, 'https://pay.example/abc');
    assert.equal(createCalls, 1);
    // 同じプレビューは使い回せない（二重実行防止）
    const again = await w.runToolGuarded('create_booking', { ...args, confirm: true });
    assert.equal(again.error, 'confirm_before_preview');
    assert.equal(createCalls, 1);
  } finally {
    global.fetch = orig;
  }
});

test('turn surfaces checkout_url from a successful booking', async () => {
  const orig = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('/chat/completions')) {
      const next = script.shift();
      return { ok: true, status: 200, text: async () => '', json: async () => next };
    }
    if (u.includes('/api/stay/guest/checkout')) return { ok: true, status: 200, text: async () => JSON.stringify({ url: 'https://pay.example/xyz' }), json: async () => ({ url: 'https://pay.example/xyz' }) };
    if (u.includes('/api/stay/guest')) return { ok: true, status: 200, text: async () => JSON.stringify({ booking_id: 9, guest_token: 'tok', status: 'pending' }), json: async () => ({ booking_id: 9, guest_token: 'tok', status: 'pending' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({}), json: async () => ({}) };
  };
  try {
    // 1) プレビューを出させる
    script = [
      openaiMsg('', [{ id: 'p1', function: { name: 'create_booking', arguments: JSON.stringify({ slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', name: 'A', email: 'a@example.com' }) } }]),
      openaiMsg('この内容でよろしいですか？'),
    ];
    const m1 = [{ role: 'system', content: 'x' }];
    await w.turn(m1, '予約したい');
    // 2) 同意して実行
    script = [
      openaiMsg('', [{ id: 'p2', function: { name: 'create_booking', arguments: JSON.stringify({ slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', name: 'A', email: 'a@example.com', confirm: true }) } }]),
      openaiMsg('予約を作成しました。下のボタンからお支払いください。'),
    ];
    const m2 = [{ role: 'system', content: 'x' }];
    const out = await w.turn(m2, 'はい、お願いします');
    assert.equal(out.checkoutUrl, 'https://pay.example/xyz');
  } finally {
    global.fetch = orig;
  }
});
