import crypto from "crypto";
import { verifyInitData } from "../_verifyInitData.js";

function signSessionToken(tgId, secret) {
  const exp = Math.floor(Date.now() / 1000) + 86400;
  const payload = Buffer.from(JSON.stringify({ tgId: String(tgId), exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false });

  const botToken = (process.env.BOT_TOKEN || "").trim();
  if (!botToken) return res.status(500).json({ ok: false, error: "BOT_TOKEN missing" });

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  const initData = String(body?.initData || "");
  const user = verifyInitData(initData, botToken);
  if (!user?.id) return res.status(401).json({ ok: false, error: "Invalid initData" });

  const sessionSecret = (process.env.SESSION_SECRET || botToken).trim();
  const token = signSessionToken(user.id, sessionSecret);

  const email = `tg_${user.id}@tg.local`;

  return res.status(200).json({
    ok: true,
    tgId: user.id,
    email,
    token,
  });
}
