import crypto from "crypto";

function getDbUrl() {
  return (process.env.FIREBASE_DB_URL || "").trim().replace(/\/+$/, "");
}

function parsePackLikes(packageText = "") {
  const m = String(packageText).match(/(\d+)/);
  const n = m ? parseInt(m[1], 10) : 100;
  return Number.isFinite(n) && n > 0 ? n : 100;
}

async function sendAdminAlert(order) {
  const botToken = (process.env.BOT_TOKEN || "").trim();
  const chatId = (process.env.ALERT_CHAT_ID || process.env.ADMIN_CHAT_ID || "").trim();
  if (!botToken || !chatId) return false;

  const text = [
    "🧾 <b>Фармоиши нави лайк</b>",
    `🆔 ID: <code>${order.id}</code>`,
    `📦 Баста: <b>${order.packageText}</b> (${order.likesCount} лайк)`,
    `💰 Нарх: <b>${order.price}</b>`,
    `🎮 UID: <code>${order.uid}</code>`,
    `🌍 Сервер: <b>${order.server_name}</b>`,
    `💳 Чек: <code>${order.paymentInfo}</code>`,
    "⏳ Ҳолат: <b>pending</b>",
  ].join("\n");

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Тасдиқ", callback_data: `approve:${order.id}` },
          { text: "❌ Рад кардан", callback_data: `reject:${order.id}` },
        ]],
      },
    }),
  });
  return res.ok;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    const dbUrl = getDbUrl();
    if (!dbUrl) return res.status(500).json({ ok: false, error: "FIREBASE_DB_URL танзим нашудааст." });

    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const uid = String(body.uid || "").trim();
    const server_name = String(body.server_name || "bd").trim();
    const paymentInfo = String(body.paymentInfo || "").trim();
    const packageText = String(body.packageText || "100 Лайк").trim();
    const price = String(body.price || "").trim();

    if (!/^\d{5,15}$/.test(uid)) return res.status(400).json({ ok: false, error: "UID нодуруст аст." });
    if (!paymentInfo) return res.status(400).json({ ok: false, error: "Чек ё @username-ро ворид кунед." });

    const orderId = crypto.randomBytes(4).toString("hex");
    const order = {
      id: orderId,
      uid,
      server_name,
      packageText,
      price,
      likesCount: parsePackLikes(packageText),
      paymentInfo,
      status: "pending",
      createdAt: Date.now(),
      result: null,
    };

    const putRes = await fetch(`${dbUrl}/orders/${orderId}.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(order),
    });
    if (!putRes.ok) return res.status(500).json({ ok: false, error: "Хатои сабт дар Firebase." });

    const alertSent = await sendAdminAlert(order);
    return res.status(200).json({ ok: true, orderId, alertSent, order });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
