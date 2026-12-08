#!/usr/bin/env node
/**
 * enabler.fun / SOLUNA 管理エージェント用ツール（stdio・依存ゼロ）。
 *
 * ゲスト向け予約アシスタント（mcp-server.js）とは別系統。
 * 管理者だけが使う読み取り中心＋限定的な書き込みツールを提供する。
 *
 * 認証: soluna-web の管理APIは x-admin-key ヘッダ（ADMIN_KEY）で認証する。
 *   ADMIN_KEY 環境変数が必須。値はログ・出力に出さない。
 *   ADMIN_BASE_URL 既定 https://soluna-web.fly.dev
 *
 * 安全境界:
 *   - 読み取り系（一覧・集計・空室・清掃）はそのまま実行。
 *   - 書き込み系（キャンセル・清掃クローズ）は confirm:true が必須。
 *     confirm 無しでは「何が起きるか」のプレビューだけ返す。
 */
'use strict';

const BASE_URL = process.env.ADMIN_BASE_URL || 'https://soluna-web.fly.dev';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const TIMEOUT_MS = Number(process.env.ADMIN_TIMEOUT_MS) || 20000;

function httpError(status, body) {
  const msg = (body && (body.error || body.message)) || `HTTP ${status}`;
  const e = new Error(msg);
  e.status = status;
  e.body = body;
  return e;
}

async function api(path, { method = 'GET', query, body } = {}) {
  if (!ADMIN_KEY) throw new Error('ADMIN_KEY が未設定です（管理者認証に必要）。');
  // soluna-web の管理APIは x-admin-key ヘッダで認証する（既定）。
  // 一部エンドポイントは ?key= クエリも要求するため、ADMIN_QUERY_KEY=1 のときだけ
  // クエリにもキーを付ける。既定はヘッダのみにして、キーがURL・アクセスログに
  // 残るのを避ける（サーバー間通信のみ）。
  const useQueryKey = process.env.ADMIN_QUERY_KEY === '1';
  const merged = useQueryKey ? { ...(query || {}), key: ADMIN_KEY } : { ...(query || {}) };
  let url = `${BASE_URL}${path}`;
  const qs = new URLSearchParams(merged).toString();
  if (qs) url += `?${qs}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method,
      headers: {
        'x-admin-key': ADMIN_KEY,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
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

// ── 読み取り系 ──────────────────────────────────────────────────────────────

// ゲスト予約（soluna_bookings）の一覧。member_email 付き。
async function listBookings({ status, from, to } = {}) {
  const rows = await api('/api/soluna/admin/bookings');
  let list = Array.isArray(rows) ? rows : [];
  if (status) list = list.filter((b) => b.status === status);
  if (from) list = list.filter((b) => (b.check_in || '') >= from);
  if (to) list = list.filter((b) => (b.check_in || '') <= to);
  return {
    count: list.length,
    bookings: list.map((b) => ({
      id: b.id,
      property_slug: b.property_slug,
      check_in: b.check_in,
      check_out: b.check_out,
      nights: b.nights,
      guests: b.guests,
      status: b.status,
      guest_name: b.guest_name,
      guest_email: b.guest_email || b.email || null,
      total_yen: b.total_yen ?? b.amount_yen ?? null,
      source: b.source || null,
    })),
  };
}

// Beds24（外部OTA含む）予約の一覧。channel 別。
async function listBeds24Bookings({ property, channel, from } = {}) {
  const data = await api('/api/soluna/admin/beds24-bookings');
  let list = data.bookings || [];
  if (property) list = list.filter((b) => (b.property_name || '').includes(property) || b.property_slug === property);
  if (channel) list = list.filter((b) => (b.channel || '').toLowerCase().includes(channel.toLowerCase()));
  if (from) list = list.filter((b) => (b.check_in || '') >= from);
  return { count: list.length, bookings: list };
}

// 予約分析（チャネル別・物件別・月別・合計）。
async function bookingAnalytics({ months } = {}) {
  return api('/api/soluna/admin/booking-analytics', { query: months ? { months } : undefined });
}

// 直近のKPI（イベント・ファネル・新規メール・新規会員）。
async function kpi({ days } = {}) {
  return api('/api/admin/kpi', { query: days ? { days } : undefined });
}

// ページビュー集計。
async function pageviews({ days } = {}) {
  return api('/api/admin/pageviews', { query: days ? { days } : undefined });
}

// 清掃タスク一覧。
async function listCleaning() {
  const tasks = await api('/api/admin/cleaning');
  return { count: Array.isArray(tasks) ? tasks.length : 0, tasks };
}

// 管理ダッシュボード（会員・相談・購入・PV）。
async function dashboard() {
  return api('/api/soluna/admin/dashboard');
}

// ── 書き込み系（confirm必須）──────────────────────────────────────────────────

// 古い未完了の清掃タスクを一括クローズ。confirm無しはドライラン。
async function closeStaleCleaning({ days, confirm } = {}) {
  const d = Math.max(1, Number(days) || 30);
  if (confirm !== true) {
    const preview = await api('/api/admin/cleaning/close-stale', { method: 'POST', body: { days: d, dry: true } });
    return {
      needs_confirm: true,
      message: `${d}日より前のチェックアウトで、未完了(pending)の清掃タスク ${preview.matched} 件を「完了」にします。よろしければ confirm:true で実行してください。`,
      preview,
    };
  }
  return api('/api/admin/cleaning/close-stale', { method: 'POST', body: { days: d, dry: false } });
}

// cabin 予約のキャンセル（管理）。
async function cancelCabinReservation({ id, confirm } = {}) {
  if (!id) throw new Error('予約ID(id)が必要です。');
  if (confirm !== true) {
    return {
      needs_confirm: true,
      message: `cabin予約 #${id} をキャンセルします。取り消せません。よろしければ confirm:true で実行してください。`,
      preview: { id },
    };
  }
  return api(`/api/cabin/reservations/${encodeURIComponent(id)}/cancel`, {
    method: 'PATCH',
  });
}

// ── MCP ツール定義 ───────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'list_bookings',
    description: 'ゲスト予約（soluna_bookings）の一覧を返す。status/from/to で絞れる。読み取り専用。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'pending / confirmed / cancelled など' },
        from: { type: 'string', description: 'チェックイン下限 YYYY-MM-DD' },
        to: { type: 'string', description: 'チェックイン上限 YYYY-MM-DD' },
      },
      additionalProperties: false,
    },
    handler: listBookings,
  },
  {
    name: 'list_beds24_bookings',
    description: 'Beds24経由（Airbnb/Booking.com含む）の予約一覧。property/channel/from で絞れる。読み取り専用。',
    inputSchema: {
      type: 'object',
      properties: {
        property: { type: 'string', description: '物件名の一部 or slug' },
        channel: { type: 'string', description: 'Airbnb / Booking.com / Direct など' },
        from: { type: 'string', description: 'チェックイン下限 YYYY-MM-DD' },
      },
      additionalProperties: false,
    },
    handler: listBeds24Bookings,
  },
  {
    name: 'booking_analytics',
    description: '予約分析（チャネル別・物件別・月別の売上/泊数/件数、合計）。読み取り専用。',
    inputSchema: {
      type: 'object',
      properties: { months: { type: 'integer', description: '遡る月数（既定6、最大24）' } },
      additionalProperties: false,
    },
    handler: bookingAnalytics,
  },
  {
    name: 'kpi',
    description: '直近のKPI（イベント・ファネル・新規メール・新規会員）。読み取り専用。',
    inputSchema: {
      type: 'object',
      properties: { days: { type: 'integer', description: '集計日数（既定30）' } },
      additionalProperties: false,
    },
    handler: kpi,
  },
  {
    name: 'pageviews',
    description: 'ページビュー集計（訪問者数・日別・上位ページ・参照元）。読み取り専用。',
    inputSchema: {
      type: 'object',
      properties: { days: { type: 'integer', description: '集計日数（既定14、最大90）' } },
      additionalProperties: false,
    },
    handler: pageviews,
  },
  {
    name: 'list_cleaning',
    description: '清掃タスクの一覧を返す。読み取り専用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: listCleaning,
  },
  {
    name: 'dashboard',
    description: '管理ダッシュボード（最近の会員・相談・購入・PV）。読み取り専用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: dashboard,
  },
  {
    name: 'close_stale_cleaning',
    description: '古い未完了の清掃タスクを一括クローズする。書き込み操作のため confirm:true が必須。confirm無しはドライラン（件数のみ）。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'この日数より前のチェックアウトを対象（既定30）' },
        confirm: { type: 'boolean', description: '実行する場合のみ true' },
      },
      additionalProperties: false,
    },
    handler: closeStaleCleaning,
  },
  {
    name: 'cancel_cabin_reservation',
    description: 'cabin予約をキャンセルする。不可逆のため confirm:true が必須。confirm無しはプレビューだけ返す。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'cabin予約ID' },
        confirm: { type: 'boolean', description: '実行する場合のみ true' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    handler: cancelCabinReservation,
  },
];

// ── MCP stdio プロトコル ──────────────────────────────────────────────────────

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0', id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'enabler-admin', version: '1.0.0' } },
    });
  }
  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } });
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${name}` } });
    try {
      const out = await tool.handler(args);
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false } });
    } catch (e) {
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ error: e.message, status: e.status || null }) }], isError: true } });
    }
  }
  if (method && method.startsWith('notifications/')) return;
  if (id !== undefined) return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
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

module.exports = { TOOLS, listBookings, listBeds24Bookings, bookingAnalytics, kpi, pageviews, listCleaning, dashboard, closeStaleCleaning, cancelCabinReservation };
