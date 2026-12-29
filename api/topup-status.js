import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const tgUser = getVerifiedTgUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const topupId = String(req.query.topupId || "").trim();
  if (!topupId || !/^[a-zA-Z0-9_-]{3,64}$/.test(topupId)) {
    return res.status(400).json({ ok: false, error: "Invalid topupId" });
  }

  try {
    const tgId = String(tgUser.id);
    const db = getDb();
    const snap = await db.ref(`topups/${topupId}`).get();
    if (!snap.exists()) {
      return res.status(404).json({ ok: false, error: "Topup not found" });
    }

    const topup = snap.val() || {};
    if (topup.tgId && String(topup.tgId) !== tgId) {
      return res.status(403).json({ ok: false, error: "Forbidden" });
    }

    return res.status(200).json({
      ok: true,
      topup: {
        topupId,
        receiptNumber: topup.receiptNumber || topup.lastReceiptId || `PP-${topupId}`,
        status: topup.status || "pending",
        amount: Number(topup.amount || 0),
        method: topup.method || "alif",
        approvedAt: topup.approvedAt || null,
        rejectedAt: topup.rejectedAt || null,
        updatedAt: topup.updatedAt || null,
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
