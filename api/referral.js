import crypto from "crypto";
import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

const REFERRAL_BONUS_DIAMONDS = 13;
const INVITE_HISTORY_LIMIT = 30;
const WITHDRAW_MIN_REFERRALS = 10;
const WITHDRAW_DIAMONDS = WITHDRAW_MIN_REFERRALS * REFERRAL_BONUS_DIAMONDS;

function cleanName(u) {
  const full = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
  return (full || (u.username ? `@${u.username}` : "")).slice(0, 60);
}

function escapeHtml(v = "") {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sortInvited(list) {
  return list
    .filter(Boolean)
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const tgUser = getVerifiedTgUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const tgId = String(tgUser.id);
  const db = getDb();

  try {
    if (typeof req.body === "string") {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        req.body = {};
      }
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};

    if (req.method === "GET") {
      const [userSnap, logSnap, wdSnap] = await Promise.all([
        db.ref(`users/${tgId}`).get(),
        db.ref(`referralLog/${tgId}`).limitToLast(INVITE_HISTORY_LIMIT).get().catch(() => null),
        db.ref(`withdrawals/${tgId}`).get().catch(() => null),
      ]);
      const user = userSnap.exists() ? (userSnap.val() || {}) : {};

      const invited = [];
      if (logSnap?.exists()) {
        sortInvited(Object.values(logSnap.val() || {})).forEach((x) =>
          invited.push({ id: String(x.tgId || ""), name: String(x.name || ""), at: Number(x.at || 0) })
        );
      }

      const withdrawals = wdSnap?.exists() ? Object.values(wdSnap.val() || {}).filter(Boolean) : [];
      withdrawals.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      const last = withdrawals[0] || null;
      const referrals = Number(user.referralCount || 0);
      const canWithdraw = Math.floor(referrals / WITHDRAW_MIN_REFERRALS) > withdrawals.length;

      return res.status(200).json({
        ok: true,
        referrals,
        diamonds: Number(user.diamonds || 0),
        bonusPerReferral: REFERRAL_BONUS_DIAMONDS,
        invited,
        withdrawMin: WITHDRAW_MIN_REFERRALS,
        withdrawAmount: WITHDRAW_DIAMONDS,
        withdrawCount: withdrawals.length,
        canWithdraw,
        lastWithdrawal: last
          ? {
              gameId: String(last.gameId || ""),
              amount: Number(last.amount || WITHDRAW_DIAMONDS),
              status: String(last.status || "pending"),
              createdAt: Number(last.createdAt || 0),
            }
          : null,
      });
    }

    // POST — дархости вывод ба алмаз (ҳангоми 10 реферал = 130 алмаз кушода мешавад).
    if (String(body.action || "") === "withdraw") {
      const gameId = String(body.gameId || "").replace(/\D/g, "");
      if (!/^\d{5,20}$/.test(gameId)) {
        return res.status(400).json({ ok: false, error: "Айди худро дуруст нависед (танҳо рақамҳо)." });
      }

      const [userSnap, logSnap] = await Promise.all([
        db.ref(`users/${tgId}`).get(),
        db.ref(`referralLog/${tgId}`).get().catch(() => null),
      ]);
      const user = userSnap.exists() ? (userSnap.val() || {}) : {};
      const referrals = Number(user.referralCount || 0);
      if (referrals < WITHDRAW_MIN_REFERRALS) {
        return res.status(400).json({
          ok: false,
          error: `Вывод ҳангоми ${WITHDRAW_MIN_REFERRALS} реферал (${WITHDRAW_DIAMONDS} алмаз) кушода мешавад.`,
        });
      }

      const now = Date.now();
      const invitedAll = logSnap?.exists() ? sortInvited(Object.values(logSnap.val() || {})).reverse() : [];
      const record = {
        tgId,
        name: cleanName(tgUser),
        username: tgUser.username ? `@${tgUser.username}` : "",
        gameId,
        amount: WITHDRAW_DIAMONDS,
        referrals,
        diamonds: Number(user.diamonds || 0),
        status: "pending",
        createdAt: now,
        invited: invitedAll.slice(0, 200).map((x) => ({
          id: String(x.tgId || ""),
          name: String(x.name || ""),
        })),
      };

      // Транзаксия: ду дархости ҳамзамон наметавонанд як рефералро дубора гиранд.
      const wdRef = db.ref(`withdrawals/${tgId}`);
      const wdKey = `wd_${now}_${crypto.randomBytes(3).toString("hex")}`;
      const wdTx = await wdRef.transaction((curr) => {
        const map = curr && typeof curr === "object" ? curr : {};
        const count = Object.values(map).filter(Boolean).length;
        if (count >= Math.floor(referrals / WITHDRAW_MIN_REFERRALS)) return;
        return { ...map, [wdKey]: record };
      });
      if (!wdTx.committed) {
        return res.status(400).json({
          ok: false,
          error: `Вывод ҳангоми ${WITHDRAW_MIN_REFERRALS} реферал (${WITHDRAW_DIAMONDS} алмаз) кушода мешавад.`,
        });
      }

      const botToken = (process.env.BOT_TOKEN || "").trim();
      const adminChatId = (process.env.ADMIN_CHAT_ID || "").trim();
      if (botToken && adminChatId) {
        const listLines = invitedAll
          .slice(0, 200)
          .map((x, i) => `${i + 1}. ${escapeHtml(String(x.name || "Бе ном"))} — <code>${escapeHtml(String(x.tgId || ""))}</code>`)
          .join("\n");
        const text =
          `💎 <b>Дархости вывод ба алмаз</b>\n\n` +
          `👤 Корбар: ${escapeHtml(record.name || "Корбар")}${record.username ? ` (${escapeHtml(record.username)})` : ""}\n` +
          `🆔 TG ID: <code>${tgId}</code>\n` +
          `🎮 Game ID: <code>${gameId}</code>\n` +
          `👥 Рефералҳо: <b>${referrals}</b>\n` +
          `💎 Маблағи вывод: <b>${WITHDRAW_DIAMONDS} алмаз</b>\n\n` +
          `📋 <b>Ҳамаи рефералҳо (${invitedAll.length}):</b>\n` +
          `${listLines || "—"}\n\n` +
          `⏱ Ба корбар хабар диҳед: баъд аз 7–15 дақиқа алмаз ба балансатон гузаронида шуд.`;
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: adminChatId,
            parse_mode: "HTML",
            text,
          }),
          signal: AbortSignal.timeout(10000),
        }).catch(() => null);
      }

      return res.status(200).json({
        ok: true,
        created: true,
        message: "Дархости шумо ба админ равон карда шуд. Баъд аз 7 то 15 дақиқа алмаз ба балансатон гузаронида мешавад.",
      });
    }

    // POST — яке ба линки даъваткунанда ворид шуд: 1 реферал ва 13 алмаз ба даъваткунанда.
    const refId = String(body.ref || "").replace(/\D/g, "");
    if (!/^\d{3,20}$/.test(refId)) {
      return res.status(400).json({ ok: false, error: "Линки реферал нодуруст аст." });
    }
    if (refId === tgId) {
      return res.status(200).json({ ok: true, already: true, self: true });
    }

    const now = Date.now();

    // Ҳар корбар танҳо як бор реферал шуда метавонад — аввалин даъваткунанда ҳисоб мешавад.
    const claimTx = await db.ref(`referrals/${tgId}`).transaction((curr) => {
      if (curr) return;
      return { by: refId, at: now };
    });
    if (!claimTx.committed) {
      return res.status(200).json({ ok: true, already: true });
    }

    const addTx = await db.ref(`users/${refId}`).transaction((curr) => {
      if (!curr) {
        return {
          tgId: refId,
          balanceTjs: 0,
          limits: 0,
          referralCount: 1,
          diamonds: REFERRAL_BONUS_DIAMONDS,
          createdAt: now,
          updatedAt: now,
        };
      }
      return {
        ...curr,
        tgId: String(curr.tgId || refId),
        referralCount: Number(curr.referralCount || 0) + 1,
        diamonds: Number(curr.diamonds || 0) + REFERRAL_BONUS_DIAMONDS,
        updatedAt: now,
      };
    });

    if (!addTx.committed) {
      await db.ref(`referrals/${tgId}`).remove().catch(() => null);
      return res.status(500).json({ ok: false, error: "Реферал сабт нашуд. Аз нав кӯшиш кунед." });
    }

    db.ref(`referralLog/${refId}`)
      .push({ tgId, name: cleanName(tgUser), at: now })
      .catch(() => null);

    return res.status(200).json({ ok: true, recorded: true, bonus: REFERRAL_BONUS_DIAMONDS });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
