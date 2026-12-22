export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    const dbUrl = (process.env.FIREBASE_DB_URL || "").trim().replace(/\/+$/, "");
    const orderId = String(req.query?.orderId || req.query?.id || "").trim();
    if (!dbUrl) return res.status(500).json({ ok: false, error: "FIREBASE_DB_URL танзим нашудааст." });
    if (!orderId) return res.status(400).json({ ok: false, error: "orderId ҳатмист." });

    const r = await fetch(`${dbUrl}/orders/${encodeURIComponent(orderId)}.json`, { cache: "no-store" });
    const order = await r.json().catch(() => null);
    if (!r.ok || !order) return res.status(404).json({ ok: false, error: "Фармоиш ёфт нашуд." });

    return res.status(200).json({ ok: true, orderId: order.id || orderId, order });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
