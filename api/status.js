import { getDb } from "./_firebase.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    const orderId = String(req.query?.orderId || req.query?.id || "").trim();
    if (!orderId) return res.status(400).json({ ok: false, error: "orderId ҳатмист." });

    const snap = await getDb().ref(`orders/${orderId}`).get();
    if (!snap.exists()) return res.status(404).json({ ok: false, error: "Фармоиш ёфт нашуд." });

    const order = snap.val();
    return res.status(200).json({ ok: true, orderId: order?.id || orderId, order });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
