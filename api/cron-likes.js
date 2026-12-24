import { getDb } from "./_firebase.js";

const DAILY_LIKE_QUOTA = 200;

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

async function send200Likes(uid, serverName) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const batches = Math.max(1, Number(process.env.MAX_LIKE_BATCHES || 2)); // 2 x 100 = 200

  const results = await Promise.all(
    Array.from({ length: batches }, async () => {
      const url = new URL(baseUrl);
      url.searchParams.set("uid", String(uid));
      url.searchParams.set("server_name", String(serverName || "ru"));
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
    })
  );

  let nickname = "";
  let likesBefore = null;
  let likesAfter = null;
  let given = 0;
  let message = "";

  for (const d of results) {
    const nick = d.PlayerNickname || d.nickname || d.name || "";
    if (nick && !nickname) nickname = nick;

    const b = Number(d.LikesbeforeCommand ?? d.likesBefore ?? d.likes_before);
    const a = Number(d.LikesafterCommand ?? d.likesAfter ?? d.likes_after);
    const g = Number(d.LikesGivenByAPI ?? d.likesGiven ?? d.likes_given ?? 0);

    if (Number.isFinite(b)) likesBefore = likesBefore === null ? b : Math.min(likesBefore, b);
    if (Number.isFinite(a)) likesAfter = likesAfter === null ? a : Math.max(likesAfter, a);
    if (Number.isFinite(g) && g > 0) given += g;
    if (d.message || d.error) message = String(d.message || d.error);
  }

  return {
    ok: given > 0 || (likesBefore !== null && likesAfter !== null && likesAfter > likesBefore),
    nickname,
    likesBefore,
    likesGiven: given,
    likesAfter,
    message,
  };
}

export default async function handler(req, res) {
  const secret = (process.env.CRON_SECRET || "").trim();
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  try {
    const db = getDb();
    const snap = await db.ref("autoLikes").orderByChild("status").equalTo("active").get();
    if (!snap.exists()) {
      return res.status(200).json({ ok: true, processed: 0 });
    }

    const now = Date.now();
    const entries = Object.entries(snap.val() || {});
    let processed = 0;

    for (const [id, item] of entries) {
      if (!item || Number(item.nextRunAt || 0) > now) continue;

      const rawLikes = Math.max(DAILY_LIKE_QUOTA, Number(item.requestedLikes || item.totalLikes || DAILY_LIKE_QUOTA));
      const daysTotal = Math.max(1, Number(item.daysTotal || Math.ceil(rawLikes / DAILY_LIKE_QUOTA)));
      const totalLikes = Number(item.totalLikes || daysTotal * DAILY_LIKE_QUOTA);
      const prevDelivered = Number(item.deliveredLikes || 0);
      const remaining = Math.max(0, totalLikes - prevDelivered);

      if (remaining <= 0) {
        await db.ref(`autoLikes/${id}`).update({
          remainingLikes: 0,
          daysLeft: 0,
          percent: 100,
          status: "completed",
          updatedAt: now,
        });
        continue;
      }

      const quota = Math.min(DAILY_LIKE_QUOTA, remaining);
      const resApi = await send200Likes(item.uid, item.server_name);

      if (!resApi.ok) {
        // Агар API лимит ё кулдаун диҳад, пас аз 6 соат дубора месанҷад
        await db.ref(`autoLikes/${id}`).update({
          lastError: resApi.message || "API error",
          lastAttemptAt: now,
          nextRunAt: now + 6 * 60 * 60 * 1000,
          updatedAt: now,
        });
        continue;
      }

      const added = quota;
      const newDelivered = Math.min(totalLikes, prevDelivered + added);
      const newRemaining = Math.max(0, totalLikes - newDelivered);
      const daysDone = Math.min(daysTotal, Number(item.daysDone || 1) + 1);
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
        lastRunAt: now,
        nextRunAt: now + 24 * 60 * 60 * 1000,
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
            `👤 Номи аккаунт: <b>${resApi.nickname || item.nickname || "—"}</b>\n` +
            `📊 Пеш аз лайк: <b>${resApi.likesBefore ?? "—"}</b>\n` +
            `✅ Имрӯз рафт: <b>+${resApi.likesGiven || added}</b>\n` +
            `📈 Ҳозира шуд: <b>${resApi.likesAfter ?? "—"}</b>\n` +
            `📦 Ҷамъ: <b>${newDelivered} / ${totalLikes}</b> (${percent}%)\n` +
            `⏳ Рӯзҳои боқимонда: <b>${daysLeft} рӯз</b>` +
            (nextStatus === "completed" ? `\n🎉 <b>Баста пурра ба анҷом расид!</b>` : ""),
        });
      }

      processed += 1;
    }

    return res.status(200).json({ ok: true, processed });
  } catch (err) {
    console.error("cron-likes error:", err);
    return res.status(500).json({ ok: false, error: err.message || "Cron error" });
  }
}
