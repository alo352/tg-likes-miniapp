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
      return res.status(200).json({ ok: true, user: fresh });
    }

    const user = snap.val() || {};
    return res.status(200).json({
      ok: true,
      user: {
        tgId,
        balanceTjs: Number(user.balanceTjs || 0),
        limits: Number(user.limits || 0),
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
