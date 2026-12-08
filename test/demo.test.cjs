const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.BOOKING_BASE_URL = 'http://127.0.0.1:8799';

const demo = require('../demo-server.js');
const m = require('../mcp-server.js');

let server;
let base;

test.before(async () => {
  await new Promise((resolve) => {
    server = demo.server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      process.env.BOOKING_BASE_URL = base;
      resolve();
    });
  });
});

test.after(() => new Promise((r) => server.close(r)));

test('demo: list_properties returns bookable and unavailable', async () => {
  const out = await m.listProperties();
  assert.ok(out.bookable.length >= 3);
  assert.ok(out.unavailable.length >= 1);
});

test('demo: check_availability returns blocked dates', async () => {
  const out = await m.checkAvailability({ slug: 'atami' });
  assert.equal(out.slug, 'atami');
  assert.ok(Array.isArray(out.blocked_dates));
});

test('demo: estimate_price computes total', async () => {
  const out = await m.estimatePrice({ slug: 'atami', check_in: '2027-02-01', check_out: '2027-02-03', guests: 2 });
  assert.equal(out.nights, 2);
  assert.equal(out.total_yen, 110000);
});

test('demo: create_booking preview without confirm', async () => {
  const out = await m.createBooking({ slug: 'lodge', check_in: '2027-02-01', check_out: '2027-02-02', name: 'T', email: 't@example.com' });
  assert.equal(out.needs_confirm, true);
});

test('demo: full booking lifecycle with confirm', async () => {
  const created = await m.createBooking({ slug: 'lodge', check_in: '2027-02-01', check_out: '2027-02-02', guests: 2, name: 'T', email: 't@example.com', confirm: true });
  assert.ok(created.booking_id);
  assert.ok(created.checkout_url);
  const got = await m.getBooking({ booking_id: created.booking_id, guest_token: created.guest_token });
  assert.equal(got.status, 'pending');
  const guide = await m.getCheckinGuide({ booking_id: created.booking_id, guest_token: created.guest_token });
  assert.equal(guide.wifi_ssid, 'DEMO-WIFI');
  assert.ok(!('door_code' in guide));
  const mod = await m.modifyBooking({ booking_id: created.booking_id, guest_token: created.guest_token, check_in: '2027-02-01', check_out: '2027-02-03', confirm: true });
  assert.equal(mod.ok, true);
  const cancel = await m.cancelBooking({ booking_id: created.booking_id, guest_token: created.guest_token, confirm: true });
  assert.equal(cancel.status, 'cancelled');
});

test('demo: find_available returns sorted available', async () => {
  const out = await m.findAvailable({ check_in: '2027-03-01', check_out: '2027-03-03', guests: 2 });
  assert.ok(Array.isArray(out.available));
  for (let i = 1; i < out.available.length; i++) {
    assert.ok(out.available[i - 1].total_yen <= out.available[i].total_yen);
  }
});

const { handle } = require('../demo-agent.js');

test('demo-agent: 物件一覧', async () => {
  const out = await handle('物件一覧');
  assert.ok(out.includes('WHITE HOUSE'));
});

test('demo-agent: 見積', async () => {
  const out = await handle('atami を 2027-02-01 から 2027-02-03 でいくら？');
  assert.ok(out.includes('110,000'));
});

test('demo-agent: 空き検索', async () => {
  const out = await handle('2027-02-01 から 2027-02-03 空いてる？');
  assert.ok(out.includes('空き'));
});
