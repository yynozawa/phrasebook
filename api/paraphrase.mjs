// Vercel サーバーレス関数: 英語フレーズの言い替え表現を Claude で生成する
// 必要な環境変数: ANTHROPIC_API_KEY（Vercel の Settings → Environment Variables に設定）
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic();
const MAX_LEN = 300;

const SCHEMA = {
  type: 'object',
  properties: {
    paraphrases: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          en: { type: 'string', description: '言い替えた英語' },
          ja: { type: 'string', description: '自然な日本語訳' },
          nuance: { type: 'string', description: '元の表現との違い・使う場面（日本語で短く）' },
        },
        required: ['en', 'ja', 'nuance'],
        additionalProperties: false,
      },
    },
  },
  required: ['paraphrases'],
  additionalProperties: false,
};

const SYSTEM = `You help Japanese learners of English memorize phrases.
Given an English phrase or sentence, give 4-6 natural alternative ways a native speaker would say the same thing.
Cover a range: casual, neutral, polite/business, and idiomatic variants where they exist. Keep each one natural and commonly used; do not invent rare or awkward wording.
For each, write a natural Japanese translation in "ja" and, in "nuance", one short Japanese sentence on how it differs from the original (tone, formality, situation).
Do not repeat the original or any phrase listed as already known.`;

async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  if (!process.env.ANTHROPIC_API_KEY) return send(res, 500, { error: 'APIキーが未設定です（Vercelの環境変数 ANTHROPIC_API_KEY を設定してください）' });

  let body;
  try { body = await readBody(req); } catch { return send(res, 400, { error: '不正なリクエストです' }); }

  const text = String(body.text || '').trim();
  const ja = String(body.ja || '').trim().slice(0, MAX_LEN);
  const exclude = Array.isArray(body.exclude) ? body.exclude.map(String).slice(0, 30) : [];
  if (!text) return send(res, 400, { error: '英文がありません' });
  if (text.length > MAX_LEN) return send(res, 400, { error: `英文が長すぎます（${MAX_LEN}文字まで）` });

  const prompt = [
    `Phrase: ${text}`,
    ja && `Japanese meaning given by the learner: ${ja}`,
    exclude.length && `Already known (do not repeat):\n${exclude.map((e) => '- ' + e).join('\n')}`,
  ].filter(Boolean).join('\n\n');

  try {
    const response = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }],
    });

    if (response.stop_reason === 'refusal') return send(res, 422, { error: 'この文の言い替えは生成できませんでした' });
    const textBlock = response.content.find((b) => b.type === 'text');
    if (!textBlock) return send(res, 502, { error: 'AIの応答が空でした' });
    const data = JSON.parse(textBlock.text);
    return send(res, 200, { paraphrases: data.paraphrases || [] });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) return send(res, 500, { error: 'APIキーが未設定か無効です（Vercelの環境変数 ANTHROPIC_API_KEY を確認）' });
    if (error instanceof Anthropic.RateLimitError) return send(res, 429, { error: '混み合っています。少し待ってから試してください' });
    if (error instanceof Anthropic.APIError) return send(res, 502, { error: `AIの呼び出しに失敗しました（${error.status ?? 'error'}）` });
    if (error instanceof SyntaxError) return send(res, 502, { error: 'AIの応答を読み取れませんでした' });
    console.error(error);
    return send(res, 500, { error: 'サーバーエラー' });
  }
}
