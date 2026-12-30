// 主备模型列表：首选轻量模型，失败时自动降级到大模型
// 注意：llama-3.1-8b-instant / llama-3.3-70b-versatile 已于 2026-08 下线
const MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'];
const TIMEOUT_MS = 25000;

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

  const { messages, system } = req.body || {};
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

  let lastError = '';

  for (const model of MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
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
