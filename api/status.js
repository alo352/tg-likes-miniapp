import Redis from "ioredis";

let redisClient = null;

function getRedis() {
  const url = (process.env.REDIS_URL || "").trim();
  if (!url) return null;
  if (!redisClient) {
    redisClient = new Redis(url, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: false,
      tls: url.startsWith("rediss://") ? {} : undefined,
    });
  }
  return redisClient;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const orderId = String(req.query?.orderId || req.query?.id || "").trim();
    if (!orderId) {
      return res.status(400).json({ ok: false, error: "orderId ҳатмист." });
    }

    const redis = getRedis();
    if (!redis) {
      return res.status(500).json({ ok: false, error: "REDIS_URL дар Vercel танзим нашудааст." });
    }

    const raw = await redis.get(`order:${orderId}`);
    if (!raw) {
      return res.status(404).json({ ok: false, error: "Фармоиш ёфт нашуд." });
    }

    const order = JSON.parse(raw);
    return res.status(200).json({
      ok: true,
      orderId: order.id || orderId,
      order,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Хатои дохили сервер." });
  }
}
