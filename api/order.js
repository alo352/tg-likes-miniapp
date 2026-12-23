import { getDb } from "./_firebase.js";

function parseLikesCount(packageText = "") {
  const m = String(packageText).match(/(\d+)/);
  return m ? Number(m[1]) : 200;
}

function getPriceTjs(likesCount, priceRaw = "") {
  const numMatch = String(priceRaw).match(/(\d+(?:\.\d+)?)/);
  if (numMatch) return Number(numMatch[1]);
  if (likesCount >= 40000) return 280;
  if (likesCount >= 20000) return 150;
  if (likesCount >= 10000) return 80;
  if (likesCount >= 5000) return 42;
  if (likesCount >= 2500) return 22;
  if (likesCount >= 1000) return 9;
  if (likesCount >= 500) return 5;
  return 2;
}

async function sendLikesBatch(order) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const totalBatches = Math.max(1, Math.ceil(Number(order.likesCount || 200) / 100));
  const maxBatchesPerReq = Math.max(1, Number(process.env.MAX_LIKE_BATCHES || 20));
  const batches = Math.min(totalBatches, maxBatchesPerReq);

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
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const tgId = String(body.tgId || "").trim();
    const uid = String(body.uid || "").trim();
    const server_name = String(body.server_name || "bd").trim();
    const paymentInfo = String(body.paymentInfo || "").trim();
    const packageText = String(body.packageText || "200 Лайк (200 лайк)").trim();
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
    const baseOrder = {
      id: orderId,
      tgId,
      username: body.username || "",
      uid,
      server_name,
      paymentInfo,
      packageText,
      likesCount,
      priceTjs,
      price: body.price || `${priceTjs} сомонӣ`,
      status: "processing",
      createdAt: Date.now(),
    };

    await db.ref(`orders/${orderId}`).set(baseOrder);

    // 2) Авто-ирсоли лайк
    const result = await sendLikesBatch(baseOrder);
    const status = result.ok ? "approved" : "failed";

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

    const finalOrder = {
      ...baseOrder,
      status,
      result,
      updatedAt: Date.now(),
    };
    await db.ref(`orders/${orderId}`).set(finalOrder);

    // 3) Ҳисоботи кӯтоҳ барои админ (бе тасдиқи дастӣ)
    const botToken = (process.env.BOT_TOKEN || "").trim();
    const adminChatId = (process.env.ADMIN_CHAT_ID || "").trim();
    if (botToken && adminChatId) {
      const summary = result.ok
        ? `✅ <b>Авто-лайк иҷро шуд</b>\n🆔 <code>${orderId}</code> | 👤 <code>${tgId}</code>\n🎮 UID: <code>${uid}</code> (${server_name})\n📦 ${packageText} (-${priceTjs} TJS)\n➕ +${result.likesGiven} (${result.likesBefore ?? "—"} → ${result.likesAfter ?? "—"})`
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
