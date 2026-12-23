import { db } from "./_firebase.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const { topupId, tgId } = req.body || {};
  if (!topupId) {
    return res.status(400).json({ ok: false, error: "topupId is required" });
  }

  try {
    const ref = db.ref(`topups/${String(topupId)}`);
    const snap = await ref.get();
    if (!snap.exists()) {
      return res.status(404).json({ ok: false, error: "Topup not found" });
    }

    const topup = snap.val() || {};
    if (tgId && topup.tgId && String(topup.tgId) !== String(tgId)) {
      return res.status(403).json({ ok: false, error: "Forbidden" });
    }

    if (topup.status === "approved") {
      return res.status(409).json({ ok: false, error: "Already approved" });
    }

    await ref.update({
      status: "cancelled",
      cancelledAt: Date.now(),
    });

    return res.status(200).json({
      ok: true,
      topup: {
        topupId: String(topupId),
        status: "cancelled",
        amount: Number(topup.amount || 0),
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
