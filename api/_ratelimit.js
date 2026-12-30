// 轻量级内存限流：按客户端 IP 做滑动窗口计数。
// 说明：Vercel Serverless 实例无状态且会冷启动，内存计数仅对同一“热实例”生效，
// 属于尽力而为的兜底，主要用于挡住单 IP 的疯狂刷接口行为，而非精确的全局限流。
const buckets = new Map();

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

// 返回 { ok: true } 或 { ok: false, retryAfter: 秒 }
export function rateLimit(req, { limit = 30, windowMs = 60000 } = {}) {
  const key = clientIp(req);
  const now = Date.now();
  let arr = buckets.get(key);
  if (!arr) { arr = []; buckets.set(key, arr); }

  // 清理窗口外的旧记录
  while (arr.length && now - arr[0] > windowMs) arr.shift();

  if (arr.length >= limit) {
    const retryAfter = Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000));
    return { ok: false, retryAfter };
  }

  arr.push(now);

  // 防止 Map 无限增长：定期清理过期 key
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) {
      if (!v.length || now - v[v.length - 1] > windowMs) buckets.delete(k);
    }
  }

  return { ok: true };
}
