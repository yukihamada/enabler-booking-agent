#!/usr/bin/env node
/**
 * ルールベース・デモエージェント（LLM不要）。
 *
 * Ollama もクラウドLLMも無しで、会話形式の予約フローを試せる最小エージェント。
 * 決まった言い回しを解釈して mcp-server.js のツールを呼ぶ。本番用途ではなく、
 * 「このプロジェクトが何をするか」を10秒で体感するためのデモ。
 *
 * 使い方:
 *   node demo-server.js            # 別ターミナルでデモAPIを起動
 *   BOOKING_BASE_URL=http://127.0.0.1:8799 node demo-agent.js
 *
 * 本格的な自然言語理解には agent.js（Ollama）または web-server.js（クラウドLLM）を使う。
 */
'use strict';
require('./env.js');

const readline = require('node:readline');
const m = require('./mcp-server.js');

function parseDates(text) {
  // YYYY-MM-DD を最大2つ拾う
  const found = text.match(/\d{4}-\d{2}-\d{2}/g) || [];
  return found;
}

async function handle(line) {
  const t = line.trim();
  const dates = parseDates(t);

  if (/物件|一覧|どこ|list/i.test(t) && dates.length === 0) {
    const p = await m.listProperties();
    return '予約できる物件:\n' + p.bookable.map((x) => `・${x.name}（${x.slug}）${x.nightly_yen.toLocaleString()}円/泊・最大${x.max_guests}名`).join('\n');
  }

  if (/空いて|空室|空き|available/i.test(t) && dates.length >= 2) {
    const r = await m.findAvailable({ check_in: dates[0], check_out: dates[1], guests: 2 });
    if (!r.available.length) return `${dates[0]}〜${dates[1]} は空きがありません。`;
    return `${dates[0]}〜${dates[1]} の空き（安い順）:\n` + r.available.map((a) => `・${a.name} 合計${a.total_yen.toLocaleString()}円`).join('\n');
  }

  if (/いくら|料金|見積|価格|price/i.test(t) && dates.length >= 2) {
    const slug = (t.match(/atami|lodge|nesting/) || ['atami'])[0];
    const e = await m.estimatePrice({ slug, check_in: dates[0], check_out: dates[1], guests: 2 });
    return `${e.name} ${dates[0]}〜${dates[1]}（${e.nights}泊）合計 ${e.total_yen.toLocaleString()}円（税込・清掃費込）`;
  }

  if (/予約して|予約したい|book/i.test(t) && dates.length >= 2) {
    const slug = (t.match(/atami|lodge|nesting/) || ['atami'])[0];
    const preview = await m.createBooking({ slug, check_in: dates[0], check_out: dates[1], guests: 2, name: 'デモ太郎', email: 'demo@example.com' });
    const e = await m.estimatePrice({ slug, check_in: dates[0], check_out: dates[1], guests: 2 });
    return `【プレビュー】${preview.preview.name} 合計${e.total_yen.toLocaleString()}円。\n実際に予約するには、本番では agent.js / web-server.js から confirm 付きで実行します（このデモは確認のみ）。`;
  }

  return [
    'これはLLM無しのデモエージェントです。次のように話しかけてください:',
    '・「物件一覧」',
    '・「2027-02-01 から 2027-02-03 空いてる？」',
    '・「atami を 2027-02-01 から 2027-02-03 でいくら？」',
    '・「atami を 2027-02-01 から 2027-02-03 で予約して」',
    '（本格的な会話は agent.js または web-server.js で）',
  ].join('\n');
}

async function main() {
  const oneShot = process.argv.slice(2).join(' ').trim();
  if (oneShot) { console.log(await handle(oneShot)); return; }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('デモ予約エージェント（LLM不要）。終了は Ctrl+D または "exit"。');
  const ask = () => {
    rl.question('あなた> ', async (line) => {
      if (/^(exit|quit|終了)$/i.test(line.trim())) { rl.close(); return; }
      if (!line.trim()) { ask(); return; }
      try { console.log('デモ> ' + await handle(line)); } catch (e) { console.error('エラー: ' + e.message); }
      ask();
    });
  };
  ask();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { handle };
