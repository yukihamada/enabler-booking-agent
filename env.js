'use strict';
/**
 * ゼロ依存の .env ローダー。
 * 既に process.env にある値は上書きしない（優先順位: 実環境変数 > .env）。
 * 起動時に require('./env.js') するだけで .env を読み込む。
 */
const fs = require('node:fs');
const path = require('node:path');

function loadEnv(file = path.join(process.cwd(), '.env')) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (!key || key in process.env) continue;
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadEnv();
module.exports = { loadEnv };
