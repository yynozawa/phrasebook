// ネイティブ音声（Google Cloud Text-to-Speech）の中継
//   GET            → { used, cap }（今月の文字数）
//   GET ?voices=1  → { used, cap, voices: [{ name, gender }] }
//   POST { text, voice } → { audioContent(MP3 base64), used, cap }
// キーはサーバーの環境変数 GOOGLE_TTS_KEY にだけ置き、文字数は iPhone・PC 合わせて数えます。
const { redis, checkAuth } = require('./_lib');

const CAP = 900000; // 無料枠 100万文字／月 に余裕を持たせた上限
const API = 'https://texttospeech.googleapis.com/v1';

module.exports = async (req, res) => {
  if (!checkAuth(req, res)) return;
  const key = process.env.GOOGLE_TTS_KEY;
  const usageKey = 'phrasebook:tts:' + new Date().toISOString().slice(0, 7);
  try {
    const used = Number((await redis('GET', usageKey)) || 0);
    if (!key) return res.status(500).json({ error: 'GOOGLE_TTS_KEY が未設定です（Vercel の環境変数に追加してください）', used, cap: CAP });

    if (req.method === 'GET') {
      if (!req.query?.voices) return res.status(200).json({ used, cap: CAP });
      const r = await fetch(`${API}/voices`, { headers: { 'X-Goog-Api-Key': key } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: j.error?.message || 'Google: HTTP ' + r.status, used, cap: CAP });
      const voices = (j.voices || [])
        .filter((v) => /^en-(US|GB|AU)-(Chirp3-HD|Neural2)-/.test(v.name))
        .map((v) => ({ name: v.name, gender: v.ssmlGender }));
      return res.status(200).json({ used, cap: CAP, voices });
    }

    if (req.method === 'POST') {
      const { text, voice } = req.body || {};
      if (typeof text !== 'string' || !text.trim() || text.length > 3000) return res.status(400).json({ error: '文が空か長すぎます' });
      if (typeof voice !== 'string' || !/^en-[A-Z]{2}-[A-Za-z0-9-]+$/.test(voice)) return res.status(400).json({ error: '声の指定が正しくありません' });
      if (used + text.length > CAP) return res.status(429).json({ error: 'cap', used, cap: CAP });

      const r = await fetch(`${API}/text:synthesize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
        body: JSON.stringify({
          input: { text },
          voice: { languageCode: voice.split('-').slice(0, 2).join('-'), name: voice },
          audioConfig: { audioEncoding: 'MP3' },
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: j.error?.message || 'Google: HTTP ' + r.status, used, cap: CAP });
      const now = await redis('INCRBY', usageKey, text.length);
      await redis('EXPIRE', usageKey, 70 * 86400);
      return res.status(200).json({ audioContent: j.audioContent, used: Number(now), cap: CAP });
    }
    res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
