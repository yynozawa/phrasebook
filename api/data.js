// カード・日記・設定の保存と読み込み
//   GET            → { version, data }
//   PUT { baseVersion, data } → { version }（他の端末が先に保存していたら 409 と最新データ）
const { redis, checkAuth } = require('./_lib');

const KEY = 'phrasebook:data';

module.exports = async (req, res) => {
  if (!checkAuth(req, res)) return;
  try {
    const cur = JSON.parse((await redis('GET', KEY)) || 'null') || { version: 0, data: null };
    if (req.method === 'GET') return res.status(200).json(cur);

    if (req.method === 'PUT') {
      const { baseVersion, data } = req.body || {};
      if (!data || !Array.isArray(data.decks)) return res.status(400).json({ error: 'データの形が正しくありません' });
      if (baseVersion !== cur.version) return res.status(409).json(cur);
      // 念のため、その日最初の状態を30日間とっておく
      if (cur.data) await redis('SET', 'phrasebook:backup:' + new Date().toISOString().slice(0, 10), JSON.stringify(cur), 'EX', 30 * 86400, 'NX');
      const next = { version: cur.version + 1, savedAt: Date.now(), data };
      await redis('SET', KEY, JSON.stringify(next));
      return res.status(200).json({ version: next.version });
    }
    res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
