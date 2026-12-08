#!/usr/bin/env node
/**
 * enabler.fun 予約エージェント（ローカルLLM = Ollama）
 *
 * 会話で物件確認・空室・見積・予約・変更・キャンセルを行う。ツールは mcp-server.js の
 * ハンドラを直接使う（同一プロセス）。個人情報はローカルと enabler.fun の間だけを通す。
 *
 * 重要: 不可逆操作（create/modify/cancel）は confirm:true が必須。エージェントは本人の
 * 明示同意なしに confirm:true を付けてはいけない。ツールは confirm 無しではプレビューだけ返す。
 *
 * 使い方:
 *   node agent.js                 # 対話モード
 *   node agent.js "熱海の2/1-2/3を2名で見積もって"   # 単発
 * 環境変数: OLLAMA_HOST(既定 http://127.0.0.1:11434), OLLAMA_MODEL(既定 qwen4:35b-a3b-q4_K_M)
 */
'use strict';
require('./env.js'); // .env を読み込む（実環境変数が優先）

const readline = require('node:readline');
const m = require('./mcp-server.js');
const { buildSystemPrompt, guardOutput } = require('./guard.js');

const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const MODEL = process.env.OLLAMA_MODEL || 'qwen4:35b-a3b-q4_K_M';
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 120000;

const SYSTEM = buildSystemPrompt();


const ollamaTools = m.TOOLS.map(t => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.inputSchema },
}));

async function callOllama(messages) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  try {
    const r = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, tools: ollamaTools, stream: false, options: { temperature: 0.2 } }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`Ollama ${r.status}: ${await r.text()}`);
    return r.json();
  } finally {
    clearTimeout(t);
  }
}

async function runTool(name, args) {
  const tool = m.TOOLS.find(t => t.name === name);
  if (!tool) return { error: `unknown tool: ${name}` };
  try {
    return await tool.handler(args || {});
  } catch (e) {
    return { error: e.message, status: e.status || null };
  }
}

async function turn(messages, userText) {
  messages.push({ role: 'user', content: userText });
  let executed = false; // confirm:true の不可逆ツールが実際に成功したか
  for (let step = 0; step < 8; step++) {
    const res = await callOllama(messages);
    const msg = res.message || {};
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
      messages.push({ role: 'tool', tool_name: name, content: JSON.stringify(out) });
    }
  }
  return '（処理が長くなりました。条件を分けてお試しください。）';
}

async function main() {
  const oneShot = process.argv.slice(2).join(' ').trim();
  const messages = [{ role: 'system', content: SYSTEM }];
  if (oneShot) {
    console.log(await turn(messages, oneShot));
    return;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('enabler.fun 予約アシスタント（ローカルLLM）。終了は Ctrl+D または "exit"。');
  const ask = () => {
    rl.question('あなた> ', async (line) => {
      if (/^(exit|quit|終了)$/i.test(line.trim())) { rl.close(); return; }
      if (!line.trim()) { ask(); return; }
      try { console.log('アシスタント> ' + await turn(messages, line.trim())); }
      catch (e) { console.error('エラー: ' + e.message); }
      ask();
    });
  };
  ask();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { turn, runTool, SYSTEM, ollamaTools, guardOutput };
