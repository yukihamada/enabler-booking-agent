#!/usr/bin/env node
/**
 * デモ用モック予約API（ゼロ依存・stdio不要）。
 *
 * 本物の enabler.fun / soluna-web を持たなくても、このプロジェクトの全ツールを
 * すぐ試せるようにするためのローカルHTTPサーバー。実在の予約・課金・個人情報は一切扱わない。
 *
 * 起動:
 *   node demo-server.js                 # → http://127.0.0.1:8799
 *   BOOKING_BASE_URL=http://127.0.0.1:8799 node agent.js
 *
 * 提供エンドポイント（本物と同形）:
 *   GET  /api/availability/:slug
 *   POST /api/stay/guest
 *   POST /api/stay/guest/checkout
 *   GET  /api/stay/guest/get
 *   GET  /api/stay/guest/guide
 *   POST /api/stay/guest/modify
 *   POST /api/stay/guest/cancel
 *
 * 注意: これはデモです。データはメモリ上のみ・再起動で消えます。
 */
'use strict';

const http = require('node:http');
const { PROPERTIES } = require('./mcp-server.js');

const PORT = Number(process.env.DEMO_PORT) || 8799;

// デモ用の「予約済み」日（固定）。実際の在庫ではない。
const BLOCKED = {
  atami:   ['2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01'],
  lodge:   ['2026-12-20', '2026-12-21'],
  nesting: ['2026-12-28', '2026-12-29', '2026-12-30'],
};

const bookings = new Map();
let nextId = 1000;

function pad(n) { return String(n).padStart(2, '0'); }
function today() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function nights(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }
function token() { return 'demo_' + Math.random().toString(36).slice(2, 12); }
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (p === '/health') return send(res, 200, { ok: true, demo: true });

  // 空室
  let mth = p.match(/^\/api\/availability\/([a-z]+)$/);
  if (mth && req.method === 'GET') {
    const slug = mth[1];
    if (!PROPERTIES[slug]) return send(res, 404, { error: 'not found' });
    const from = today();
    const to = new Date(Date.now() + 120 * 86400000).toISOString().slice(0, 10);
    return send(res, 200, { slug, from, to, blocked: BLOCKED[slug] || [] });
  }

  // 予約作成
  if (p === '/api/stay/guest' && req.method === 'POST') {
    const b = await readBody(req);
    const prop = PROPERTIES[b.slug];
    if (!prop) return send(res, 400, { error: 'unknown slug' });
    if (!b.check_in || !b.check_out || !b.name || !b.email) return send(res, 400, { error: 'check_in/check_out/name/email required' });
    const n = nights(b.check_in, b.check_out);
    if (n <= 0) return send(res, 400, { error: 'invalid dates' });
    const id = nextId++;
    const tk = token();
    const total = prop.nightly_yen * n + prop.cleaning_fee_yen;
    bookings.set(id, {
      id, guest_token: tk, slug: b.slug, property_name: prop.name,
      check_in: b.check_in, check_out: b.check_out, nights: n,
      guests: Number(b.guests) || 2, name: b.name, email: b.email, phone: b.phone || '',
      nightly_yen: prop.nightly_yen, total_yen: total, status: 'pending',
    });
    return send(res, 200, { booking_id: id, guest_token: tk, status: 'pending', total_yen: total });
  }

  // 決済URL（デモなのでダミー）
  if (p === '/api/stay/guest/checkout' && req.method === 'POST') {
    const b = await readBody(req);
    const bk = bookings.get(b.booking_id);
    if (!bk || bk.guest_token !== b.guest_token) return send(res, 404, { error: 'not found' });
    return send(res, 200, { url: `https://example.com/demo-checkout/${b.booking_id}`, demo: true });
  }

  // 予約取得
  if (p === '/api/stay/guest/get' && req.method === 'GET') {
    const id = Number(url.searchParams.get('booking_id'));
    const tk = url.searchParams.get('token');
    const bk = bookings.get(id);
    if (!bk || bk.guest_token !== tk) return send(res, 404, { error: 'not found' });
    return send(res, 200, { booking: publicBooking(bk) });
  }

  // チェックイン案内（ドアコード・Wi-Fiパスワードは返さない）
  if (p === '/api/stay/guest/guide' && req.method === 'GET') {
    const id = Number(url.searchParams.get('booking_id'));
    const tk = url.searchParams.get('token');
    const bk = bookings.get(id);
    if (!bk || bk.guest_token !== tk) return send(res, 404, { error: 'not found' });
    return send(res, 200, {
      booking_id: id, property_name: bk.property_name,
      address: 'デモ住所（実在しません）', map_url: 'https://maps.example.com/demo',
      check_in_time: '15:00', check_out_time: '11:00',
      wifi_ssid: 'DEMO-WIFI', notes: 'ドアコードとWi-Fiパスワードはチェックイン当日に別途ご案内します。',
    });
  }

  // 変更
  if (p === '/api/stay/guest/modify' && req.method === 'POST') {
    const b = await readBody(req);
    const bk = bookings.get(b.booking_id);
    if (!bk || bk.guest_token !== b.guest_token) return send(res, 404, { error: 'not found' });
    const newIn = b.check_in || bk.check_in;
    const newOut = b.check_out || bk.check_out;
    const n = nights(newIn, newOut);
    if (n <= 0) return send(res, 400, { error: 'invalid dates' });
    const oldTotal = bk.total_yen;
    bk.check_in = newIn; bk.check_out = newOut; bk.nights = n;
    if (b.guests) bk.guests = Number(b.guests);
    bk.total_yen = bk.nightly_yen * n + (bk.cleaning_fee_yen || 0);
    return send(res, 200, { ok: true, booking: publicBooking(bk), delta_yen: bk.total_yen - oldTotal, demo: true });
  }

  // キャンセル
  if (p === '/api/stay/guest/cancel' && req.method === 'POST') {
    const b = await readBody(req);
    const bk = bookings.get(b.booking_id);
    if (!bk || bk.guest_token !== b.guest_token) return send(res, 404, { error: 'not found' });
    bk.status = 'cancelled';
    return send(res, 200, { ok: true, status: 'cancelled', refund_yen: bk.total_yen, demo: true });
  }

  return send(res, 404, { error: 'not found' });
});

function publicBooking(bk) {
  return {
    id: bk.id, property_slug: bk.slug, property_name: bk.property_name,
    check_in: bk.check_in, check_out: bk.check_out, nights: bk.nights, guests: bk.guests,
    guest_name: bk.name, guest_email: bk.email, nightly_yen: bk.nightly_yen,
    total_yen: bk.total_yen, status: bk.status,
  };
}

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`デモ予約API: http://127.0.0.1:${PORT}  （実在の予約・課金は行いません）`);
  });
}

module.exports = { server, PROPERTIES, BLOCKED };
