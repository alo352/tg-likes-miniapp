import { getDb } from "./_firebase.js";

function parseLikesCount(packageText = "") {
  const m = String(packageText).match(/(\d+)/);
  return m ? Number(m[1]) : 100;
}

function getPriceTjs(likesCount, priceRaw = "") {
  const numMatch = String(priceRaw).match(/(\d+(?:\.\d+)?)/);
  if (numMatch) return Number(numMatch[1]);
  if (likesCount >= 500) return 14;
  if (likesCount >= 200) return 6;
  return 3;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const tgId = String(body.tgId || "").trim();
    const uid = String(body.uid || "").trim();
    const server_name = String(body.server_name || "bd").trim();
    const paymentInfo = String(body.paymentInfo || "").trim();
    const packageText = String(body.packageText || "100 Лайк (100 лайк)").trim();
    const likesCount = parseLikesCount(packageText);
    const priceTjs = getPriceTjs(likesCount, body.price);

    if (!tgId) {
      return res.status(400).json({ ok: false, error: "Telegram ID ёфт нашуд" });
    }
    if (!uid) {
      return res.status(400).json({ ok: false, error: "UID-ро ворид кунед" });
    }

    const db = getDb();
    const userRef = db.ref(`users/${tgId}`);
    const userSnap = await userRef.get();

    if (!userSnap.exists()) {
      await userRef.set({
        tgId,
        username: body.username || "",
        balanceTjs: 0,
        limits: 0,
        createdAt: Date.now(),
      });
      return res.status(403).json({
        ok: false,
        code: "NO_BALANCE",
        error: `Барои фармоиши ${likesCount} лайк аввал балансро пур кунед (даркор: ${priceTjs} TJS, доред: 0 TJS).`,
      });
    }

    const user = userSnap.val() || {};
    const currentBalance = Number(user.balanceTjs || 0);
    if (currentBalance < priceTjs) {
      return res.status(403).json({
        ok: false,
        code: "NO_BALANCE",
        error: `Баланс нокифоя аст: даркор ${priceTjs} TJS, доред ${currentBalance} TJS. Аввал баланс пур кунед.`,
      });
    }

    const orderId = Math.random().toString(16).slice(2, 10);
    const order = {
      id: orderId,
      tgId,
      uid,
      server_name,
      paymentInfo,
      packageText,
      likesCount,
      priceTjs,
      price: body.price || `${priceTjs} сомонӣ`,
      status: "pending",
      createdAt: Date.now(),
    };

    await db.ref(`orders/${orderId}`).set(order);

    const botToken = (process.env.BOT_TOKEN || "").trim();
    const adminChatId = (process.env.ADMIN_CHAT_ID || "").trim();
    if (botToken && adminChatId) {
      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          parse_mode: "HTML",
          text:
            `🧾 <b>Фармоиши нави лайк</b>\n` +
            `🆔 ID: <code>${orderId}</code>\n` +
            `👤 TG ID: <code>${tgId}</code>\n` +
            `📦 Баста: <b>${packageText}</b> (нарх: ${priceTjs} TJS)\n` +
            `🎮 UID: <code>${uid}</code>\n` +
            `🌐 Сервер: <b>${server_name}</b>\n` +
            `🧾 Чек: <b>${paymentInfo || "—"}</b>\n` +
            `⏳ Ҳолат: <b>pending</b>`,
          reply_markup: {
            inline_keyboard: [[
              { text: "✅ Тасдиқ", callback_data: `approve:${orderId}` },
              { text: "❌ Рад кардан", callback_data: `reject:${orderId}` },
            ]],
          },
        }),
      }).catch(() => null);
    }

    return res.status(200).json({ ok: true, orderId, order });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
