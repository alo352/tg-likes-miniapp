import crypto from "crypto";
import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

const DAILY_LIKE_QUOTA = 200;
const ALLOWED_SERVERS = new Set(["ru", "sg"]);

const PACKAGE_PRICES = [
  { likes: 40000, days: 200, price: 235.79 },
  { likes: 30000, days: 150, price: 176.84 },
  { likes: 24000, days: 120, price: 141.47 },
  { likes: 20000, days: 100, price: 117.9 },
  { likes: 13400, days: 67, price: 78.99 },
  { likes: 10000, days: 50, price: 58.95 },
  { likes: 6600, days: 33, price: 38.91 },
  { likes: 5000, days: 25, price: 29.47 },
  { likes: 3000, days: 15, price: 25.4 },
  { likes: 2000, days: 10, price: 19 },
  { likes: 1400, days: 7, price: 13.3 },
  { likes: 1000, days: 5, price: 9.5 },
  { likes: 800, days: 4, price: 7.6 },
  { likes: 600, days: 3, price: 5.7 },
  { likes: 400, days: 2, price: 3.8 },
  { likes: 200, days: 1, price: 2 },
];

const PROMO_USER_LIMIT = 50;

const PROMO_CODES = {
  DAILY: { code: "DAILY", percent: 12, limit: PROMO_USER_LIMIT },
};

function resolvePromo(raw) {
  const key = String(raw || "").trim().toUpperCase();
  return PROMO_CODES[key] || null;
}

async function claimPromoSlot(db, code, tgId, limit) {
  const ref = db.ref(`promoUses/${code}`);
  let allowed = false;
  const tx = await ref.transaction((curr) => {
    const map = curr && typeof curr === "object" ? curr : {};
    if (map[tgId]) { allowed = true; return map; }
    if (Object.keys(map).length >= limit) { allowed = false; return; }
    allowed = true;
    return { ...map, [tgId]: Date.now() };
  });
  return allowed && tx.committed;
}

async function getPromoLeft(db, promo) {
  try {
    const snap = await db.ref(`promoUses/${promo.code}`).get();
    const map = snap.exists() ? snap.val() : {};
    const used = map && typeof map === "object" ? Object.keys(map).length : 0;
    return Math.max(0, promo.limit - used);
  } catch (_) {
    return promo.limit;
  }
}

// Номҳои корбарон дар рӯйхати ҷамъиятӣ пинҳон карда мешаванд.
function publicName(o) {
  const id = String(o.tgId || "").replace(/\D/g, "");
  if (id) return "Корбар №" + id.slice(-4);
  return "Корбар";
}

function roundMoney(v) {
  return Math.round(Number(v || 0) * 100) / 100;
}

async function handleSocial(req, res) {
  try {
    const tgUser = getVerifiedTgUser(req);
    if (!tgUser?.id) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    const db = getDb();
    const snap = await db.ref("orders").limitToLast(400).get();
    const all = snap.exists() ? Object.values(snap.val()).filter(Boolean) : [];
    const okStatus = new Set(["approved", "active", "completed"]);
    const valid = all.filter((o) => okStatus.has(String(o.status || "")));
    const now = Date.now();
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const byUser = new Map();
    valid.forEach((o) => {
      if (Number(o.createdAt || 0) < weekAgo) return;
      const key = String(o.tgId || o.username || o.uid || "anon");
      const cur = byUser.get(key) || { name: publicName(o), likes: 0, orders: 0 };
      cur.likes += Number(o.likesCount || 0);
      cur.orders += 1;
      byUser.set(key, cur);
    });
    const topBuyers = Array.from(byUser.values())
      .sort((a, b) => b.likes - a.likes)
      .slice(0, 5);
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const recent = valid
      .filter((o) => Number(o.createdAt || 0) >= dayAgo)
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .slice(0, 12)
      .map((o) => ({
        name: publicName(o),
        likes: Number(o.likesCount || 0),
        at: Number(o.createdAt || 0),
      }));
    return res.status(200).json({
      ok: true,
      topBuyers,
      recent,
      serverNow: now,
      promo: {
        code: PROMO_CODES.DAILY.code,
        percent: PROMO_CODES.DAILY.percent,
        limit: PROMO_CODES.DAILY.limit,
        left: await getPromoLeft(db, PROMO_CODES.DAILY),
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}

function parseLikesCount(packageText = "", rawLikes = null) {
  const n = Number(rawLikes);
  if (Number.isFinite(n) && n >= DAILY_LIKE_QUOTA) return Math.floor(n);
  const m = String(packageText).match(/(\d+)/);
  return m ? Math.max(DAILY_LIKE_QUOTA, Number(m[1])) : DAILY_LIKE_QUOTA;
}

function resolvePackage(rawLikes) {
  const matched = PACKAGE_PRICES.find((p) => rawLikes >= p.likes) || PACKAGE_PRICES[PACKAGE_PRICES.length - 1];
  const daysTotal = Math.max(1, Math.ceil(matched.likes / DAILY_LIKE_QUOTA));
  return {
    likesCount: matched.likes,
    daysTotal,
    totalLikes: daysTotal * DAILY_LIKE_QUOTA,
    priceTjs: roundMoney(matched.price),
  };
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
        signal: AbortSignal.timeout(15000),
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
  if (req.method === "GET") {
    return handleSocial(req, res);
  }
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
    const rawServer = String(body.server_name || "ru").trim().toLowerCase();
    const server_name = ALLOWED_SERVERS.has(rawServer) ? rawServer : "ru";
    const paymentInfo = String(body.paymentInfo || "").trim().slice(0, 120);

    if (!/^\d{5,15}$/.test(uid)) {
      return res.status(400).json({ ok: false, error: "UID-и дуруст (5–15 рақам) ворид кунед" });
    }

    const parsedLikes = parseLikesCount(body.packageText, body.likesCount);
    const { likesCount, daysTotal, totalLikes, priceTjs: basePriceTjs } = resolvePackage(parsedLikes);
    const promo = resolvePromo(body.promoCode);
    const discountPercent = promo ? promo.percent : 0;
    const promoCode = promo ? promo.code : "";
    const priceTjs = discountPercent ? roundMoney(basePriceTjs * (100 - discountPercent) / 100) : basePriceTjs;
    const packageText = `${likesCount} лайк • ${daysTotal}р. — ${priceTjs.toFixed(2)} с.${promoCode ? ` (рамз ${promoCode} −${discountPercent}%)` : ""}`;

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
        error: `Барои фармоиши ${likesCount} лайк аввал балансро пур кунед (даркор: ${priceTjs} TJS, доред: 0 TJS).`,
      });
    }

    if (promo && roundMoney(userSnap.val()?.balanceTjs || 0) < priceTjs) {
      const curBal = roundMoney(userSnap.val()?.balanceTjs || 0);
      return res.status(403).json({
        ok: false,
        code: "NO_BALANCE",
        error: `Баланс нокифоя аст: даркор ${priceTjs} TJS, доред ${curBal} TJS.`,
      });
    }

    const tx = await userRef.transaction((curr) => {
      if (!curr) return curr;
      const curBal = roundMoney(curr.balanceTjs || 0);
      if (curBal < priceTjs) return;
      return {
        ...curr,
        balanceTjs: roundMoney(curBal - priceTjs),
        updatedAt: Date.now(),
      };
    });

    if (!tx.committed) {
      const curBal = roundMoney(tx.snapshot?.val()?.balanceTjs ?? userSnap.val()?.balanceTjs ?? 0);
      return res.status(403).json({
        ok: false,
        code: "NO_BALANCE",
        error: `Баланс нокифоя аст: даркор ${priceTjs} TJS, доред ${curBal} TJS.`,
      });
    }

    // Ҷои рамз пас аз гирифтани пул гирифта мешавад. Агар ҷой набошад, пул баргардонда мешавад.
    if (promo) {
      const slotOk = await claimPromoSlot(db, promoCode, tgId, promo.limit);
      if (!slotOk) {
        await userRef.transaction((curr) => {
          if (!curr) return curr;
          return {
            ...curr,
            balanceTjs: roundMoney(Number(curr.balanceTjs || 0) + priceTjs),
            updatedAt: Date.now(),
          };
        });
        return res.status(403).json({
          ok: false,
          code: "PROMO_LIMIT",
          promoLeft: 0,
          error: `Рамзи ${promoCode} пур шуд: лимити ${promo.limit} нафар тамом шуд. Бе рамз фармоиш диҳед.`,
        });
      }
    }

    const orderId = crypto.randomBytes(4).toString("hex");
    const createdAt = Date.now();
    const baseOrder = {
      id: orderId,
      tgId,
      username: tgUser.username || body.username || "",
      uid,
      server_name,
      paymentInfo,
      packageText,
      likesCount,
      daysTotal,
      totalLikes,
      priceTjs,
      basePriceTjs,
      promoCode,
      discountPercent,
      price: `${priceTjs.toFixed(2)} с.`,
      status: "processing",
      createdAt,
    };

    try {
      await db.ref(`orders/${orderId}`).set(baseOrder);
    } catch (e) {
      await userRef.transaction((curr) => {
        if (!curr) return curr;
        return {
          ...curr,
          balanceTjs: roundMoney(Number(curr.balanceTjs || 0) + priceTjs),
          updatedAt: Date.now(),
        };
      });
      throw e;
    }

    const result = await sendLikesBatch(baseOrder, DAILY_LIKE_QUOTA);
    const status = result.ok ? "approved" : "failed";
    const now = Date.now();

    if (!result.ok) {
      await userRef.transaction((curr) => {
        if (!curr) return curr;
        return {
          ...curr,
          balanceTjs: roundMoney(Number(curr.balanceTjs || 0) + priceTjs),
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
        requestedLikes: likesCount,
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
        ? { requestedLikes: likesCount, totalLikes, deliveredLikes, remainingLikes, daysTotal, daysDone, daysLeft, percent, status: autoStatus }
        : null,
      updatedAt: now,
    };
    await db.ref(`orders/${orderId}`).set(finalOrder);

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

    return res.status(200).json({ ok: true, orderId, order: finalOrder, promoLeft: await getPromoLeft(db, PROMO_CODES.DAILY) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
