// ローカル確認用の簡易サーバー:  node server.js  →  http://localhost:5173
// api/ の中身も Vercel と同じように動かします。
//   .env.local があれば読み込みます（APP_PASSWORD, GOOGLE_TTS_KEY, KV_REST_API_URL など）。
//   Redis が未設定ならメモリに保存し、APP_PASSWORD が未設定なら "dev" になります。
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch { /* .env.local なし */ }
process.env.PHRASEBOOK_LOCAL = '1';
process.env.APP_PASSWORD ||= 'dev';

const PORT = process.env.PORT || 5173;
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const API = { '/api/data': require('./api/data'), '/api/tts': require('./api/tts') };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const urlPath = decodeURIComponent(url.pathname);

  if (API[urlPath]) {
    // Vercel の req.query / req.body / res.status().json() に合わせる
    req.query = Object.fromEntries(url.searchParams);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try { req.body = raw ? JSON.parse(raw) : undefined; } catch { req.body = undefined; }
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (obj) => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(obj)); };
    return API[urlPath](req, res);
  }

  const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(ROOT) || file.includes(path.sep + 'api' + path.sep) || path.basename(file).startsWith('.')) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': (TYPES[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`http://localhost:${PORT}  （パスワード: ${process.env.APP_PASSWORD === 'dev' ? 'dev' : '.env.local の APP_PASSWORD'}）`));
