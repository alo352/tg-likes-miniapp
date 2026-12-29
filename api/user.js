import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    const tgUser = getVerifiedTgUser(req);
    if (!tgUser?.id) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const tgId = String(tgUser.id);
    const db = getDb();
    const userRef = db.ref(`users/${tgId}`);
    const snap = await userRef.get();

    if (!snap.exists()) {
      const fresh = {
        tgId,
        balanceTjs: 0,
        limits: 0,
        createdAt: Date.now(),
      };
      await userRef.set(fresh);
      return res.status(200).json({
        ok: true,
        user: fresh,
        orders: [],
        receipts: [],
      });
    }

    const user = snap.val() || {};

    const [ordersSnap, receiptsSnap, rawReceiptsSnap] = await Promise.all([
      db.ref("orders").orderByChild("tgId").equalTo(tgId).limitToLast(200).get().catch(() => null),
      db.ref(`receipts/${tgId}`).limitToLast(100).get().catch(() => null),
      db.ref("receipts").orderByChild("userId").equalTo(tgId).get().catch(() => null),
    ]);

    const orders = ordersSnap?.exists()
      ? Object.values(ordersSnap.val())
          .filter((o) => o && String(o.tgId) === tgId)
          .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      : [];

    const receiptMap = new Map();
    if (receiptsSnap?.exists()) {
      Object.values(receiptsSnap.val()).forEach((r) => {
        if (!r || typeof r !== "object") return;
        const receiptNumber = String(r.receiptNumber || r.topupId || "");
        if (!receiptNumber) return;
        receiptMap.set(receiptNumber, {
          topupId: String(r.topupId || ""),
          receiptNumber,
          amount: Number(r.amount || 0),
          method: r.method || "Alif",
          approvedAt: r.approvedAt ? Number(r.approvedAt) : null,
          rejectedAt: r.rejectedAt ? Number(r.rejectedAt) : null,
          status: r.status === "rejected" ? "rejected" : "approved",
        });
      });
    }
    if (rawReceiptsSnap?.exists()) {
      Object.entries(rawReceiptsSnap.val()).forEach(([key, r]) => {
        if (!r || typeof r !== "object") return;
        if (!r.userId || String(r.userId) !== tgId) return;
        const status = r.status === "rejected" ? "rejected" : r.status === "approved" ? "approved" : "pending";
        if (status === "pending") return;
        const receiptNumber = String(r.receiptNumber || r.id || key || "");
        if (!receiptNumber) return;
        receiptMap.set(receiptNumber, {
          topupId: String(r.topupId || ""),
          receiptNumber,
          amount: Number(r.amount || 0),
          method: r.method || "Alif",
          approvedAt: status === "approved" ? Number(r.approvedAt || r.updatedAt || 0) || null : null,
          rejectedAt: status === "rejected" ? Number(r.rejectedAt || r.updatedAt || 0) || null : null,
          status,
        });
      });
    }

    const receipts = Array.from(receiptMap.values())
      .sort((a, b) => Number(b.approvedAt || b.rejectedAt || 0) - Number(a.approvedAt || a.rejectedAt || 0))
      .slice(0, 100);

    return res.status(200).json({
      ok: true,
      user: {
        tgId,
        balanceTjs: Number(user.balanceTjs || 0),
        limits: Number(user.limits || 0),
      },
      orders,
      receipts,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
