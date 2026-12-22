import { getDb } from "./_firebase.js";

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

  const requests = Array.from({ length: batches }, async () => {
    const url = new URL(baseUrl);
    url.searchParams.set("uid", String(order.uid));
    url.searchParams.set("server_name", String(order.server_name || "bd"));
    if (apiKey) url.searchParams.set("key", apiKey);

    try {
      const resp = await fetch(url.toString(), {
        headers: apiKey ? { "x-api-key": apiKey } : {},
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok && !data.message && !data.error) {
        data.message = `HTTP ${resp.status}`;
      }
      return data;
    } catch (e) {
      return { message: e.message || "API error" };
    }
  });

  const results = await Promise.all(requests);

  let nickname = "";
  let likesBefore = null;
  let likesAfter = null;
  let totalGiven = 0;
  let lastMessage = "";

  for (const data of results) {
    const nick = data.PlayerNickname || data.nickname || data.name || "";
    if (nick && !nickname) nickname = nick;

    const beforeVal = Number(data.LikesbeforeCommand ?? data.likesBefore ?? data.likes_before);
    const afterVal = Number(data.LikesafterCommand ?? data.likesAfter ?? data.likes_after);
    const givenVal = Number(data.LikesGivenByAPI ?? data.likesGiven ?? data.likes_given ?? 0);

    if (Number.isFinite(beforeVal)) {
      likesBefore = likesBefore === null ? beforeVal : Math.min(likesBefore, beforeVal);
    }
    if (Number.isFinite(afterVal)) {
      likesAfter = likesAfter === null ? afterVal : Math.max(likesAfter, afterVal);
    }
    if (Number.isFinite(givenVal) && givenVal > 0) {
      totalGiven += givenVal;
    }
    if (data.message || data.error) {
      lastMessage = String(data.message || data.error);
    }
  }

  const hasIncrease =
    totalGiven > 0 ||
    (likesBefore !== null && likesAfter !== null && likesAfter > likesBefore);

  return {
    ok: hasIncrease,
    nickname,
    likesBefore,
    likesGiven: totalGiven,
    likesAfter,
    message: lastMessage || (hasIncrease ? "" : "Лайк илова нашуд (лимит ё кулдаун)"),
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).json({ ok: true });

  try {
    const update = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const cq = update.callback_query;
    if (!cq?.data) return res.status(200).json({ ok: true });

    const [action, targetId] = String(cq.data).split(":");
    if (!targetId) return res.status(200).json({ ok: true });

    const db = getDb();
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;

    // Пополнение: рад кардан
    if (action === "topup_no") {
      const topupRef = db.ref(`topups/${targetId}`);
      const snap = await topupRef.get();
      if (!snap.exists()) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Дархост ёфт нашуд",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }
      await topupRef.update({ status: "rejected", updatedAt: Date.now() });
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Рад шуд" });
      if (chatId && messageId) {
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `❌ <b>Пополнение рад шуд</b>\n🆔 ID: <code>${targetId}</code>`,
        });
      }
      return res.status(200).json({ ok: true });
    }

    // Пополнение: тасдиқ + зам кардани баланс ва лимит
    if (action === "topup_ok") {
      const topupRef = db.ref(`topups/${targetId}`);
      const snap = await topupRef.get();
      if (!snap.exists()) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Дархост ёфт нашуд",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }

      const topup = snap.val();
      if (topup.status === "approved") {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Аллакай тасдиқ шудааст" });
        return res.status(200).json({ ok: true });
      }

      const amount = Number(topup.amount || 0);
      const limitsToAdd = Number(topup.limitsToAdd ?? Math.floor(amount));
      const userRef = db.ref(`users/${topup.tgId}`);

      await userRef.transaction((curr) => {
        const base = curr || { tgId: String(topup.tgId), balanceTjs: 0, limits: 0, createdAt: Date.now() };
        return {
          ...base,
          balanceTjs: Number(base.balanceTjs || 0) + amount,
          limits: Number(base.limits || 0) + limitsToAdd,
          updatedAt: Date.now(),
        };
      });

      await topupRef.update({ status: "approved", updatedAt: Date.now() });
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: `+${limitsToAdd} лимит зам шуд` });

      if (chatId && messageId) {
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `✅ <b>Баланс тасдиқ шуд</b>\n👤 TG ID: <code>${topup.tgId}</code>\n💰 +${amount} TJS\n🎟 +${limitsToAdd} лимит`,
        });
      }
      return res.status(200).json({ ok: true });
    }

    // Фармоишҳои лайк
    const orderRef = db.ref(`orders/${targetId}`);
    const snap = await orderRef.get();
    const order = snap.exists() ? snap.val() : null;

    if (!order) {
      await callTelegram("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Фармоиш ёфт нашуд",
        show_alert: true,
      });
      return res.status(200).json({ ok: true });
    }

    if (action === "reject") {
      const updatedAt = Date.now();
      await orderRef.update({ status: "rejected", updatedAt });

      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Рад шуд" });
      if (chatId && messageId) {
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `❌ <b>Рад карда шуд</b>\n🆔 ID: <code>${order.id || targetId}</code>\n🎮 UID: <code>${order.uid}</code>`,
        });
      }
      return res.status(200).json({ ok: true });
    }

    if (action === "approve") {
      if (order.status === "approved") {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Аллакай иҷро шудааст" });
        return res.status(200).json({ ok: true });
      }

      const neededLimits = Number(
        order.neededLimits || Math.max(1, Math.ceil(Number(order.likesCount || 100) / 100))
      );

      let deducted = true;
      if (order.tgId) {
        const userRef = db.ref(`users/${order.tgId}`);
        const tx = await userRef.transaction((curr) => {
          if (!curr) return curr;
          const curLimits = Number(curr.limits || 0);
          if (curLimits < neededLimits) return;
          return {
            ...curr,
            limits: curLimits - neededLimits,
            updatedAt: Date.now(),
          };
        });
        deducted = Boolean(tx.committed);
      }

      if (!deducted) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Лимит нокифоя аст",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }

      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Дар ҳоли фиристодан..." });
      const result = await sendLikesBatch(order);
      const status = result.ok ? "approved" : "failed";
      const updatedAt = Date.now();

      // Агар API лайк нафиристад, лимитро ба корбар баргардон
      if (!result.ok && order.tgId) {
        const userRef = db.ref(`users/${order.tgId}`);
        await userRef.transaction((curr) => {
          if (!curr) return curr;
          return {
            ...curr,
            limits: Number(curr.limits || 0) + neededLimits,
            updatedAt: Date.now(),
          };
        });
      }

      await orderRef.update({ status, result, updatedAt });

      if (chatId && messageId) {
        const line = result.ok
          ? `✅ <b>Иҷро шуд</b>\n👤 ${result.nickname || "—"}\n➕ +${result.likesGiven}\n📊 ${result.likesBefore ?? "—"} → ${result.likesAfter ?? "—"}`
          : `⚠️ <b>Хато</b>: ${result.message || "API ҷавоб надод"} (лимит баргардонида шуд)`;
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `🆔 <code>${order.id || targetId}</code> | UID: <code>${order.uid}</code>\n${line}`,
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("webhook error:", err);
    return res.status(200).json({ ok: false, error: err.message });
  }
}
