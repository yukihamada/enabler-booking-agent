#!/usr/bin/env node
/**
 * enabler.fun 予約 MCP サーバー（stdio・依存ゼロ）
 *
 * ローカルLLM（Ollama）から、enabler.fun の宿泊予約を会話で扱うためのツール群。
 * 個人情報はローカルと enabler.fun / soluna-web の間だけを通し、クラウドLLMに出さない。
 *
 * 設計は DESIGN.md を参照。不可逆操作（create/modify/cancel）は confirm:true を必須にし、
 * LLMが独断で課金・返金を確定できないようにする。
 *
 * 環境変数:
 *   BOOKING_BASE_URL  既定 https://enabler.fun
 *   BOOKING_TIMEOUT_MS 既定 20000
 */
'use strict';

const DEFAULT_BASE_URL = 'https://enabler.fun';
const DEFAULT_TIMEOUT_MS = 20000;
function baseUrl() { return process.env.BOOKING_BASE_URL || DEFAULT_BASE_URL; }
function timeoutMs() { return Number(process.env.BOOKING_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS; }

// enabler.fun が公開中でオンライン予約可能な物件。
// 料金・定員は soluna-web の SOLUNA_PROPERTIES と一致させる（見積はローカル計算）。
const PROPERTIES = {
  atami:   { slug: 'atami',   name: 'WHITE HOUSE 熱海', nightly_yen: 55000, cleaning_fee_yen: 0, max_guests: 8,  min_nights: 1, location: '静岡県 熱海市', summary: '相模湾を一望するガラス張りの白邸。新幹線45分。' },
  lodge:   { slug: 'lodge',   name: 'THE LODGE 弟子屈', nightly_yen: 35000, cleaning_fee_yen: 0, max_guests: 6,  min_nights: 1, location: '北海道 弟子屈町 美留和', summary: '温泉の内風呂と薪ストーブのログキャビン。' },
  nesting: { slug: 'nesting', name: 'NESTING 弟子屈',   nightly_yen: 38000, cleaning_fee_yen: 0, max_guests: 4,  min_nights: 1, location: '北海道 弟子屈町 美留和の森', summary: 'VUILD設計。タワーサウナとジャグジー。' },
};

// 予約不可だが案内すべき物件（誤予約を防ぐ）。
const UNAVAILABLE = {
  honolulu: '共同所有募集・宿泊受付を停止しています。',
  maui: '共同所有募集・宿泊受付を停止しています。',
  tapkop: 'オンライン予約ではなく問い合わせ制です（info@solun.art へご連絡ください）。',
  instant: 'enabler.fun では公開予約を受け付けていません。',
  kumaushi: 'enabler.fun では公開予約を受け付けていません。',
  village: 'enabler.fun では公開予約を受け付けていません。',
};

function httpError(status, body) {
  const msg = (body && (body.error || body.message)) || `HTTP ${status}`;
  const e = new Error(msg);
  e.status = status;
  e.body = body;
  return e;
}

async function api(path, { method = 'GET', query, body } = {}) {
  let url = `${baseUrl()}${path}`;
  if (query) {
    const qs = new URLSearchParams(query).toString();
    if (qs) url += `?${qs}`;
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs());
  try {
    const r = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await r.text();
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!r.ok) throw httpError(r.status, json);
    return json;
  } finally {
    clearTimeout(t);
  }
}

function pad(n) { return String(n).padStart(2, '0'); }
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function isDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s)); }
function nightsBetween(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }
function resolveProperty(slugOrName) {
  const s = String(slugOrName || '').toLowerCase().trim();
  if (PROPERTIES[s]) return PROPERTIES[s];
  const hit = Object.values(PROPERTIES).find(p => p.name.toLowerCase().includes(s) || s.includes(p.slug));
  return hit || null;
}

// ── ツール実装 ────────────────────────────────────────────────────────────────

async function listProperties() {
  return {
    bookable: Object.values(PROPERTIES).map(p => ({
      slug: p.slug, name: p.name, nightly_yen: p.nightly_yen, cleaning_fee_yen: p.cleaning_fee_yen,
      max_guests: p.max_guests, min_nights: p.min_nights, location: p.location, summary: p.summary,
    })),
    unavailable: Object.entries(UNAVAILABLE).map(([slug, reason]) => ({ slug, reason })),
    currency: 'JPY',
  };
}

async function checkAvailability({ slug, from, to }) {
  const p = resolveProperty(slug);
  if (!p) {
    const u = UNAVAILABLE[String(slug || '').toLowerCase()];
    throw new Error(u ? `「${slug}」は予約できません: ${u}` : `物件が見つかりません: ${slug}`);
  }
  const data = await api(`/api/availability/${p.slug}`);
  let blocked = Array.isArray(data.blocked) ? data.blocked : [];
  if (isDate(from)) blocked = blocked.filter(d => d >= from);
  if (isDate(to)) blocked = blocked.filter(d => d <= to);
  return {
    slug: p.slug, name: p.name,
    window: { from: data.from || null, to: data.to || null },
    blocked_dates: blocked,
    booked_count: blocked.length,
  };
}

async function estimatePrice({ slug, check_in, check_out, guests }) {
  const p = resolveProperty(slug);
  if (!p) throw new Error(`物件が見つかりません: ${slug}`);
  if (!isDate(check_in) || !isDate(check_out)) throw new Error('日付は YYYY-MM-DD 形式で指定してください。');
  const nights = nightsBetween(check_in, check_out);
  if (nights <= 0) throw new Error('チェックアウトはチェックインより後にしてください。');
  if (nights > 90) throw new Error('最大90泊までです。');
  const g = Math.max(1, Math.min(p.max_guests, Number(guests) || 2));
  if (Number(guests) > p.max_guests) throw new Error(`この物件の定員は${p.max_guests}名です。`);
  const stay = p.nightly_yen * nights;
  const total = stay + p.cleaning_fee_yen;
  return {
    slug: p.slug, name: p.name, check_in, check_out, nights, guests: g,
    nightly_yen: p.nightly_yen, stay_yen: stay, cleaning_fee_yen: p.cleaning_fee_yen,
    total_yen: total, currency: 'JPY',
    note: '見積は目安です。確定額は決済画面でご確認ください。',
  };
}

async function createBooking({ slug, check_in, check_out, guests, name, email, phone, confirm }) {
  const p = resolveProperty(slug);
  if (!p) throw new Error(`物件が見つかりません: ${slug}`);
  if (!name || !email) throw new Error('お名前とメールアドレスが必要です。');
  if (confirm !== true) {
    return {
      needs_confirm: true,
      message: `次の予約を作成し、決済URLを発行します。実際の支払いは本人が決済画面で行います。よろしければ confirm:true で実行してください。`,
      preview: { slug: p.slug, name: p.name, check_in, check_out, guests: Number(guests) || 2, name, email },
    };
  }
  const created = await api('/api/stay/guest', {
    method: 'POST',
    body: { slug: p.slug, check_in, check_out, guests: Number(guests) || 2, name, email, phone: phone || '' },
  });
  const checkout = await api('/api/stay/guest/checkout', {
    method: 'POST',
    body: { booking_id: created.booking_id, guest_token: created.guest_token },
  });
  return {
    ok: true,
    booking_id: created.booking_id,
    guest_token: created.guest_token,
    status: created.status,
    checkout_url: checkout.url,
    message: '予約を作成し、決済URLを発行しました。このURLを本人が開いて支払いを完了してください（30分以内）。',
  };
}

async function getBooking({ booking_id, guest_token }) {
  if (!booking_id || !guest_token) throw new Error('予約IDとゲストトークンが必要です。');
  const data = await api('/api/stay/guest/get', { query: { booking_id, token: guest_token } });
  return data.booking;
}

// 予約済みゲスト向けのチェックイン案内（住所・地図・チェックイン時刻・Wi-Fi SSID・注意）。
// ドアコード・Wi-Fiパスワードはサーバー側で返さない設計。
async function getCheckinGuide({ booking_id, guest_token }) {
  if (!booking_id || !guest_token) throw new Error('予約IDとゲストトークンが必要です。');
  return api('/api/stay/guest/guide', { query: { booking_id, token: guest_token } });
}

async function modifyBooking({ booking_id, guest_token, check_in, check_out, guests, confirm }) {
  if (!booking_id || !guest_token) throw new Error('予約IDとゲストトークンが必要です。');
  const current = await getBooking({ booking_id, guest_token });
  const newIn = check_in || current.check_in;
  const newOut = check_out || current.check_out;
  const newGuests = Number(guests) || current.guests;
  const nights = nightsBetween(newIn, newOut);
  const delta = current.nightly_yen * nights - current.nightly_yen * current.nights;
  if (confirm !== true) {
    return {
      needs_confirm: true,
      message: `予約 #${booking_id} を次のように変更します。差額は ${delta >= 0 ? '+' : ''}¥${delta.toLocaleString()} です。よろしければ confirm:true で実行してください。`,
      preview: { from: { check_in: current.check_in, check_out: current.check_out }, to: { check_in: newIn, check_out: newOut, guests: newGuests }, delta_yen: delta },
    };
  }
  return api('/api/stay/guest/modify', {
    method: 'POST',
    body: { booking_id, guest_token, check_in: newIn, check_out: newOut, guests: newGuests },
  });
}

async function cancelBooking({ booking_id, guest_token, confirm }) {
  if (!booking_id || !guest_token) throw new Error('予約IDとゲストトークンが必要です。');
  const current = await getBooking({ booking_id, guest_token });
  const daysUntil = Math.ceil((new Date(current.check_in + 'T00:00:00+09:00') - Date.now()) / 86400000);
  const cancelFee = daysUntil < 7 ? current.nightly_yen : 0;
  const refund = Math.max(0, current.total_yen - cancelFee);
  if (confirm !== true) {
    return {
      needs_confirm: true,
      message: `予約 #${booking_id}（${current.check_in}〜${current.check_out}）をキャンセルします。返金見込み ¥${refund.toLocaleString()}（キャンセル料 ¥${cancelFee.toLocaleString()}）。よろしければ confirm:true で実行してください。`,
      preview: { booking_id, check_in: current.check_in, refund_yen: refund, cancel_fee_yen: cancelFee, days_until: daysUntil },
    };
  }
  return api('/api/stay/guest/cancel', { method: 'POST', body: { booking_id, guest_token } });
}

// 指定物件の blocked 日付集合を取得（範囲フィルタなしの生データ）。
async function blockedSet(slug) {
  const data = await api(`/api/availability/${slug}`);
  return new Set(Array.isArray(data.blocked) ? data.blocked : []);
}

// [check_in, check_out) の各泊がすべて空いているか。check_out 当日は泊まらないので対象外。
function rangeIsFree(blocked, check_in, check_out) {
  const nights = nightsBetween(check_in, check_out);
  const blockedNights = [];
  for (let i = 0; i < nights; i++) {
    const d = addDays(check_in, i);
    if (blocked.has(d)) blockedNights.push(d);
  }
  return { free: blockedNights.length === 0, blocked_nights: blockedNights };
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// 複数物件を横断して、指定日程に空きがある物件を探す。
async function findAvailable({ check_in, check_out, guests }) {
  if (!isDate(check_in) || !isDate(check_out)) throw new Error('日付は YYYY-MM-DD 形式で指定してください。');
  const nights = nightsBetween(check_in, check_out);
  if (nights <= 0) throw new Error('チェックアウトはチェックインより後にしてください。');
  const g = Number(guests) || 0;
  const results = [];
  for (const p of Object.values(PROPERTIES)) {
    const entry = { slug: p.slug, name: p.name, nightly_yen: p.nightly_yen, max_guests: p.max_guests };
    if (g > p.max_guests) { results.push({ ...entry, available: false, reason: `定員${p.max_guests}名を超えています` }); continue; }
    if (nights < p.min_nights) { results.push({ ...entry, available: false, reason: `最低${p.min_nights}泊から` }); continue; }
    try {
      const blocked = await blockedSet(p.slug);
      const r = rangeIsFree(blocked, check_in, check_out);
      if (r.free) {
        results.push({ ...entry, available: true, total_yen: p.nightly_yen * nights + p.cleaning_fee_yen, nights });
      } else {
        results.push({ ...entry, available: false, reason: '予約済みの日があります', blocked_nights: r.blocked_nights });
      }
    } catch (e) {
      results.push({ ...entry, available: false, reason: `空室取得エラー: ${e.message}` });
    }
  }
  const available = results.filter(r => r.available).sort((a, b) => a.total_yen - b.total_yen);
  return { check_in, check_out, nights, guests: g || null, available, all: results };
}

// 各物件の「次に予約できる最短日」を返す（今日から最大90日先まで、1泊で探す）。
async function nextAvailable({ slug, nights: wantNights }) {
  const want = Math.max(1, Number(wantNights) || 1);
  const targets = slug ? [resolveProperty(slug)].filter(Boolean) : Object.values(PROPERTIES);
  if (slug && !targets.length) throw new Error(`物件が見つかりません: ${slug}`);
  const today = todayStr();
  const out = [];
  for (const p of targets) {
    try {
      const blocked = await blockedSet(p.slug);
      let found = null;
      for (let i = 1; i <= 90; i++) {
        const start = addDays(today, i);
        const end = addDays(start, want);
        if (rangeIsFree(blocked, start, end).free) { found = { check_in: start, check_out: end }; break; }
      }
      out.push({ slug: p.slug, name: p.name, nights: want, next: found, total_yen: found ? p.nightly_yen * want + p.cleaning_fee_yen : null });
    } catch (e) {
      out.push({ slug: p.slug, name: p.name, next: null, error: e.message });
    }
  }
  return { from: today, nights: want, results: out };
}

// キャンセルポリシーの案内。check_in を渡すと、その予約の返金見込みも計算する。
async function cancelPolicy({ slug, check_in, check_out }) {
  const policy = {
    summary: 'チェックイン7日前まで無料キャンセル（全額返金）。以降は1泊分のキャンセル料を差し引いて返金。',
    free_cancel_until_days_before: 7,
    late_fee: '1泊分の宿泊料',
    refund_method: 'Stripe（カード明細に数日〜2週間で反映）',
  };
  if (isDate(check_in)) {
    const daysUntil = Math.ceil((new Date(check_in + 'T00:00:00+09:00') - Date.now()) / 86400000);
    const p = slug ? resolveProperty(slug) : null;
    const nightly = p ? p.nightly_yen : null;
    const nights = isDate(check_out) ? nightsBetween(check_in, check_out) : null;
    const paidTotal = p && nights ? nightly * nights + p.cleaning_fee_yen : null;
    const cancelFee = daysUntil < 7 ? nightly : 0;
    policy.for_date = {
      check_in, days_until: daysUntil,
      free_cancel: daysUntil >= 7,
      cancel_fee_yen: cancelFee,
      refund_yen: paidTotal != null ? Math.max(0, paidTotal - cancelFee) : null,
    };
  }
  return policy;
}

// ── MCP ツール定義 ───────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'list_properties',
    description: 'enabler.fun で予約できる宿泊物件の一覧（料金・定員・場所）と、予約できない物件の理由を返す。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: listProperties,
  },
  {
    name: 'check_availability',
    description: '指定物件の空室を確認する。予約済み（blocked）の日付一覧を返す。from/to で範囲を絞れる。',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: '物件slug（atami / lodge / nesting）または物件名' },
        from: { type: 'string', description: '範囲開始 YYYY-MM-DD（任意）' },
        to: { type: 'string', description: '範囲終了 YYYY-MM-DD（任意）' },
      },
      required: ['slug'],
    },
    handler: checkAvailability,
  },
  {
    name: 'estimate_price',
    description: '日程と人数から宿泊料・清掃費・合計（円）を計算する。予約はしない。',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        check_in: { type: 'string', description: 'YYYY-MM-DD' },
        check_out: { type: 'string', description: 'YYYY-MM-DD' },
        guests: { type: 'integer', description: '人数（既定2）' },
      },
      required: ['slug', 'check_in', 'check_out'],
    },
    handler: estimatePrice,
  },
  {
    name: 'create_booking',
    description: 'ゲスト予約を作成し、決済URLを発行する。不可逆（課金）のため confirm:true が必須。confirm無しでは確認用プレビューだけ返す。',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        check_in: { type: 'string' },
        check_out: { type: 'string' },
        guests: { type: 'integer' },
        name: { type: 'string', description: '宿泊者氏名' },
        email: { type: 'string' },
        phone: { type: 'string' },
        confirm: { type: 'boolean', description: '実行する場合のみ true' },
      },
      required: ['slug', 'check_in', 'check_out', 'name', 'email'],
    },
    handler: createBooking,
  },
  {
    name: 'get_booking',
    description: '予約IDとゲストトークンで予約内容を取得する。',
    inputSchema: {
      type: 'object',
      properties: {
        booking_id: { type: 'integer' },
        guest_token: { type: 'string' },
      },
      required: ['booking_id', 'guest_token'],
    },
    handler: getBooking,
  },
  {
    name: 'get_checkin_guide',
    description: '予約済みゲスト向けのチェックイン案内（住所・地図・チェックイン/アウト時刻・Wi-Fi SSID・注意事項）を返す。ドアコード・Wi-Fiパスワードは返さない。',
    inputSchema: {
      type: 'object',
      properties: {
        booking_id: { type: 'integer' },
        guest_token: { type: 'string' },
      },
      required: ['booking_id', 'guest_token'],
    },
    handler: getCheckinGuide,
  },
  {
    name: 'modify_booking',
    description: '確定済み予約の日程・人数を変更する。差額を決済/返金するため confirm:true が必須。confirm無しでは差額プレビューだけ返す。',
    inputSchema: {
      type: 'object',
      properties: {
        booking_id: { type: 'integer' },
        guest_token: { type: 'string' },
        check_in: { type: 'string' },
        check_out: { type: 'string' },
        guests: { type: 'integer' },
        confirm: { type: 'boolean' },
      },
      required: ['booking_id', 'guest_token'],
    },
    handler: modifyBooking,
  },
  {
    name: 'cancel_booking',
    description: '予約をキャンセルし返金する。不可逆のため confirm:true が必須。confirm無しでは返金見込みを返す。',
    inputSchema: {
      type: 'object',
      properties: {
        booking_id: { type: 'integer' },
        guest_token: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['booking_id', 'guest_token'],
    },
    handler: cancelBooking,
  },
  {
    name: 'find_available',
    description: '指定日程・人数で、全物件を横断して空いている物件を探す。予約はしない。安い順に返す。',
    inputSchema: {
      type: 'object',
      properties: {
        check_in: { type: 'string', description: 'YYYY-MM-DD' },
        check_out: { type: 'string', description: 'YYYY-MM-DD' },
        guests: { type: 'integer', description: '人数（任意）' },
      },
      required: ['check_in', 'check_out'],
    },
    handler: findAvailable,
  },
  {
    name: 'next_available',
    description: '各物件（または指定物件）の次に予約できる最短日を返す。nights で泊数を指定（既定1）。',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: '物件slug（省略時は全物件）' },
        nights: { type: 'integer', description: '泊数（既定1）' },
      },
      additionalProperties: false,
    },
    handler: nextAvailable,
  },
  {
    name: 'cancel_policy',
    description: 'キャンセルポリシーを返す。slug と check_in（必要なら check_out）を渡すと、その日程の返金見込みも計算する。',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        check_in: { type: 'string', description: 'YYYY-MM-DD（任意）' },
        check_out: { type: 'string', description: 'YYYY-MM-DD（任意）' },
      },
      additionalProperties: false,
    },
    handler: cancelPolicy,
  },
];

// ── MCP stdio プロトコル ──────────────────────────────────────────────────────

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'enabler-booking', version: '1.0.0' },
      },
    });
  }
  if (method === 'tools/list') {
    return send({
      jsonrpc: '2.0', id,
      result: { tools: TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) },
    });
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${name}` } });
    }
    try {
      const out = await tool.handler(args);
      return send({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false },
      });
    } catch (e) {
      return send({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: JSON.stringify({ error: e.message, status: e.status || null }) }], isError: true },
      });
    }
  }
  if (method && method.startsWith('notifications/')) return; // 通知は無視
  if (id !== undefined) {
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

function startStdio() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      Promise.resolve(handle(msg)).catch((e) => {
        if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } });
      });
    }
  });
}

if (require.main === module) startStdio();

// テスト用にエクスポート（標準実行時は stdio ループが動く）
module.exports = { PROPERTIES, UNAVAILABLE, TOOLS, listProperties, checkAvailability, estimatePrice, createBooking, getBooking, getCheckinGuide, modifyBooking, cancelBooking, findAvailable, nextAvailable, cancelPolicy, resolveProperty, isDate, nightsBetween };
