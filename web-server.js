#!/usr/bin/env node
/**
 * enabler.fun 予約アシスタント — Webアプリ（クラウドLLM版）
 *
 * ローカルOllamaの代わりに teai（OpenAI互換API）をサーバー側から呼ぶ。
 * ツールは mcp-server.js のハンドラをそのまま再利用する（個人情報はサーバー〜enabler.fun間のみ）。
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
const m = require('./mcp-server.js');
const { buildSystemPrompt, guardOutput } = require('./guard.js');

const PORT = Number(process.env.PORT) || 8787;
const APP_USER = process.env.APP_USER;
const APP_PASS = process.env.APP_PASS;
const TEAI_API_KEY = process.env.TEAI_API_KEY;
const TEAI_BASE_URL = process.env.TEAI_BASE_URL || 'https://api.teai.io/v1';
const TEAI_MODEL = process.env.TEAI_MODEL || 'teai/auto';
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 60000;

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
    return r.json();
  } finally {
    clearTimeout(t);
  }
}

// 会話1ターン。messages は OpenAI 形式の履歴配列（破壊的に更新）。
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
      if (args && args.confirm === true && out && out.ok === true) executed = true;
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
header{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:10px}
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
.chip{display:inline-block;font-size:11px;color:var(--muted);border:1px solid var(--line);border-radius:20px;padding:3px 10px;margin:2px 4px 0 0;cursor:pointer}
.chip:hover{border-color:var(--accent);color:var(--fg)}
#sugg{padding:0 18px 8px;display:flex;flex-wrap:wrap}
</style></head><body>
<header><h1>enabler.fun 予約アシスタント</h1><span class="sub">関係者専用 · ローカルに個人情報を残しません</span></header>
<div id="log"><div class="msg sys">熱海・弟子屈の空室確認、見積、予約ができます。例:「熱海を2/1から2泊、2名でいくら？」</div></div>
<div id="sugg">
<span class="chip">空いてる物件を探して</span>
<span class="chip">熱海のキャンセル料は？</span>
<span class="chip">来週金曜から2泊で熱海いくら？</span>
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
  const wait=add('bot','…考えています');wait.style.opacity=.6;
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
    return send(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Basic realm="enabler-booking"' });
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
      // クライアントから履歴を受け取るが、system は必ずサーバー側で先頭に固定する。
      const prior = Array.isArray(body.history)
        ? body.history.filter((x) => x && x.role && x.role !== 'system' && x.role !== 'tool' && typeof x.content === 'string').slice(-20)
        : [];
      const messages = [{ role: 'system', content: SYSTEM }, ...prior];
      const reply = await turn(messages, userText);
      // 返す履歴は user/assistant のテキストのみ（tool 呼び出し等は次ターンで再構築）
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
    console.log(`enabler-booking web: http://127.0.0.1:${PORT}  (model=${TEAI_MODEL})`);
  });
}

module.exports = { turn, runTool, server, checkAuth, SYSTEM };
