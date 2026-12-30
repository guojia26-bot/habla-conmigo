// 主备模型列表：首选轻量模型，失败时自动降级到大模型
// 注意：llama-3.1-8b-instant / llama-3.3-70b-versatile 已于 2026-08 下线
import { rateLimit } from './_ratelimit.js';

const MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'];
const TIMEOUT_MS = 25000;
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

// 允许更长的执行时间（流式回复可能持续到 25s 超时保护）
export const maxDuration = 30;

export default async function handler(req, res) {
  // CORS 设置
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // 限流兜底：单 IP 每分钟 20 次
  const rl = rateLimit(req, { limit: 20, windowMs: 60000 });
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    return res.status(429).json({ content: [{ text: '请求过于频繁，请稍后再试' }] });
  }

  const { messages, system, stream } = req.body || {};
  const maxTokens = Math.min(Math.max(parseInt(req.body?.max_tokens, 10) || 800, 100), 8000);

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({
      content: [{ text: '请求格式错误，请重试' }]
    });
  }

  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    return res.status(200).json({
      content: [{ text: '服务器配置错误：缺少API密钥，请联系管理员' }]
    });
  }

  const fullMessages = system
    ? [{ role: 'system', content: system }, ...messages]
    : messages;

  // 流式模式：透传 Groq 的 SSE
  if (stream === true) {
    return handleStream(res, apiKey, fullMessages, maxTokens);
  }

  let lastError = '';

  for (const model of MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const response = await fetch(GROQ_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: fullMessages,
          max_tokens: maxTokens,
          temperature: 0.7
        }),
        signal: controller.signal
      });

      clearTimeout(timer);
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        lastError = data.error?.message || `HTTP ${response.status}`;
        console.error(`Groq API Error [${model}]:`, lastError);
        // 模型不可用或请求非法时尝试下一个模型，其它错误直接终止
        if (response.status === 404 || response.status === 400) continue;
        break;
      }

      const text = data.choices?.[0]?.message?.content;
      if (text) {
        return res.status(200).json({ content: [{ text }] });
      }
      lastError = '空响应';
    } catch (error) {
      clearTimeout(timer);
      lastError = error.name === 'AbortError' ? '请求超时' : (error.message || '网络错误');
      console.error(`Groq Fetch Error [${model}]:`, lastError);
    }
  }

  return res.status(200).json({
    content: [{ text: `AI服务暂时不可用：${lastError || '请稍后重试'}` }]
  });
}

// 流式转发：把 Groq 的 SSE 原样透传给前端
async function handleStream(res, apiKey, fullMessages, maxTokens) {
  let lastError = '';

  for (const model of MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    let response;
    try {
      response = await fetch(GROQ_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: fullMessages,
          max_tokens: maxTokens,
          temperature: 0.7,
          stream: true
        }),
        signal: controller.signal
      });
    } catch (error) {
      clearTimeout(timer);
      lastError = error.name === 'AbortError' ? '请求超时' : (error.message || '网络错误');
      console.error(`Groq Stream Fetch Error [${model}]:`, lastError);
      continue;
    }

    if (!response.ok || !response.body) {
      clearTimeout(timer);
      const data = await response.json().catch(() => ({}));
      lastError = data.error?.message || `HTTP ${response.status}`;
      console.error(`Groq Stream API Error [${model}]:`, lastError);
      if (response.status === 404 || response.status === 400) continue;
      break;
    }

    // 开始流式转发：一旦写出响应头便无法再切换模型
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    try {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch (err) {
      console.error('Stream pipe error:', err.message);
    } finally {
      clearTimeout(timer);
    }
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  // 所有模型均在建立流之前失败：返回普通 JSON，前端会自动降级为一次性解析
  return res.status(200).json({
    content: [{ text: `AI服务暂时不可用：${lastError || '请稍后重试'}` }]
  });
}
