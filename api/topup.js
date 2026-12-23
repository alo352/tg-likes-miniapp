import { getDb } from "./_firebase.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const tgId = String(body.tgId || "").trim();
    const rawAmount = Number(body.amount || 0);
    const amount = Math.round(rawAmount * 100) / 100;
    const method = String(body.method || "alif").trim().toLowerCase(); // "alif" | "dc"
    const receipt = String(body.receipt || "").trim();
    const fullName = String(body.fullName || body.username || "").trim();

    if (!tgId) {
      return res.status(400).json({ ok: false, error: "Telegram ID ёфт нашуд" });
    }
    if (!Number.isFinite(amount) || amount < 2) {
      return res.status(400).json({ ok: false, error: "Ҳадди ақал 2 сомонӣ" });
    }

    const db = getDb();
    const userRef = db.ref(`users/${tgId}`);
    const snap = await userRef.get();
    const prevUser = snap.exists() ? (snap.val() || {}) : {};

    if (!snap.exists()) {
      await userRef.set({
        tgId,
        username: body.username || "",
        fullName,
        balanceTjs: 0,
        limits: 0,
        createdAt: Date.now(),
      });
    }

    const topupId = Math.random().toString(16).slice(2, 10);
    const limitsToAdd = Math.floor(amount);
    const now = Date.now();
    const expiresAt = now + 15 * 60 * 1000;

    const methodLabel = method === "dc" ? "Душанбе Сити (DC)" : "Алиф (Alif)";

    await db.ref(`topups/${topupId}`).set({
      id: topupId,
      receiptNumber: `PP-${topupId}`,
      tgId,
      username: body.username || "",
      fullName,
      method,
      methodLabel,
      amount,
      limitsToAdd,
      receipt,
      status: "awaiting_receipt",
      createdAt: now,
      expiresAt,
    });

    await userRef.update({
      lastTopupId: topupId,
      username: body.username || prevUser.username || "",
      fullName: fullName || prevUser.fullName || "",
    });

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
            `⏳ <b>Корбар «Пардохт кардам» пахш кард</b>\n` +
            `🆔 ID: <code>${topupId}</code>\n` +
            `👤 Корбар: <b>${fullName || "—"}</b> (<code>${tgId}</code>)\n` +
            `🏦 Усул: <b>${methodLabel}</b>\n` +
            `💰 Маблағ: <b>${amount} TJS</b> (+${limitsToAdd} лимит)\n` +
            `🧾 Чек/эзоҳ: <b>${receipt || "интизори акс дар бот"}</b>`,
          reply_markup: {
            inline_keyboard: [[
              { text: "✅ Тасдиқи баланс", callback_data: `topup_ok:${topupId}` },
              { text: "❌ Рад", callback_data: `topup_no:${topupId}` },
            ]],
          },
        }),
      }).catch(() => null);
    }

    return res.status(200).json({
      ok: true,
      topupId,
      receiptNumber: `PP-${topupId}`,
      limitsToAdd,
      expiresAt,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
