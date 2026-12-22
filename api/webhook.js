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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callTelegram(method, payload) {
  const botToken = (process.env.BOT_TOKEN || "").trim();
  if (!botToken) return null;
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json().catch(() => null);
}

async function sendLikesBatch(order) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const totalRequested = Number(order.likesCount || 100);
  const batches = Math.max(1, Math.ceil(totalRequested / 100));

  let nickname = "";
  let likesBefore = null;
  let likesAfter = null;
  let totalGiven = 0;
  let lastMessage = "";

  for (let i = 0; i < batches; i++) {
    const url = new URL(baseUrl);
    url.searchParams.set("uid", String(order.uid));
    url.searchParams.set("server_name", String(order.server_name || "bd"));
    if (apiKey) {
      url.searchParams.set("key", apiKey);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);

    let data = {};
    try {
      const headers = apiKey ? { "x-api-key": apiKey } : {};
      const resp = await fetch(url.toString(), { method: "GET", headers, signal: controller.signal });
      data = await resp.json().catch(() => ({}));
    } catch (err) {
      lastMessage = err.name === "AbortError" ? "API timeout" : (err.message || "API error");
    } finally {
      clearTimeout(timer);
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

    if (i < batches - 1) {
      await sleep(1200);
    }
  }

  return {
    ok: totalGiven > 0 || likesAfter !== null,
    nickname,
    likesBefore,
    likesGiven: totalGiven,
    likesAfter,
    message: lastMessage,
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(200).json({ ok: true });
  }

  try {
    const update = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const cq = update.callback_query;
    if (!cq || !cq.data) {
      return res.status(200).json({ ok: true });
    }

    const [action, orderId] = String(cq.data).split(":");
    const redis = getRedis();
    if (!redis || !orderId) {
      await callTelegram("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Хатои Redis ё ID",
        show_alert: true,
      });
      return res.status(200).json({ ok: true });
    }

    const raw = await redis.get(`order:${orderId}`);
    if (!raw) {
      await callTelegram("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Фармоиш ёфт нашуд",
        show_alert: true,
      });
      return res.status(200).json({ ok: true });
    }

    const order = JSON.parse(raw);
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;

    if (action === "reject") {
      order.status = "rejected";
      order.updatedAt = Date.now();
      await redis.set(`order:${orderId}`, JSON.stringify(order), "EX", 7 * 24 * 3600);

      await callTelegram("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Фармоиш рад шуд",
      });

      if (chatId && messageId) {
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `❌ <b>Фармоиш рад карда шуд</b>\n🆔 ID: <code>${order.id}</code>\n🎮 UID: <code>${order.uid}</code>`,
        });
      }
      return res.status(200).json({ ok: true });
    }

    if (action === "approve") {
      await callTelegram("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Дар ҳоли фиристодани лайк...",
      });

      const result = await sendLikesBatch(order);
      order.status = result.ok ? "approved" : "failed";
      order.result = result;
      order.updatedAt = Date.now();
      await redis.set(`order:${orderId}`, JSON.stringify(order), "EX", 7 * 24 * 3600);

      if (chatId && messageId) {
        const statusLine = result.ok
          ? `✅ <b>Тасдиқ ва иҷро шуд</b>\n👤 Бозигар: <b>${result.nickname || "—"}</b>\n➕ Илова шуд: <b>+${result.likesGiven}</b>\n📊 Пеш → Баъд: <b>${result.likesBefore ?? "—"} → ${result.likesAfter ?? "—"}</b>`
          : `⚠️ <b>Хато ҳангоми фиристодан</b>\n💬 ${result.message || "API ҷавоб надод"}`;

        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `🆔 ID: <code>${order.id}</code> | UID: <code>${order.uid}</code>\n${statusLine}`,
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(200).json({ ok: false, error: err.message });
  }
}
