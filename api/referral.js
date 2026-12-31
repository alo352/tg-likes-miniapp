import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

const REFERRAL_BONUS_DIAMONDS = 13;
const INVITE_HISTORY_LIMIT = 30;

function cleanName(u) {
  const full = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
  return (full || (u.username ? `@${u.username}` : "")).slice(0, 60);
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
    if (req.method === "GET") {
      const [userSnap, logSnap] = await Promise.all([
        db.ref(`users/${tgId}`).get(),
        db.ref(`referralLog/${tgId}`).limitToLast(INVITE_HISTORY_LIMIT).get().catch(() => null),
      ]);
      const user = userSnap.exists() ? (userSnap.val() || {}) : {};

      const invited = [];
      if (logSnap?.exists()) {
        Object.values(logSnap.val() || {})
          .filter(Boolean)
          .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
          .forEach((x) => invited.push({ id: String(x.tgId || ""), name: String(x.name || ""), at: Number(x.at || 0) }));
      }

      return res.status(200).json({
        ok: true,
        referrals: Number(user.referralCount || 0),
        diamonds: Number(user.diamonds || 0),
        bonusPerReferral: REFERRAL_BONUS_DIAMONDS,
        invited,
      });
    }

    // POST — яке ба линки даъваткунанда ворид шуд: 1 реферал ва 13 алмаз ба даъваткунанда.
    if (typeof req.body === "string") {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        req.body = {};
      }
    }

    const refId = String(req.body?.ref || "").replace(/\D/g, "");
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
