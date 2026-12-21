// ローカル確認用の簡易サーバー:  node server.js  →  http://localhost:5173
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 5173;
const ROOT = __dirname;
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

http.createServer(async (req, res) => {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  // Vercel の api/ フォルダと同じ動きをローカルでも再現
  if (urlPath.startsWith('/api/')) {
    const fn = path.join(ROOT, 'api', path.basename(urlPath) + '.mjs');
    if (!fs.existsSync(fn)) { res.writeHead(404); return res.end(); }
    const mod = await import(require('url').pathToFileURL(fn).href);
    return mod.default(req, res);
  }
  const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': (TYPES[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`http://localhost:${PORT}`));
