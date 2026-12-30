// 高清发音后端：调用微软 Edge 神经语音（免费、无需 API Key）合成西语 mp3
// 前端设置页可切换「语音引擎」，默认仍走浏览器本地语音；选择高清时调用本接口
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { rateLimit } from './_ratelimit.js';

const MAX_LEN = 300;                       // 单次合成长度护栏（字符）
const DEFAULT_VOICE = 'es-ES-ElviraNeural'; // 默认女声（西班牙）
const SYNTH_TIMEOUT_MS = 20000;

// 允许更长的执行时间（单次合成上限 20s）
export const maxDuration = 30;

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // 限流兜底：单 IP 每分钟 60 次（含预取；命中前端缓存时不消耗额度）
  const rl = rateLimit(req, { limit: 60, windowMs: 60000 });
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
  }

  const { text, voice, rate } = req.body || {};

  if (typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: '缺少 text' });
  }
  const clean = text.trim();
  if (clean.length > MAX_LEN) {
    return res.status(413).json({ error: `文本过长（上限 ${MAX_LEN} 字）` });
  }

  // 仅允许西语神经音色，避免被滥用为任意语音合成
  const voiceName = (typeof voice === 'string' && /^es-[A-Za-z-]+Neural$/.test(voice))
    ? voice
    : DEFAULT_VOICE;

  let r = parseFloat(rate);
  if (!isFinite(r)) r = 1.0;
  r = Math.min(2.0, Math.max(0.5, r));

  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(clean, { rate: r });

    const buf = await new Promise((resolve, reject) => {
      const chunks = [];
      const timer = setTimeout(() => reject(new Error('合成超时')), SYNTH_TIMEOUT_MS);
      audioStream.on('data', (c) => chunks.push(c));
      audioStream.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
      audioStream.on('error', (e) => { clearTimeout(timer); reject(e); });
    });

    if (!buf.length) throw new Error('空音频');

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    return res.status(200).send(buf);
  } catch (e) {
    console.error('TTS Error:', e && e.message);
    return res.status(502).json({ error: '语音合成失败' });
  } finally {
    try { tts.close(); } catch (_) { /* ignore */ }
  }
}
