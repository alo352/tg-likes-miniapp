import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const tgUser = getVerifiedTgUser(req);
    if (!tgUser?.id) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const topupId = String(body.topupId || "").trim();

    if (!topupId || !/^[a-zA-Z0-9_-]{3,64}$/.test(topupId)) {
      return res.status(400).json({ ok: false, error: "Invalid topupId" });
    }

    const verifiedTgId = String(tgUser.id);
    const db = getDb();
    const ref = db.ref(`topups/${topupId}`);
    const snap = await ref.get();

    if (!snap.exists()) {
      return res.status(404).json({ ok: false, error: "Topup not found" });
    }

    const topup = snap.val() || {};
    if (topup.tgId && String(topup.tgId) !== verifiedTgId) {
      return res.status(403).json({ ok: false, error: "Forbidden" });
    }

    if (topup.status === "approved") {
      return res.status(409).json({ ok: false, error: "Already approved" });
    }

    if (topup.status === "cancelled") {
      return res.status(200).json({
        ok: true,
        topup: {
          topupId,
          status: "cancelled",
          amount: Number(topup.amount || 0),
        },
      });
    }

    const now = Date.now();
    await ref.update({
      status: "cancelled",
      cancelledBy: verifiedTgId,
      cancelledAt: now,
      updatedAt: now,
    });

    return res.status(200).json({
      ok: true,
      topup: {
        topupId,
        status: "cancelled",
        amount: Number(topup.amount || 0),
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
