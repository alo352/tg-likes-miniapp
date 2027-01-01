import { getDb } from "./_firebase.js";

const DAILY_LIKE_QUOTA = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

function escapeHtml(v = "") {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function callTelegram(method, payload) {
  const botToken = (process.env.BOT_TOKEN || "").trim();
  if (!botToken) return null;
  const r = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  if (!r) return null;
  return r.json().catch(() => null);
}

function classifyApiError({ status = null, message = "", isNetwork = false }) {
  const msg = String(message || "").toLowerCase();

  if (
    status === 429 ||
    msg.includes("cooldown") ||
    msg.includes("rate limit") ||
    msg.includes("too many") ||
    msg.includes("limit") ||
    msg.includes("wait") ||
    msg.includes("daily")
  ) {
    return {
      code: "cooldown",
      label: status ? `Cooldown / Limit (HTTP ${status})` : "Cooldown / Limit",
      retryMs: 6 * 60 * 60 * 1000,
      tgText: "⏳ Кулдаун ё лимити API (баъдтар такрор мешавад)",
    };
  }

  if (
    isNetwork ||
    msg.includes("timeout") ||
    msg.includes("aborted") ||
    msg.includes("fetch failed") ||
    msg.includes("enotfound") ||
    msg.includes("econnreset")
  ) {
    return {
      code: "network",
      label: message ? `Network: ${message}` : "Network / Timeout",
      retryMs: 30 * 60 * 1000,
      tgText: "🌐 Хатои шабака ё таймаути API",
    };
  }

  return {
    code: "api_error",
    label: message || (status ? `API HTTP ${status}` : "API error"),
    retryMs: 2 * 60 * 60 * 1000,
    tgText: `⚠️ Хатои API (${message || status || "unknown"})`,
  };
}

async function send200Likes(uid, serverName) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const batches = Math.max(1, Number(process.env.MAX_LIKE_BATCHES || 2));

  const results = await Promise.all(
    Array.from({ length: batches }, async () => {
      const url = new URL(baseUrl);
      url.searchParams.set("uid", String(uid));
      url.searchParams.set("server_name", String(serverName || "ru"));
      if (apiKey) url.searchParams.set("key", apiKey);

      try {
        const resp = await fetch(url.toString(), {
          headers: apiKey ? { "x-api-key": apiKey } : {},
          signal: AbortSignal.timeout(15000),
        });
        const data = await resp.json().catch(() => ({}));
        const rawMsg = String(data.message || data.error || "");
        if (!resp.ok && !rawMsg) {
          data.message = `HTTP ${resp.status}`;
        }
        return {
          ...data,
          __status: resp.status,
          __ok: resp.ok,
          __isNetwork: false,
        };
      } catch (e) {
        return {
          message: e?.message || "API error",
          __status: null,
          __ok: false,
          __isNetwork: true,
        };
      }
    })
  );

  let nickname = "";
  let likesBefore = null;
  let likesAfter = null;
  let given = 0;
  let message = "";
  let lastStatus = null;
  let anyNetwork = false;
  let anyFailed = false;

  for (const d of results) {
    const nick = d.PlayerNickname || d.nickname || d.name || "";
    if (nick && !nickname) nickname = nick;

    const b = Number(d.LikesbeforeCommand ?? d.likesBefore ?? d.likes_before);
    const a = Number(d.LikesafterCommand ?? d.likesAfter ?? d.likes_after);
    const g = Number(d.LikesGivenByAPI ?? d.likesGiven ?? d.likes_given ?? 0);

    if (Number.isFinite(b)) likesBefore = likesBefore === null ? b : Math.min(likesBefore, b);
    if (Number.isFinite(a)) likesAfter = likesAfter === null ? a : Math.max(likesAfter, a);
    if (Number.isFinite(g) && g > 0) given += g;

    if (d.__isNetwork) anyNetwork = true;
    if (typeof d.__status === "number") lastStatus = d.__status;
    if (d.message || d.error || d.__ok === false) {
      anyFailed = true;
      message = String(d.message || d.error || `HTTP ${d.__status || "error"}`);
    }
  }

  const ok =
    given > 0 || (likesBefore !== null && likesAfter !== null && likesAfter > likesBefore);

  const errorInfo = ok
    ? null
    : classifyApiError({
        status: lastStatus,
        message: message || (anyFailed ? "API error" : "No likes delivered"),
        isNetwork: anyNetwork,
      });

  return {
    ok,
    nickname,
    likesBefore,
    likesGiven: given,
    likesAfter,
    message: errorInfo ? errorInfo.label : message,
    errorCode: errorInfo ? errorInfo.code : "",
    retryMs: errorInfo ? errorInfo.retryMs : 6 * 60 * 60 * 1000,
    tgErrorText: errorInfo ? errorInfo.tgText : "",
  };
}

async function processOrder(db, id, item, now) {
  const rawLikes = Math.max(
    DAILY_LIKE_QUOTA,
    Number(item.requestedLikes || item.totalLikes || DAILY_LIKE_QUOTA)
  );
  const daysTotal = Math.max(
    1,
    Number(item.daysTotal || Math.ceil(rawLikes / DAILY_LIKE_QUOTA))
  );
  const totalLikes = Number(item.totalLikes || daysTotal * DAILY_LIKE_QUOTA);
  const prevDelivered = Number(item.deliveredLikes || 0);
  const remaining = Math.max(0, totalLikes - prevDelivered);

  if (remaining <= 0) {
    await db.ref(`autoLikes/${id}`).update({
      remainingLikes: 0,
      daysLeft: 0,
      percent: 100,
      retryAt: null,
      status: "completed",
      updatedAt: now,
    });
    return false;
  }

  const quota = Math.min(DAILY_LIKE_QUOTA, remaining);
  const resApi = await send200Likes(item.uid, item.server_name);

  if (!resApi.ok) {
    const preservedNextRunAt =
      Number(item.nextRunAt || 0) ||
      (Number(item.lastRunAt || 0) ? Number(item.lastRunAt) + DAY_MS : now + DAY_MS);

    await db.ref(`autoLikes/${id}`).update({
      nextRunAt: preservedNextRunAt,
      retryAt: now + (resApi.retryMs || 6 * 60 * 60 * 1000),
      lastError: resApi.message || "API error",
      lastErrorCode: resApi.errorCode || "api_error",
      lastAttemptAt: now,
      updatedAt: now,
    });

    if (item.tgId && resApi.errorCode !== "cooldown") {
      await callTelegram("sendMessage", {
        chat_id: item.tgId,
        parse_mode: "HTML",
        text:
          `${resApi.tgErrorText}\n` +
          `🆔 UID: <code>${item.uid}</code>\n` +
          `📦 Фармоиш: <code>${id}</code>`,
      });
    }
    return false;
  }

  const baseTime =
    Number(item.nextRunAt || 0) ||
    (Number(item.lastRunAt || 0) ? Number(item.lastRunAt) : now);
  let nextRunAt = baseTime + DAY_MS;
  if (nextRunAt <= now) {
    nextRunAt = now + DAY_MS;
  }

  const added = quota;
  const newDelivered = Math.min(totalLikes, prevDelivered + added);
  const newRemaining = Math.max(0, totalLikes - newDelivered);
  const daysDone = Math.min(daysTotal, Number(item.daysDone || 0) + 1);
  const daysLeft = Math.ceil(newRemaining / DAILY_LIKE_QUOTA);
  const percent = Math.min(100, Math.round((newDelivered / totalLikes) * 1000) / 10);
  const nextStatus = newRemaining === 0 ? "completed" : "active";

  await db.ref(`autoLikes/${id}`).update({
    nickname: resApi.nickname || item.nickname || "",
    totalLikes,
    deliveredLikes: newDelivered,
    remainingLikes: newRemaining,
    daysTotal,
    daysDone,
    daysLeft,
    percent,
    lastError: "",
    lastErrorCode: "",
    retryAt: null,
    lastRunAt: now,
    nextRunAt,
    status: nextStatus,
    updatedAt: now,
  });

  await db.ref(`orders/${id}`).update({
    autoLike: {
      requestedLikes: rawLikes,
      totalLikes,
      deliveredLikes: newDelivered,
      remainingLikes: newRemaining,
      daysTotal,
      daysDone,
      daysLeft,
      percent,
      status: nextStatus,
    },
    updatedAt: now,
  });

  if (item.tgId) {
    await callTelegram("sendMessage", {
      chat_id: item.tgId,
      parse_mode: "HTML",
      text:
        `⚡ <b>Авто-лайк (рӯзи ${daysDone}/${daysTotal})</b>\n` +
        `🆔 UID: <code>${item.uid}</code>\n` +
        `👤 Номи аккаунт: <b>${escapeHtml(resApi.nickname || item.nickname || "—")}</b>\n` +
        `📊 Пеш аз лайк: <b>${resApi.likesBefore ?? "—"}</b>\n` +
        `✅ Имрӯз рафт: <b>+${resApi.likesGiven || added}</b>\n` +
        `📈 Ҳозира шуд: <b>${resApi.likesAfter ?? "—"}</b>\n` +
        `📦 Ҷамъ: <b>${newDelivered} / ${totalLikes}</b> (${percent}%)\n` +
        `⏳ Рӯзҳои боқимонда: <b>${daysLeft} рӯз</b>` +
        (nextStatus === "completed" ? `\n🎉 <b>Баста пурра ба анҷом расид!</b>` : ""),
    });
  }

  return true;
}

export default async function handler(req, res) {
  const secret = (process.env.CRON_SECRET || "").trim();
  if (!secret) {
    return res.status(500).json({ ok: false, error: "CRON_SECRET is not set" });
  }
  if (req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  try {
    const db = getDb();
    const snap = await db.ref("autoLikes").orderByChild("status").equalTo("active").get();
    if (!snap.exists()) {
      return res.status(200).json({ ok: true, processed: 0, queued: 0 });
    }

    const now = Date.now();
    const maxPerRun = Math.max(1, Number(process.env.CRON_MAX_PER_RUN || 25));
    const concurrency = Math.max(1, Number(process.env.CRON_CONCURRENCY || 6));

    const due = [];
    for (const [id, item] of Object.entries(snap.val() || {})) {
      if (!item) continue;
      const scheduleAt = Number(item.nextRunAt || 0);
      const retryAt = Number(item.retryAt || 0);
      const dueBySchedule = scheduleAt > 0 && scheduleAt <= now;
      const dueByRetry = retryAt > 0 && retryAt <= now;
      if (!dueBySchedule && !dueByRetry) continue;

      const sortTime =
        dueBySchedule && dueByRetry
          ? Math.min(scheduleAt, retryAt)
          : dueByRetry
          ? retryAt
          : scheduleAt;

      due.push({ id, item, sortTime });
    }

    due.sort((a, b) => a.sortTime - b.sortTime);
    const batch = due.slice(0, maxPerRun);

    let processed = 0;
    for (let i = 0; i < batch.length; i += concurrency) {
      const chunk = batch.slice(i, i + concurrency);
      const results = await Promise.all(
        chunk.map(({ id, item }) => processOrder(db, id, item, now))
      );
      processed += results.filter(Boolean).length;
    }

    return res.status(200).json({
      ok: true,
      processed,
      queued: Math.max(0, due.length - batch.length),
    });
  } catch (err) {
    console.error("cron-likes error:", err);
    return res.status(500).json({ ok: false, error: err.message || "Cron error" });
  }
}
