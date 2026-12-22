import crypto from "crypto";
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

function parsePackLikes(packageText = "") {
  const match = String(packageText).match(/(\d+)/);
  const num = match ? parseInt(match[1], 10) : 100;
  return Number.isFinite(num) && num > 0 ? num : 100;
}

async function sendAdminAlert(order) {
  const botToken = (process.env.BOT_TOKEN || "").trim();
  const chatId = (process.env.ALERT_CHAT_ID || process.env.ADMIN_CHAT_ID || "").trim();
  if (!botToken || !chatId) return false;

  const text = [
    "🧾 <b>Фармоиши нави лайк</b>",
    "",
    `🆔 ID: <code>${order.id}</code>`,
    `📦 Баста: <b>${order.packageText}</b> (${order.likesCount} лайк)`,
    `💰 Нарх: <b>${order.price}</b>`,
    `🎮 UID: <code>${order.uid}</code>`,
    `🌍 Сервер: <b>${order.server_name}</b>`,
    `💳 Чек / Маълумот: <code>${order.paymentInfo}</code>`,
    "⏳ Ҳолат: <b>pending</b>",
  ].join("\n");

  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Тасдиқ", callback_data: `approve:${order.id}` },
          { text: "❌ Рад кардан", callback_data: `reject:${order.id}` },
        ],
      ],
    },
  };

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  return res.ok;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const uid = String(body.uid || "").trim();
    const serverName = String(body.server_name || "bd").trim();
    const paymentInfo = String(body.paymentInfo || "").trim();
    const packageText = String(body.packageText || "100 Лайк").trim();
    const price = String(body.price || "").trim();

    if (!/^\d{5,15}$/.test(uid)) {
      return res.status(400).json({ ok: false, error: "UID бояд аз 5 то 15 рақам бошад." });
    }
    if (!paymentInfo) {
      return res.status(400).json({ ok: false, error: "Рақами чек ё @username-ро ворид кунед." });
    }

    const orderId = crypto.randomBytes(4).toString("hex");
    const order = {
      id: orderId,
      uid,
      server_name: serverName,
      packageText,
      price,
      likesCount: parsePackLikes(packageText),
      paymentInfo,
      status: "pending",
      createdAt: Date.now(),
      result: null,
    };

    const redis = getRedis();
    if (!redis) {
      return res.status(500).json({ ok: false, error: "REDIS_URL дар Vercel танзим нашудааст." });
    }

    await redis.set(`order:${orderId}`, JSON.stringify(order), "EX", 7 * 24 * 3600);
    const alertSent = await sendAdminAlert(order);

    return res.status(200).json({
      ok: true,
      orderId,
      alertSent,
      order,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Хатои дохили сервер." });
  }
}
