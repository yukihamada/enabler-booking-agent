#!/usr/bin/env node
/**
 * enabler.fun / SOLUNA 管理エージェント — Webアプリ（クラウドLLM版）
 *
 * ゲスト向け（web-server.js）とは別系統。管理者だけが使う。
 * soluna-web の管理APIを x-admin-key で叩くツールを、teai（OpenAI互換）のtool callingで会話操作する。
 *
 * 認証: Basic認証（管理者限定）。APP_USER/APP_PASS とは別の ADMIN_WEB_USER / ADMIN_WEB_PASS。
 * LLM: TEAI_API_KEY / TEAI_BASE_URL / TEAI_MODEL
 * 管理API: ADMIN_KEY（必須・値はログに出さない） / ADMIN_BASE_URL（既定 https://soluna-web.fly.dev）
 *
 * 起動: node admin-web-server.js → http://127.0.0.1:8788
 */
'use strict';
require('./env.js'); // .env を読み込む（実環境変数が優先）

const http = require('node:http');
const crypto = require('node:crypto');
const m = require('./admin-tools.js');
const { buildAdminSystemPrompt, guardOutput } = require('./guard.js');

const PORT = Number(process.env.ADMIN_PORT || process.env.PORT) || 8788;
const WEB_USER = process.env.ADMIN_WEB_USER;
const WEB_PASS = process.env.ADMIN_WEB_PASS;
const TEAI_API_KEY = process.env.TEAI_API_KEY;
const TEAI_BASE_URL = process.env.TEAI_BASE_URL || 'https://api.teai.io/v1';
const TEAI_MODEL = process.env.TEAI_MODEL || 'teai/auto';
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 60000;

if (!WEB_USER || !WEB_PASS) {
  console.error('ADMIN_WEB_USER / ADMIN_WEB_PASS が未設定です。');
  process.exit(1);
}
if (!TEAI_API_KEY) {
  console.error('TEAI_API_KEY が未設定です。');
  process.exit(1);
}
if (!process.env.ADMIN_KEY) {
  console.error('ADMIN_KEY が未設定です（管理API認証に必要）。');
  process.exit(1);
}

const SYSTEM = buildAdminSystemPrompt();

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

async function callLLM(messages) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  try {
    const r = await fetch(`${TEAI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEAI_API_KEY}` },
      body: JSON.stringify({
        model: TEAI_MODEL,
        messages,
        tools: openaiTools,
        tool_choice: 'auto',
        temperature: 0.1,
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
    return r.json();
  } finally {
    clearTimeout(t);
  }
}

async function turn(messages, userText) {
  messages.push({ role: 'user', content: userText });
  let executed = false;
  for (let step = 0; step < 8; step++) {
    const res = await callLLM(messages);
    const msg = res.choices?.[0]?.message || {};
    messages.push(msg);
    const toolCalls = msg.tool_calls || [];
    if (!toolCalls.length) {
      return guardOutput(msg.content || '', userText, executed);
    }
    for (const tc of toolCalls) {
      const name = tc.function?.name;
      let args = tc.function?.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
      const out = await runTool(name, args);
      if (args && args.confirm === true && out && (out.ok === true || out.closed != null)) executed = true;
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) });
    }
  }
  return '（処理が長くなりました。条件を分けてお試しください。）';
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
  return ok(u, WEB_USER) && ok(p, WEB_PASS);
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
<title>enabler.fun 管理アシスタント</title>
<style>
:root{--bg:#0b0d10;--card:#15181d;--line:#262b33;--fg:#e8eaed;--muted:#9aa0a6;--accent:#e0a030;--user:#2a2418}
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;background:var(--bg);color:var(--fg);height:100vh;display:flex;flex-direction:column}
header{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:10px}
header h1{font-size:15px;margin:0;font-weight:600}header .sub{font-size:12px;color:var(--muted)}
header .badge{font-size:11px;background:#3a2f10;color:var(--accent);border:1px solid #5a4a18;border-radius:20px;padding:2px 10px}
#log{flex:1;overflow-y:auto;padding:18px;display:flex;flex-direction:column;gap:12px}
.msg{max-width:820px;line-height:1.7;white-space:pre-wrap;word-break:break-word;padding:12px 15px;border-radius:12px;font-size:14px}
.user{align-self:flex-end;background:var(--user);border:1px solid #4a3f28}
.bot{align-self:flex-start;background:var(--card);border:1px solid var(--line)}
.sys{align-self:center;color:var(--muted);font-size:12px;background:transparent;text-align:center}
form{display:flex;gap:10px;padding:14px 18px;border-top:1px solid var(--line)}
textarea{flex:1;resize:none;height:48px;background:var(--card);border:1px solid var(--line);color:var(--fg);border-radius:10px;padding:12px;font-size:14px;font-family:inherit}
button{background:var(--accent);color:#1a1408;border:0;border-radius:10px;padding:0 20px;font-size:14px;font-weight:700;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
#sugg{padding:0 18px 8px;display:flex;flex-wrap:wrap}
.chip{display:inline-block;font-size:11px;color:var(--muted);border:1px solid var(--line);border-radius:20px;padding:3px 10px;margin:2px 4px 0 0;cursor:pointer}
.chip:hover{border-color:var(--accent);color:var(--fg)}
</style></head><body>
<header><h1>enabler.fun 管理アシスタント</h1><span class="badge">ADMIN</span><span class="sub">予約・売上・清掃・KPI</span></header>
<div id="log"><div class="msg sys">管理者専用です。予約状況・売上・清掃・KPIを聞けます。例:「今月の売上は？」「未完了の清掃を片付けて」</div></div>
<div id="sugg">
<span class="chip">今月の予約と売上をまとめて</span>
<span class="chip">チャネル別の売上は？</span>
<span class="chip">未完了の清掃タスクは？</span>
<span class="chip">直近30日のKPIは？</span>
</div>
<form id="f"><textarea id="q" placeholder="メッセージを入力（Enterで送信 / Shift+Enterで改行）"></textarea><button id="b">送信</button></form>
<script>
const log=document.getElementById('log'),q=document.getElementById('q'),b=document.getElementById('b'),f=document.getElementById('f');
let history=[];
function add(cls,text){const d=document.createElement('div');d.className='msg '+cls;d.textContent=text;log.appendChild(d);log.scrollTop=log.scrollHeight;return d;}
document.querySelectorAll('.chip').forEach(c=>c.onclick=()=>{q.value=c.textContent;q.focus();});
async function send(){
  const text=q.value.trim();if(!text||b.disabled)return;
  q.value='';add('user',text);b.disabled=true;
  const wait=add('bot','…集計しています');wait.style.opacity=.6;
  try{
    const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:text,history})});
    const data=await r.json();
    wait.remove();
    if(data.error){add('bot','エラー: '+data.error);}
    else{add('bot',data.reply);history=data.history||history;}
  }catch(e){wait.remove();add('bot','通信エラー: '+e.message);}
  finally{b.disabled=false;q.focus();}
}
f.onsubmit=(e)=>{e.preventDefault();send();};
q.addEventListener('keydown',(e)=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();send();}});
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') return send(res, 200, { ok: true });

  if (!checkAuth(req)) {
    return send(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Basic realm="enabler-admin"' });
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
    return res.end(INDEX_HTML);
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    try {
      const body = await readBody(req);
      const userText = (body.message || '').toString().slice(0, 2000);
      if (!userText.trim()) return send(res, 400, { error: 'message is required' });
      const prior = Array.isArray(body.history)
        ? body.history.filter((x) => x && x.role && x.role !== 'system' && x.role !== 'tool' && typeof x.content === 'string').slice(-20)
        : [];
      const messages = [{ role: 'system', content: SYSTEM }, ...prior];
      const reply = await turn(messages, userText);
      const clean = messages
        .filter((x) => (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string' && x.content)
        .map((x) => ({ role: x.role, content: x.content }));
      return send(res, 200, { reply, history: clean });
    } catch (e) {
      if (e.status) {
        console.error(`LLM error ${e.status}: ${e.detail || ''}`);
        return send(res, 502, { error: 'LLMの呼び出しに失敗しました。時間をおいて再度お試しください。' });
      }
      return send(res, 500, { error: e.message });
    }
  }

  return send(res, 404, { error: 'not found' });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`enabler-admin web: http://127.0.0.1:${PORT}  (model=${TEAI_MODEL})`);
  });
}

module.exports = { turn, runTool, server, checkAuth, SYSTEM };
