const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// グローバル fetch をモックしてから MCP モジュールを読み込む。
const calls = [];
let routes = {};
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
  for (const [re, fn] of Object.entries(routes)) {
    if (new RegExp(re).test(u)) return fn(u, opts);
  }
  return { ok: false, status: 404, text: async () => JSON.stringify({ error: 'not found' }) };
};

const m = require(path.join(__dirname, '../mcp-server.js'));

function reset() { calls.length = 0; routes = {}; }
function json(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

test('list_properties lists only bookable ones with prices', async () => {
  reset();
  const out = await m.listProperties();
  const slugs = out.bookable.map(p => p.slug).sort();
  assert.deepEqual(slugs, ['atami', 'lodge', 'nesting']);
  assert.equal(out.bookable.find(p => p.slug === 'atami').nightly_yen, 55000);
  assert.ok(out.unavailable.find(u => u.slug === 'tapkop'));
});

test('resolveProperty matches by slug and by name fragment', () => {
  assert.equal(m.resolveProperty('atami').slug, 'atami');
  assert.equal(m.resolveProperty('熱海').slug, 'atami');
  assert.equal(m.resolveProperty('nope'), null);
});

test('checkAvailability rejects unavailable property with clear reason', async () => {
  reset();
  await assert.rejects(() => m.checkAvailability({ slug: 'tapkop' }), /問い合わせ制/);
});

test('checkAvailability filters blocked dates to the window', async () => {
  reset();
  routes['/api/availability/atami'] = () => json(200, {
    from: '2027-02-01', to: '2027-02-28',
    blocked: ['2027-01-30', '2027-02-10', '2027-02-20', '2027-03-05'],
  });
  const out = await m.checkAvailability({ slug: 'atami', from: '2027-02-01', to: '2027-02-28' });
  assert.deepEqual(out.blocked_dates, ['2027-02-10', '2027-02-20']);
});

test('estimatePrice computes nights and total', async () => {
  reset();
  const out = await m.estimatePrice({ slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', guests: 2 });
  assert.equal(out.nights, 2);
  assert.equal(out.total_yen, 110000);
});

test('estimatePrice rejects over-capacity guests', async () => {
  reset();
  await assert.rejects(() => m.estimatePrice({ slug: 'nesting', check_in: '2027-02-01', check_out: '2027-02-02', guests: 9 }), /定員/);
});

test('estimatePrice rejects invalid date order', async () => {
  reset();
  await assert.rejects(() => m.estimatePrice({ slug: 'atami', check_in: '2027-02-03', check_out: '2027-02-01' }), /後/);
});

test('createBooking without confirm returns preview and makes no network call', async () => {
  reset();
  const out = await m.createBooking({ slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', name: 'A', email: 'a@example.com' });
  assert.equal(out.needs_confirm, true);
  assert.equal(calls.length, 0);
});

test('createBooking with confirm creates booking then checkout', async () => {
  reset();
  routes['/api/stay/guest/checkout'] = () => json(200, { url: 'https://checkout.stripe.com/x' });
  routes['/api/stay/guest$'] = () => json(200, { booking_id: 7, guest_token: 'tok', status: 'pending' });
  const out = await m.createBooking({ slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', name: 'A', email: 'a@example.com', confirm: true });
  assert.equal(out.booking_id, 7);
  assert.equal(out.checkout_url, 'https://checkout.stripe.com/x');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.booking_id, 7);
});

const booking = {
  booking_id: 8, property_slug: 'atami', property_name: 'WHITE HOUSE 熱海',
  check_in: '2027-02-01', check_out: '2027-02-03', nights: 2, guests: 2,
  nightly_yen: 55000, total_yen: 110000, status: 'confirmed',
};

test('getBooking passes id and token', async () => {
  reset();
  routes['/api/stay/guest/get'] = () => json(200, { booking });
  const out = await m.getBooking({ booking_id: 8, guest_token: 't' });
  assert.equal(out.booking_id, 8);
  assert.match(calls[0].url, /booking_id=8/);
  assert.match(calls[0].url, /token=t/);
});

test('getCheckinGuide requires id and token, then calls guide endpoint', async () => {
  reset();
  await assert.rejects(() => m.getCheckinGuide({}), /予約ID/);
  routes['/api/stay/guest/guide'] = () => json(200, {
    ok: true, property_name: 'WHITE HOUSE 熱海', checkin_start: '16:00',
    wifi_ssid: 'WhiteHouseAtami', door_code_available: false,
  });
  const out = await m.getCheckinGuide({ booking_id: 8, guest_token: 't' });
  assert.equal(out.property_name, 'WHITE HOUSE 熱海');
  assert.equal(out.door_code_available, false);
  assert.match(calls[0].url, /booking_id=8/);
  assert.match(calls[0].url, /token=t/);
});

test('modifyBooking without confirm previews the delta, no POST', async () => {
  reset();
  routes['/api/stay/guest/get'] = () => json(200, { booking });
  const out = await m.modifyBooking({ booking_id: 8, guest_token: 't', check_out: '2027-02-05' });
  assert.equal(out.needs_confirm, true);
  assert.equal(out.preview.delta_yen, 110000);
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
});

test('modifyBooking with confirm posts to modify', async () => {
  reset();
  routes['/api/stay/guest/get'] = () => json(200, { booking });
  routes['/api/stay/guest/modify'] = () => json(200, { ok: true, delta_yen: 110000 });
  const out = await m.modifyBooking({ booking_id: 8, guest_token: 't', check_out: '2027-02-05', confirm: true });
  assert.equal(out.ok, true);
  assert.equal(calls.find(c => c.method === 'POST').body.check_out, '2027-02-05');
});

test('cancelBooking without confirm shows refund estimate', async () => {
  reset();
  routes['/api/stay/guest/get'] = () => json(200, { booking });
  const out = await m.cancelBooking({ booking_id: 8, guest_token: 't' });
  assert.equal(out.needs_confirm, true);
  assert.equal(typeof out.preview.refund_yen, 'number');
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
});

test('cancelBooking with confirm posts to cancel', async () => {
  reset();
  routes['/api/stay/guest/get'] = () => json(200, { booking });
  routes['/api/stay/guest/cancel'] = () => json(200, { ok: true, refund_yen: 110000 });
  const out = await m.cancelBooking({ booking_id: 8, guest_token: 't', confirm: true });
  assert.equal(out.ok, true);
});

test('every tool has a valid inputSchema and handler', () => {
  for (const t of m.TOOLS) {
    assert.equal(typeof t.name, 'string');
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(typeof t.handler, 'function');
  }
});

test('findAvailable returns free properties sorted by total, flags booked ones', async () => {
  reset();
  routes['/api/availability/atami'] = () => json(200, { blocked: ['2027-02-02'] });
  routes['/api/availability/lodge'] = () => json(200, { blocked: [] });
  routes['/api/availability/nesting'] = () => json(200, { blocked: [] });
  const out = await m.findAvailable({ check_in: '2027-02-01', check_out: '2027-02-03', guests: 2 });
  assert.equal(out.nights, 2);
  const availSlugs = out.available.map(a => a.slug).sort();
  assert.deepEqual(availSlugs, ['lodge', 'nesting']);
  const atami = out.all.find(a => a.slug === 'atami');
  assert.equal(atami.available, false);
  assert.deepEqual(atami.blocked_nights, ['2027-02-02']);
  assert.ok(out.available[0].total_yen <= out.available[1].total_yen);
});

test('findAvailable excludes properties over capacity', async () => {
  reset();
  routes['/api/availability/atami'] = () => json(200, { blocked: [] });
  routes['/api/availability/lodge'] = () => json(200, { blocked: [] });
  routes['/api/availability/nesting'] = () => json(200, { blocked: [] });
  const out = await m.findAvailable({ check_in: '2027-02-01', check_out: '2027-02-02', guests: 5 });
  const nesting = out.all.find(a => a.slug === 'nesting');
  assert.equal(nesting.available, false);
  assert.match(nesting.reason, /定員/);
});

test('nextAvailable finds the earliest free date for a property', async () => {
  reset();
  routes['/api/availability/atami'] = () => json(200, { blocked: [] });
  const out = await m.nextAvailable({ slug: 'atami', nights: 2 });
  assert.equal(out.results.length, 1);
  assert.ok(out.results[0].next);
  assert.equal(out.results[0].nights, 2);
});

test('cancelPolicy returns base policy without dates', async () => {
  reset();
  const out = await m.cancelPolicy({});
  assert.equal(out.free_cancel_until_days_before, 7);
  assert.match(out.summary, /7日前/);
  assert.equal(out.for_date, undefined);
});

test('cancelPolicy computes refund for a far-future date (free cancel)', async () => {
  reset();
  const out = await m.cancelPolicy({ slug: 'atami', check_in: '2030-01-01', check_out: '2030-01-03' });
  assert.equal(out.for_date.free_cancel, true);
  assert.equal(out.for_date.cancel_fee_yen, 0);
  assert.equal(out.for_date.refund_yen, 110000);
});
