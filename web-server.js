#!/usr/bin/env node
/**
 * enabler.fun 予約アシスタント — Webアプリ（クラウドLLM版）
 *
 * ローカルOllamaの代わりに teai（OpenAI互換API）をサーバー側から呼ぶ。
 * ツールは mcp-server.js のハンドラをそのまま再利用する。
 *
 * 個人情報の扱い: 会話内容（氏名・メール等を含み得る）は、応答生成のため
 * クラウドLLM（api.teai.io）へ送信される。ブラウザには保存しない（履歴はメモリのみ）。
 *
 * 認証: Basic認証（関係者限定）。ユーザー名/パスワードは環境変数で渡す。
 *   APP_USER / APP_PASS（未設定なら起動しない）
 * LLM:
 *   TEAI_API_KEY（必須） / TEAI_BASE_URL（既定 https://api.teai.io/v1） / TEAI_MODEL（既定 teai/auto）
 *
 * 起動: node web-server.js  → http://127.0.0.1:8787
 */
'use strict';
require('./env.js'); // .env を読み込む（実環境変数が優先）

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const m = require('./mcp-server.js');
const { buildSystemPrompt, guardOutput } = require('./guard.js');

const PORT = Number(process.env.PORT) || 8787;
const APP_USER = process.env.APP_USER;
const APP_PASS = process.env.APP_PASS;
const TEAI_API_KEY = process.env.TEAI_API_KEY;
const TEAI_BASE_URL = process.env.TEAI_BASE_URL || 'https://api.teai.io/v1';
const TEAI_MODEL = process.env.TEAI_MODEL || 'teai/auto';
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 60000;

// ── 日次予算（円）────────────────────────────────────────────────────────────
// 1円 = 6クレジット（teai基準）。1リクエストの消費円 =
//   (prompt_tokens*credits_in_1k + completion_tokens*credits_out_1k) / 6000
// 既定は1日1,000円。使い切ったらその日は LLM を呼ばずに案内を返す。
const DAILY_BUDGET_JPY = Number(process.env.DAILY_BUDGET_JPY) || 1000;
const CREDITS_PER_YEN = 6;
const PRICING_URL = `${TEAI_BASE_URL.replace(/\/v1$/, '')}/v1/models/pricing`;
// 予算カウンタの永続化先。Fly では /data（volume）に置くと再起動・再デプロイをまたいで保持される。
const BUDGET_FILE = process.env.BUDGET_FILE || path.join(process.env.DATA_DIR || '/data', 'budget.json');
// モデル単価（credits/1K tokens）。取得失敗時のフォールバック。
let pricingCache = { at: 0, map: {} };
async function loadPricing() {
  if (Date.now() - pricingCache.at < 6 * 3600 * 1000 && Object.keys(pricingCache.map).length) return pricingCache.map;
  try {
    const r = await fetch(PRICING_URL, { signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const data = await r.json();
      const map = {};
      for (const p of data.data || []) {
        map[p.id] = { in: Number(p.credits_in_1k) || 0, out: Number(p.credits_out_1k) || 0 };
      }
      if (Object.keys(map).length) { pricingCache = { at: Date.now(), map }; return map; }
    }
  } catch { /* フォールバックへ */ }
  return pricingCache.map;
}
function dayKey(d = new Date()) {
  // 日本時間の日付キー（UTC+9）
  const jst = new Date(d.getTime() + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}
// 日次消費の永続状態。{ day, jpy } をファイルに保存し、再起動・別マシンでも引き継ぐ。
let spend = { day: dayKey(), jpy: 0 };
function loadSpend() {
  try {
    const raw = fs.readFileSync(BUDGET_FILE, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj.jpy === 'number' && typeof obj.day === 'string') {
      spend = { day: obj.day, jpy: obj.jpy };
    }
  } catch { /* ファイル無し・破損時は既定値のまま */ }
  if (spend.day !== dayKey()) { spend = { day: dayKey(), jpy: 0 }; }
}
function persistSpend() {
  try {
    fs.mkdirSync(path.dirname(BUDGET_FILE), { recursive: true });
    // 原子的書き込み（一時ファイル→rename）で破損を防ぐ
    const tmp = `${BUDGET_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(spend));
    fs.renameSync(tmp, BUDGET_FILE);
  } catch (e) {
    console.error(`予算ファイルの保存に失敗: ${e.message}`);
  }
}
function spentToday() {
  if (spend.day !== dayKey()) { spend = { day: dayKey(), jpy: 0 }; persistSpend(); }
  return spend.jpy;
}
function addSpend(jpy) {
  if (spend.day !== dayKey()) { spend = { day: dayKey(), jpy: 0 }; }
  spend.jpy += jpy;
  persistSpend();
}
loadSpend();

function budgetSnapshot() {
  const spent = Math.round(spentToday() * 100) / 100;
  const remaining = Math.max(0, Math.round((DAILY_BUDGET_JPY - spent) * 100) / 100);
  // 残り20%を切ったら警告、0で枯渇
  const warn = remaining > 0 && remaining <= DAILY_BUDGET_JPY * 0.2;
  return { limit_jpy: DAILY_BUDGET_JPY, spent_jpy: spent, remaining_jpy: remaining, warn, exhausted: remaining <= 0, day: dayKey() };
}
// 1呼び出しの消費円を計算して加算。単価不明時は保守的に高め(gpt-4o相当)で見積もる。
async function recordUsage(model, usage) {
  if (!usage) return 0;
  const map = await loadPricing();
  const price = map[model] || map[TEAI_MODEL] || { in: 2.25, out: 9.0 };
  const credits = (Number(usage.prompt_tokens) || 0) * price.in + (Number(usage.completion_tokens) || 0) * price.out;
  const jpy = credits / CREDITS_PER_YEN / 1000;
  addSpend(jpy);
  return jpy;
}

if (!APP_USER || !APP_PASS) {
  console.error('APP_USER / APP_PASS が未設定です。Basic認証のため必須です。');
  process.exit(1);
}
if (!TEAI_API_KEY) {
  console.error('TEAI_API_KEY が未設定です。');
  process.exit(1);
}

const SYSTEM = buildSystemPrompt();

// OpenAI tools 形式（mcp の inputSchema をそのまま使う）
const openaiTools = m.TOOLS.map((t) => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.inputSchema },
}));

async function runTool(name, args) {
  const tool = m.TOOLS.find((t) => t.name === name);
  if (!tool) return { error: `unknown tool: ${name}` };
  try {
    return await tool.handler(args || {});
  } catch (e) {
    return { error: e.message, status: e.status || null };
  }
}

// ── 不可逆操作の同意フロー（サーバー側で強制）────────────────────────────────
// create/modify/cancel は confirm:true が必須。加えて「同じ操作のプレビューを
// 直近に返していること」をサーバーが確認する。プロンプトインジェクションで
// プレビューを飛ばして confirm:true を渡しても実行させない。
const MUTATING = new Set(['create_booking', 'modify_booking', 'cancel_booking']);
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const previewed = new Map(); // signature -> { at }
function opSignature(name, args) {
  const a = { ...(args || {}) };
  delete a.confirm;
  return name + ':' + JSON.stringify(a, Object.keys(a).sort());
}
function rememberPreview(name, args) {
  previewed.set(opSignature(name, args), { at: Date.now() });
  // 古い記録を掃除
  const now = Date.now();
  for (const [k, v] of previewed) if (now - v.at > PREVIEW_TTL_MS) previewed.delete(k);
}
function hasRecentPreview(name, args) {
  const rec = previewed.get(opSignature(name, args));
  return !!(rec && Date.now() - rec.at <= PREVIEW_TTL_MS);
}
function consumePreview(name, args) {
  previewed.delete(opSignature(name, args));
}
// 実行ガード付きのツール呼び出し。不可逆操作はプレビュー未取得なら拒否する。
async function runToolGuarded(name, args) {
  if (MUTATING.has(name) && args && args.confirm === true) {
    if (!hasRecentPreview(name, args)) {
      return {
        error: 'confirm_before_preview',
        message: '実行前に内容（料金・差額・返金見込み）の確認が必要です。まず confirm を付けずに呼び出し、利用者に提示して同意を得てください。',
      };
    }
    consumePreview(name, args);
  }
  const out = await runTool(name, args);
  if (MUTATING.has(name) && out && out.needs_confirm === true) {
    rememberPreview(name, args);
  }
  return out;
}

// 同時リクエストを直列化する簡易ミューテックス。予算の check-then-act を安全にする。
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

async function callLLM(messages) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  try {
    const r = await fetch(`${TEAI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: TEAI_MODEL,
        messages,
        tools: openaiTools,
        tool_choice: 'auto',
        temperature: 0.2,
      }),
      signal: ctrl.signal,
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      const e = new Error(`LLM ${r.status}`);
      e.status = r.status;
      e.detail = detail;
      throw e;
    }
    const data = await r.json();
    // 使用量を日次予算に反映（usage が無い場合はスキップ）
    await recordUsage(data.model || TEAI_MODEL, data.usage);
    return data;
  } finally {
    clearTimeout(t);
  }
}

// 会話1ターン。messages は OpenAI 形式の履歴配列（破壊的に更新）。
// 戻り値は { reply, checkoutUrl }。checkoutUrl は予約作成成功時に決済URLを返す。
async function turn(messages, userText) {
  messages.push({ role: 'user', content: userText });
  let executed = false;
  let checkoutUrl = null;
  for (let step = 0; step < 8; step++) {
    const res = await callLLM(messages);
    const msg = res.choices?.[0]?.message || {};
    messages.push(msg);
    const toolCalls = msg.tool_calls || [];
    if (!toolCalls.length) {
      return { reply: guardOutput(msg.content || '', userText, executed), checkoutUrl };
    }
    for (const tc of toolCalls) {
      const name = tc.function?.name;
      let args = tc.function?.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
      const out = await runToolGuarded(name, args);
      if (args && args.confirm === true && out && out.ok === true) executed = true;
      // 予約作成成功時の決済URLを拾う（UIでタップ可能なボタンにする）
      if (out && out.ok === true && typeof out.checkout_url === 'string') checkoutUrl = out.checkout_url;
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) });
    }
  }
  return { reply: '（処理が長くなりました。条件を分けてお試しください。）', checkoutUrl };
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

function checkAuth(req) {
  const h = req.headers.authorization || '';
  const mth = h.match(/^Basic (.+)$/);
  if (!mth) return false;
  const decoded = Buffer.from(mth[1], 'base64').toString();
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  const u = decoded.slice(0, sep);
  const p = decoded.slice(sep + 1);
  const ok = (a, b) =>
    typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
    crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  return ok(u, APP_USER) && ok(p, APP_PASS);
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      buf += c;
      if (buf.length > 1e6) {
        done = true;
        reject(new Error('too large'));
        req.destroy();
      }
    });
    req.on('end', () => { if (done) return; try { resolve(buf ? JSON.parse(buf) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}

const INDEX_HTML = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>enabler.fun 予約アシスタント</title>
<style>
:root{--bg:#0b0d10;--card:#15181d;--line:#262b33;--fg:#e8eaed;--muted:#9aa0a6;--accent:#4f8cff;--user:#1f2937}
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;background:var(--bg);color:var(--fg);height:100vh;display:flex;flex-direction:column}
header{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header h1{font-size:15px;margin:0;font-weight:600}header .sub{font-size:12px;color:var(--muted)}
#log{flex:1;overflow-y:auto;padding:18px;display:flex;flex-direction:column;gap:12px}
.msg{max-width:760px;line-height:1.7;white-space:pre-wrap;word-break:break-word;padding:12px 15px;border-radius:12px;font-size:14px}
.user{align-self:flex-end;background:var(--user);border:1px solid #2b3648}
.bot{align-self:flex-start;background:var(--card);border:1px solid var(--line)}
.sys{align-self:center;color:var(--muted);font-size:12px;background:transparent}
form{display:flex;gap:10px;padding:14px 18px;border-top:1px solid var(--line)}
textarea{flex:1;resize:none;height:48px;background:var(--card);border:1px solid var(--line);color:var(--fg);border-radius:10px;padding:12px;font-size:14px;font-family:inherit}
button{background:var(--accent);color:#fff;border:0;border-radius:10px;padding:0 20px;font-size:14px;font-weight:600;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
button:focus-visible,textarea:focus-visible,.chip:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.chip{display:inline-block;font-size:12px;color:var(--muted);background:transparent;border:1px solid var(--line);border-radius:20px;padding:4px 12px;margin:2px 6px 0 0;cursor:pointer;font-family:inherit}
.chip:hover{border-color:var(--accent);color:var(--fg)}
#sugg{padding:0 18px 8px;display:flex;flex-wrap:wrap}
.pay{display:inline-block;margin-top:10px;background:var(--accent);color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600}
.pay:focus-visible{outline:2px solid #fff;outline-offset:2px}
</style></head><body>
<header><h1>enabler.fun 予約アシスタント</h1><span class="sub">熱海・弟子屈の宿泊予約</span><span id="status" class="sub" style="margin-left:auto" aria-live="polite"></span></header>
<div id="log" role="log" aria-live="polite" aria-label="会話"><div class="msg sys">熱海・弟子屈の空室確認、見積、予約ができます。例:「熱海を2/1から2泊、2名でいくら？」</div></div>
<div id="sugg">
<button type="button" class="chip">空いてる物件を探して</button>
<button type="button" class="chip">熱海のキャンセル料は？</button>
<button type="button" class="chip">来週金曜から2泊で熱海いくら？</button>
</div>
<form id="f"><textarea id="q" aria-label="メッセージ" placeholder="メッセージを入力（Enterで送信 / Shift+Enterで改行）"></textarea><button id="b" type="submit">送信</button></form>
<script>
const log=document.getElementById('log'),q=document.getElementById('q'),b=document.getElementById('b'),f=document.getElementById('f');
const statusEl=document.getElementById('status');
let history=[], exhausted=false;
function showStatus(bd){
  if(!bd)return;
  if(bd.exhausted){
    exhausted=true;b.disabled=true;
    statusEl.style.color='#ff6b6b';
    statusEl.textContent='ただいま混み合っています';
  }else if(bd.warn){
    statusEl.style.color='#f6c445';
    statusEl.textContent='まもなく受付を一時停止します';
  }else{
    statusEl.textContent='';
  }
}
fetch('/api/budget').then(r=>r.json()).then(showStatus).catch(()=>{});
function add(cls,text){const d=document.createElement('div');d.className='msg '+cls;d.textContent=text;log.appendChild(d);log.scrollTop=log.scrollHeight;return d;}
function addPay(url){const d=document.createElement('div');d.className='msg bot';const a=document.createElement('a');a.className='pay';a.href=url;a.target='_blank';a.rel='noopener noreferrer';a.textContent='お支払いへ進む';d.appendChild(a);log.appendChild(d);log.scrollTop=log.scrollHeight;}
document.querySelectorAll('.chip').forEach(c=>c.onclick=()=>{q.value=c.textContent;q.focus();});
async function send(){
  const text=q.value.trim();if(!text||b.disabled)return;
  q.value='';add('user',text);b.disabled=true;
  const wait=add('bot','…考えています');wait.style.opacity=.6;
  try{
    const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:text,history})});
    const data=await r.json();
    wait.remove();
    if(data.budget)showStatus(data.budget);
    if(data.error){add('bot',data.error);}
    else{add('bot',data.reply);history=data.history||history;if(data.checkout_url)addPay(data.checkout_url);}
  }catch(e){wait.remove();add('bot','通信エラーが発生しました。電波の良い場所で、もう一度お試しください。');}
  finally{if(!exhausted)b.disabled=false;q.focus();}
}
f.onsubmit=(e)=>{e.preventDefault();send();};
q.addEventListener('keydown',(e)=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();send();}});
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') return send(res, 200, { ok: true });

  if (!checkAuth(req)) {
    return send(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Basic realm="enabler-booking"' });
  }

  if (url.pathname === '/api/budget') {
    return send(res, 200, budgetSnapshot());
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
    return res.end(INDEX_HTML);
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    try {
      const body = await readBody(req);
      const userText = (body.message || '').toString().slice(0, 2000);
      if (!userText.trim()) return send(res, 400, { error: 'メッセージを入力してください。' });
      // クライアントから履歴を受け取るが、system は必ずサーバー側で先頭に固定する。
      const prior = Array.isArray(body.history)
        ? body.history.filter((x) => x && x.role && x.role !== 'system' && x.role !== 'tool' && typeof x.content === 'string').slice(-20)
        : [];
      // 予算チェックと消費を直列化し、同時リクエストでの上限超過を防ぐ。
      const result = await withLock(async () => {
        const snap = budgetSnapshot();
        if (snap.exhausted) {
          const err = new Error('exhausted');
          err.exhausted = true;
          err.budget = snap;
          throw err;
        }
        const messages = [{ role: 'system', content: SYSTEM }, ...prior];
        const { reply, checkoutUrl } = await turn(messages, userText);
        const clean = messages
          .filter((x) => (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string' && x.content)
          .map((x) => ({ role: x.role, content: x.content }));
        return { reply, history: clean, checkout_url: checkoutUrl, budget: budgetSnapshot() };
      });
      return send(res, 200, result);
    } catch (e) {
      if (e.exhausted) {
        return send(res, 429, {
          error: 'ただいま混み合っています。時間をおいて、またお試しください。',
          budget: e.budget,
        });
      }
      if (e.status) {
        console.error(`LLM error ${e.status}: ${e.detail || ''}`);
        return send(res, 502, { error: 'うまく応答できませんでした。時間をおいて、もう一度お試しください。' });
      }
      console.error(`chat error: ${e.message}`);
      return send(res, 500, { error: 'エラーが発生しました。時間をおいて、もう一度お試しください。' });
    }
  }

  return send(res, 404, { error: 'not found' });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`enabler-booking web: http://127.0.0.1:${PORT}  (model=${TEAI_MODEL})`);
  });
}

module.exports = { turn, runTool, runToolGuarded, server, checkAuth, SYSTEM, spentToday, DAILY_BUDGET_JPY, budgetSnapshot };
