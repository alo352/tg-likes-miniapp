import crypto from "crypto";
import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

const WHEEL_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Тартиби секторҳо бояд бо тартиби болои чарх дар index.html мувофиқ бошад.
const WHEEL_PRIZES_TJS = [0.10, 0.20, 0.10, 0.50, 0.10, 0.20, 2.00, 0.15, 0.30, 0.15];

const roundMoney = (v) => Math.round((Number(v) || 0) * 100) / 100;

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
  const userRef = db.ref(`users/${tgId}`);

  try {
    if (req.method === "GET") {
      const snap = await userRef.get();
      const user = snap.exists() ? (snap.val() || {}) : {};
      const now = Date.now();
      const lastAt = Number(user.lastWheelAt || 0);
      const nextSpinAt = lastAt ? lastAt + WHEEL_COOLDOWN_MS : 0;
      return res.status(200).json({
        ok: true,
        canSpin: !lastAt || now >= nextSpinAt,
        nextSpinAt,
        serverNow: now,
        lastPrize: Number(user.lastWheelPrize || 0),
        balanceTjs: roundMoney(user.balanceTjs || 0),
      });
    }

    // POST — як тоб дар 24 соат; ҷоиза дар сервер муайян ва ба баланс илова мешавад.
    if (typeof req.body === "string") {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        req.body = {};
      }
    }

    const index = crypto.randomInt(0, WHEEL_PRIZES_TJS.length);
    const prize = WHEEL_PRIZES_TJS[index];
    const now = Date.now();

    const tx = await userRef.transaction((curr) => {
      if (curr) {
        const lastAt = Number(curr.lastWheelAt || 0);
        if (lastAt && now < lastAt + WHEEL_COOLDOWN_MS) return; // кулдаун — бекор
        return {
          ...curr,
          tgId: String(curr.tgId || tgId),
          balanceTjs: roundMoney(Number(curr.balanceTjs || 0) + prize),
          lastWheelAt: now,
          lastWheelPrize: prize,
          lastWheelIndex: index,
          wheelSpins: Number(curr.wheelSpins || 0) + 1,
          updatedAt: now,
        };
      }
      return {
        tgId,
        username: tgUser.username || "",
        balanceTjs: prize,
        limits: 0,
        createdAt: now,
        lastWheelAt: now,
        lastWheelPrize: prize,
        lastWheelIndex: index,
        wheelSpins: 1,
        updatedAt: now,
      };
    });

    if (!tx.committed) {
      const snap = await userRef.get();
      const user = snap.exists() ? (snap.val() || {}) : {};
      const lastAt = Number(user.lastWheelAt || 0);
      return res.status(200).json({
        ok: false,
        code: "COOLDOWN",
        error: "Имрӯз шумо аллакай тоб додаед. Фардо боз кӯшиш кунед.",
        nextSpinAt: lastAt ? lastAt + WHEEL_COOLDOWN_MS : now + WHEEL_COOLDOWN_MS,
        serverNow: now,
        balanceTjs: roundMoney(user.balanceTjs || 0),
      });
    }

    const saved = tx.snapshot?.val() || {};
    const balanceTjs = roundMoney(saved.balanceTjs ?? prize);
    const nextSpinAt = now + WHEEL_COOLDOWN_MS;

    db.ref(`wheelSpins/${tgId}`).push({ prize, index, at: now }).catch(() => null);

    return res.status(200).json({
      ok: true,
      index,
      prize,
      prizeText: `${prize.toFixed(2)} TJS`,
      balanceTjs,
      nextSpinAt,
      serverNow: now,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
