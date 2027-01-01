import crypto from "crypto";
import { getDb } from "./_firebase.js";
import { getVerifiedTgUser } from "./_verifyInitData.js";

const ALLOWED_METHODS = new Set(["alif", "dc", "card"]);
const MAX_AMOUNT = 10000;

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  // tgId аз initData гирифта мешавад, на аз бадани дархост.
  const tgUser = getVerifiedTgUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  try {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        body = {};
      }
    }
    body = body && typeof body === "object" ? body : {};

    const tgId = String(tgUser.id);
    const rawAmount = Number(body.amount || 0);
    const amount = Math.round(rawAmount * 100) / 100;
    const rawMethod = String(body.method || "alif").trim().toLowerCase();
    const method = ALLOWED_METHODS.has(rawMethod) ? rawMethod : "alif";
    const receipt = String(body.receipt || "").trim().slice(0, 200);
    const username = String(tgUser.username || body.username || "").slice(0, 64);
    const fullName = (
      [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ").trim() ||
      String(body.fullName || "")
    ).slice(0, 120);

    if (!Number.isFinite(amount) || amount < 2) {
      return res.status(400).json({ ok: false, error: "Ҳадди ақал 2 сомонӣ" });
    }
    if (amount > MAX_AMOUNT) {
      return res.status(400).json({ ok: false, error: `Ҳадди аксар ${MAX_AMOUNT} сомонӣ` });
    }

    const db = getDb();
    const userRef = db.ref(`users/${tgId}`);
    const snap = await userRef.get();
    const prevUser = snap.exists() ? (snap.val() || {}) : {};

    if (!snap.exists()) {
      await userRef.set({
        tgId,
        username,
        fullName,
        balanceTjs: 0,
        limits: 0,
        createdAt: Date.now(),
      });
    }

    const topupId = crypto.randomBytes(8).toString("hex");
    const limitsToAdd = Math.floor(amount);
    const now = Date.now();
    const expiresAt = now + 15 * 60 * 1000;

    const methodLabel =
      method === "dc" ? "Душанбе Сити (DC)" : method === "card" ? "Корт" : "Алиф (Alif)";

    await db.ref(`topups/${topupId}`).set({
      id: topupId,
      receiptNumber: `PP-${topupId}`,
      tgId,
      username,
      fullName,
      method,
      methodLabel,
      amount,
      limitsToAdd,
      receipt,
      status: "awaiting_receipt",
      createdAt: now,
      expiresAt,
    });

    await userRef.update({
      lastTopupId: topupId,
      username: username || prevUser.username || "",
      fullName: fullName || prevUser.fullName || "",
    });

    return res.status(200).json({
      ok: true,
      topupId,
      receiptNumber: `PP-${topupId}`,
      limitsToAdd,
      expiresAt,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "Server error" });
  }
}
