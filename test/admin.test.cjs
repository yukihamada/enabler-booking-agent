const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ADMIN_KEY = 'test-admin-key';
process.env.ADMIN_BASE_URL = 'https://admin.example';
process.env.TEAI_API_KEY = 'test-key';
process.env.TEAI_BASE_URL = 'https://api.example/v1';
process.env.ADMIN_WEB_USER = 'admin';
process.env.ADMIN_WEB_PASS = 'pw';

// fetch モック。URL とメソッドを記録し、シナリオに応じた応答を返す。
let calls = [];
let responder = () => ({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) });
global.fetch = async (url, opts = {}) => {
  calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
  return responder(url, opts);
};

const at = require('../admin-tools.js');
const aw = require('../admin-web-server.js');

function jsonResp(obj) {
  return { ok: true, status: 200, text: async () => JSON.stringify(obj), json: async () => obj };
}
function llmResp(content, toolCalls) {
  return jsonResp({ choices: [{ message: { role: 'assistant', content: content || '', tool_calls: toolCalls } }] });
}

test('admin api sends x-admin-key header and never leaks it in body', async () => {
  calls = [];
  responder = () => jsonResp([{ id: 1, property_slug: 'atami', check_in: '2026-12-20', check_out: '2026-12-21', nights: 1, guests: 2, status: 'confirmed', guest_name: 'A', guest_email: 'a@x' }]);
  const out = await at.listBookings({});
  assert.equal(out.count, 1);
  assert.equal(calls[0].headers['x-admin-key'], 'test-admin-key');
  assert.ok(!JSON.stringify(calls[0].body || '').includes('test-admin-key'));
});

test('listBookings filters by status and date', async () => {
  responder = () => jsonResp([
    { id: 1, status: 'confirmed', check_in: '2026-12-20' },
    { id: 2, status: 'pending', check_in: '2026-12-25' },
    { id: 3, status: 'confirmed', check_in: '2027-01-10' },
  ]);
  const out = await at.listBookings({ status: 'confirmed', to: '2026-12-31' });
  assert.equal(out.count, 1);
  assert.equal(out.bookings[0].id, 1);
});

test('bookingAnalytics passes months query', async () => {
  calls = [];
  responder = () => jsonResp({ total: 10, totalNights: 20 });
  const out = await at.bookingAnalytics({ months: 3 });
  assert.equal(out.total, 10);
  assert.match(calls[0].url, /months=3/);
});

test('closeStaleCleaning without confirm is a dry run', async () => {
  calls = [];
  responder = () => jsonResp({ dry: true, matched: 5, closed: 0 });
  const out = await at.closeStaleCleaning({ days: 30 });
  assert.equal(out.needs_confirm, true);
  assert.equal(out.preview.matched, 5);
  const body = JSON.parse(calls[0].body);
  assert.equal(body.dry, true);
});

test('closeStaleCleaning with confirm executes (dry:false)', async () => {
  calls = [];
  responder = () => jsonResp({ dry: false, matched: 5, closed: 5 });
  const out = await at.closeStaleCleaning({ days: 30, confirm: true });
  assert.equal(out.closed, 5);
  const body = JSON.parse(calls[0].body);
  assert.equal(body.dry, false);
});

test('cancelCabinReservation requires confirm', async () => {
  calls = [];
  responder = () => jsonResp({ ok: true });
  const preview = await at.cancelCabinReservation({ id: 7 });
  assert.equal(preview.needs_confirm, true);
  assert.equal(calls.length, 0); // 実行しない
  const done = await at.cancelCabinReservation({ id: 7, confirm: true });
  assert.equal(done.ok, true);
  assert.equal(calls[0].method, 'PATCH');
  assert.match(calls[0].url, /\/api\/cabin\/reservations\/7\/cancel/);
});

test('admin web turn runs tool then answers', async () => {
  calls = [];
  let n = 0;
  responder = () => {
    n++;
    if (n === 1) return llmResp('', [{ id: 'c1', function: { name: 'booking_analytics', arguments: JSON.stringify({ months: 3 }) } }]);
    return llmResp('今月の売上は¥1,000,000です。');
  };
  const messages = [{ role: 'system', content: 'x' }];
  const out = await aw.turn(messages, '今月の売上は？');
  assert.match(out, /1,000,000/);
});

test('admin web turn marks executed on confirmed write', async () => {
  let n = 0;
  responder = (url) => {
    n++;
    if (n === 1) return llmResp('', [{ id: 'c1', function: { name: 'close_stale_cleaning', arguments: JSON.stringify({ days: 30, confirm: true }) } }]);
    return llmResp('予約は完了しました。');
  };
  // close_stale_cleaning の実行結果を closed 付きで返す
  const orig = responder;
  responder = (url, opts) => {
    if (String(url).includes('/api/admin/cleaning/close-stale')) return jsonResp({ closed: 5, matched: 5 });
    return orig(url, opts);
  };
  const messages = [{ role: 'system', content: 'x' }];
  const out = await aw.turn(messages, '清掃を片付けて');
  // executed=true なので「予約完了」の打ち消し注記は付かない
  assert.ok(!/確定していません/.test(out));
});

test('admin checkAuth validates basic credentials', () => {
  const good = 'Basic ' + Buffer.from('admin:pw').toString('base64');
  const bad = 'Basic ' + Buffer.from('admin:no').toString('base64');
  assert.equal(aw.checkAuth({ headers: { authorization: good } }), true);
  assert.equal(aw.checkAuth({ headers: { authorization: bad } }), false);
});

test('admin SYSTEM prompt mentions admin role', () => {
  assert.match(aw.SYSTEM, /管理アシスタント/);
});
