import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

const DAILY_LIKE_QUOTA = 200;

function parseLikesCount(packageText = "", rawLikes = null) {
  const n = Number(rawLikes);
  if (Number.isFinite(n) && n >= DAILY_LIKE_QUOTA) return n;
  const m = String(packageText).match(/(\d+)/);
  return m ? Math.max(DAILY_LIKE_QUOTA, Number(m[1])) : DAILY_LIKE_QUOTA;
}

function getPriceTjs(likesCount, priceRaw = "", rawPriceTjs = null) {
  const explicit = Number(rawPriceTjs);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const numMatch = String(priceRaw).match(/(\d+(?:\.\d+)?)/);
  if (numMatch) return Number(numMatch[1]);
  if (likesCount >= 40000) return 235.79;
  if (likesCount >= 30000) return 176.84;
  if (likesCount >= 24000) return 141.47;
  if (likesCount >= 20000) return 117.9;
  if (likesCount >= 13400) return 78.99;
  if (likesCount >= 10000) return 58.95;
  if (likesCount >= 6600) return 38.91;
  if (likesCount >= 5000) return 29.47;
  if (likesCount >= 3000) return 25.4;
  if (likesCount >= 2000) return 19;
  if (likesCount >= 1400) return 13.3;
  if (likesCount >= 1000) return 9.5;
  if (likesCount >= 800) return 7.6;
  if (likesCount >= 600) return 5.7;
  if (likesCount >= 400) return 3.8;
  return 2;
}

async function sendLikesBatch(order, capLikes = DAILY_LIKE_QUOTA) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const targetLikes = Math.max(1, Math.min(Number(order.likesCount || capLikes), capLikes));
  const totalBatches = Math.max(1, Math.ceil(targetLikes / 100));
  const maxBatchesPerReq = Math.max(1, Number(process.env.MAX_LIKE_BATCHES || 2));
  const batches = Math.min(totalBatches, maxBatchesPerReq);

  const requests = Array.from({ length: batches }, async () => {
    const url = new URL(baseUrl);
    url.searchParams.set("uid", String(order.uid));
    url.searchParams.set("server_name", String(order.server_name || "ru"));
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
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    req.body = body;

    const tgUser = getVerifiedTgUser(req);
    if (!tgUser?.id) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const tgId = String(tgUser.id);
    const uid = String(body.uid || "").trim();
    const server_name = String(body.server_name || "ru").trim();
    const paymentInfo = String(body.paymentInfo || "").trim();
    const packageText = String(body.packageText || "200 лайк • 1р. — 2.00 с.").trim();
    const rawLikes = parseLikesCount(packageText, body.likesCount);
    const daysTotal = Math.max(1, Number(body.daysTotal || Math.ceil(rawLikes / DAILY_LIKE_QUOTA)));
    const totalLikes = daysTotal * DAILY_LIKE_QUOTA;
    const priceTjs = getPriceTjs(rawLikes, body.price, body.priceTjs);

    if (!uid) {
      return res.status(400).json({ ok: false, error: "UID-ро ворид кунед" });
    }

    const db = getDb();
    const userRef = db.ref(`users/${tgId}`);
    const userSnap = await userRef.get();

    if (!userSnap.exists()) {
      await userRef.set({
        tgId,
        username: tgUser.username || body.username || "",
        balanceTjs: 0,
        limits: 0,
        createdAt: Date.now(),
      });
      return res.status(403).json({
        ok: false,
        code: "NO_BALANCE",
        error: `Барои фармоиши ${rawLikes} лайк аввал балансро пур кунед (даркор: ${priceTjs} TJS, доред: 0 TJS).`,
      });
    }

    // 1) Атомик кам кардани баланс бо транзаксия
    const tx = await userRef.transaction((curr) => {
      if (!curr) return curr;
      const curBal = Number(curr.balanceTjs || 0);
      if (curBal < priceTjs) return;
      return {
        ...curr,
        balanceTjs: curBal - priceTjs,
        updatedAt: Date.now(),
      };
    });

    if (!tx.committed) {
      const curBal = Number(userSnap.val()?.balanceTjs || 0);
      return res.status(403).json({
        ok: false,
        code: "NO_BALANCE",
        error: `Баланс нокифоя аст: даркор ${priceTjs} TJS, доред ${curBal} TJS.`,
      });
    }

    const orderId = Math.random().toString(16).slice(2, 10);
    const createdAt = Date.now();
    const baseOrder = {
      id: orderId,
      tgId,
      username: tgUser.username || body.username || "",
      uid,
      server_name,
      paymentInfo,
      packageText,
      likesCount: rawLikes,
      daysTotal,
      totalLikes,
      priceTjs,
      price: body.price || `${priceTjs} с.`,
      status: "processing",
      createdAt,
    };

    await db.ref(`orders/${orderId}`).set(baseOrder);

    // 2) Рӯзи 1 (то 200 лайк)
    const result = await sendLikesBatch(baseOrder, DAILY_LIKE_QUOTA);
    const status = result.ok ? "approved" : "failed";
    const now = Date.now();

    if (!result.ok) {
      await userRef.transaction((curr) => {
        if (!curr) return curr;
        return {
          ...curr,
          balanceTjs: Number(curr.balanceTjs || 0) + priceTjs,
          updatedAt: Date.now(),
        };
      });
    }

    const deliveredLikes = result.ok ? DAILY_LIKE_QUOTA : 0;
    const remainingLikes = Math.max(0, totalLikes - deliveredLikes);
    const daysDone = result.ok ? (remainingLikes === 0 ? daysTotal : 1) : 0;
    const daysLeft = Math.ceil(remainingLikes / DAILY_LIKE_QUOTA);
    const percent = Math.min(100, Math.round((deliveredLikes / totalLikes) * 1000) / 10);
    const autoStatus = remainingLikes > 0 ? "active" : "completed";

    if (result.ok) {
      await db.ref(`autoLikes/${orderId}`).set({
        orderId,
        tgId,
        uid,
        server_name,
        nickname: result.nickname || "",
        requestedLikes: rawLikes,
        totalLikes,
        deliveredLikes,
        remainingLikes,
        dailyQuota: DAILY_LIKE_QUOTA,
        daysTotal,
        daysDone,
        daysLeft,
        percent,
        status: autoStatus,
        createdAt,
        lastRunAt: now,
        nextRunAt: now + 24 * 60 * 60 * 1000,
      });
    }

    const finalOrder = {
      ...baseOrder,
      status,
      result,
      autoLike: result.ok
        ? { requestedLikes: rawLikes, totalLikes, deliveredLikes, remainingLikes, daysTotal, daysDone, daysLeft, percent, status: autoStatus }
        : null,
      updatedAt: now,
    };
    await db.ref(`orders/${orderId}`).set(finalOrder);

    // 3) Ҳисоботи кӯтоҳ барои админ
    const botToken = (process.env.BOT_TOKEN || "").trim();
    const adminChatId = (process.env.ADMIN_CHAT_ID || "").trim();
    if (botToken && adminChatId) {
      const summary = result.ok
        ? `✅ <b>Авто-лайк (рӯзи ${daysDone}/${daysTotal})</b>\n🆔 <code>${orderId}</code> | 👤 <code>${tgId}</code>\n🎮 UID: <code>${uid}</code> (${server_name})\n📦 ${packageText} (-${priceTjs} TJS)\n➕ +${result.likesGiven || DAILY_LIKE_QUOTA} (аз ${totalLikes}, ${result.likesBefore ?? "—"} → ${result.likesAfter ?? "—"})`
        : `⚠️ <b>Авто-лайк хато дод (баланс баргашт)</b>\n🆔 <code>${orderId}</code> | 👤 <code>${tgId}</code>\n🎮 UID: <code>${uid}</code>\n💬 ${result.message || "API error"}`;

      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          parse_mode: "HTML",
          text: summary,
        }),
      }).catch(() => null);
    }

    return res.status(200).json({ ok: true, orderId, order: finalOrder });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
