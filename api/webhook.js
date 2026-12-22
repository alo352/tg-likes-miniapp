function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function callTelegram(method, payload) {
  const botToken = (process.env.BOT_TOKEN || "").trim();
  if (!botToken) return null;
  const r = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return r.json().catch(() => null);
}

async function sendLikesBatch(order) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const batches = Math.max(1, Math.ceil(Number(order.likesCount || 100) / 100));

  let nickname = "";
  let likesBefore = null;
  let likesAfter = null;
  let totalGiven = 0;
  let lastMessage = "";

  for (let i = 0; i < batches; i++) {
    const url = new URL(baseUrl);
    url.searchParams.set("uid", String(order.uid));
    url.searchParams.set("server_name", String(order.server_name || "bd"));
    if (apiKey) url.searchParams.set("key", apiKey);

    let data = {};
    try {
      const resp = await fetch(url.toString(), { headers: apiKey ? { "x-api-key": apiKey } : {} });
      data = await resp.json().catch(() => ({}));
    } catch (e) {
      lastMessage = e.message || "API error";
    }

    const nick = data.PlayerNickname || data.nickname || data.name || "";
    if (nick && !nickname) nickname = nick;

    const beforeVal = Number(data.LikesbeforeCommand ?? data.likesBefore ?? data.likes_before);
    const afterVal = Number(data.LikesafterCommand ?? data.likesAfter ?? data.likes_after);
    const givenVal = Number(data.LikesGivenByAPI ?? data.likesGiven ?? data.likes_given ?? 0);

    if (i === 0 && Number.isFinite(beforeVal)) likesBefore = beforeVal;
    if (Number.isFinite(afterVal)) likesAfter = afterVal;
    if (Number.isFinite(givenVal) && givenVal > 0) totalGiven += givenVal;
    if (data.message) lastMessage = String(data.message);

    if (i < batches - 1) await sleep(1200);
  }

  return { ok: totalGiven > 0 || likesAfter !== null, nickname, likesBefore, likesGiven: totalGiven, likesAfter, message: lastMessage };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).json({ ok: true });

  try {
    const dbUrl = (process.env.FIREBASE_DB_URL || "").trim().replace(/\/+$/, "");
    const update = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const cq = update.callback_query;
    if (!cq?.data || !dbUrl) return res.status(200).json({ ok: true });

    const [action, orderId] = String(cq.data).split(":");
    const r = await fetch(`${dbUrl}/orders/${encodeURIComponent(orderId)}.json`);
    const order = await r.json().catch(() => null);
    if (!order) {
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Фармоиш ёфт нашуд", show_alert: true });
      return res.status(200).json({ ok: true });
    }

    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;

    if (action === "reject") {
      order.status = "rejected";
      order.updatedAt = Date.now();
      await fetch(`${dbUrl}/orders/${encodeURIComponent(orderId)}.json`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(order),
      });
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Рад шуд" });
      if (chatId && messageId) {
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `❌ <b>Рад карда шуд</b>\n🆔 ID: <code>${order.id}</code>\n🎮 UID: <code>${order.uid}</code>`,
        });
      }
      return res.status(200).json({ ok: true });
    }

    if (action === "approve") {
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Дар ҳоли фиристодан..." });
      const result = await sendLikesBatch(order);
      order.status = result.ok ? "approved" : "failed";
      order.result = result;
      order.updatedAt = Date.now();
      await fetch(`${dbUrl}/orders/${encodeURIComponent(orderId)}.json`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(order),
      });
      if (chatId && messageId) {
        const line = result.ok
          ? `✅ <b>Иҷро шуд</b>\n👤 ${result.nickname || "—"}\n➕ +${result.likesGiven}\n📊 ${result.likesBefore ?? "—"} → ${result.likesAfter ?? "—"}`
          : `⚠️ <b>Хато</b>: ${result.message || "API ҷавоб надод"}`;
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `🆔 <code>${order.id}</code> | UID: <code>${order.uid}</code>\n${line}`,
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(200).json({ ok: false, error: err.message });
  }
}
