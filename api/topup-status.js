import { getDb } from "./_firebase.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const topupId = String(req.query.topupId || "").trim();
  if (!topupId) {
    return res.status(400).json({ ok: false, error: "topupId is required" });
  }

  try {
    const db = getDb();
    const snap = await db.ref(`topups/${topupId}`).get();
    if (!snap.exists()) {
      return res.status(404).json({ ok: false, error: "Topup not found" });
    }

    const topup = snap.val() || {};
    return res.status(200).json({
      ok: true,
      topup: {
        topupId,
        receiptNumber: topup.receiptNumber || topup.lastReceiptId || `PP-${topupId}`,
        status: topup.status || "pending",
        amount: Number(topup.amount || 0),
        method: topup.method || "alif",
        approvedAt: topup.approvedAt || null,
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
