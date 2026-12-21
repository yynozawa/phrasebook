// API 共通：パスワード確認と保存先（Upstash Redis の REST API）
// 「_」で始まるファイルは Vercel では API として公開されません。
const crypto = require('crypto');

const REDIS_URL = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

// ローカル確認用（node server.js で Redis 未設定のとき）はメモリに保存
const mem = new Map();
function memRedis([cmd, key, ...args]) {
  switch (cmd.toUpperCase()) {
    case 'GET': return mem.has(key) ? mem.get(key) : null;
    case 'SET': {
      if (args.includes('NX') && mem.has(key)) return null;
      mem.set(key, args[0]); return 'OK';
    }
    case 'INCRBY': { const v = Number(mem.get(key) || 0) + Number(args[0]); mem.set(key, String(v)); return v; }
    case 'EXPIRE': return 1;
    default: throw new Error('unsupported: ' + cmd);
  }
}

async function redis(...cmd) {
  if (!REDIS_URL() || !REDIS_TOKEN()) {
    if (process.env.PHRASEBOOK_LOCAL === '1') return memRedis(cmd);
    throw new Error('保存先（Redis）が未設定です。Vercel の Storage で Redis をつないでください');
  }
  const r = await fetch(REDIS_URL(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error('Redis: ' + (j.error || r.status));
  return j.result;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

/** パスワードが合っていれば true。違えば 401 を返して false */
function checkAuth(req, res) {
  const pw = process.env.APP_PASSWORD;
  if (!pw) { res.status(500).json({ error: 'APP_PASSWORD が未設定です（Vercel の環境変数に追加してください）' }); return false; }
  const given = req.headers['x-app-password'] || '';
  if (!crypto.timingSafeEqual(sha(given), sha(pw))) { res.status(401).json({ error: 'パスワードが違います' }); return false; }
  return true;
}

module.exports = { redis, checkAuth };
