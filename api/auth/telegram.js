import crypto from "crypto";

function verifyInitData(initData, botToken) {
  if (!initData || typeof initData !== "string") return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(botToken)
    .digest();

  const computedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const a = Buffer.from(computedHash, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.floor(Date.now() / 1000) - authDate > 86400) return null;

  const userRaw = params.get("user");
  if (!userRaw) return null;

  try {
    const parsed = JSON.parse(userRaw);
    return parsed?.id ? parsed : null;
  } catch {
    return null;
  }
}

function signSessionToken(tgId, secret) {
  const exp = Math.floor(Date.now() / 1000) + 86400;
  const payload = Buffer.from(JSON.stringify({ tgId: String(tgId), exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false });

  const botToken = process.env.BOT_TOKEN;
  if (!botToken) return res.status(500).json({ ok: false, error: "BOT_TOKEN missing" });

  const { initData } = req.body || {};
  const user = verifyInitData(initData || "", botToken);
  if (!user) return res.status(401).json({ ok: false, error: "Invalid initData" });

  const sessionSecret = process.env.SESSION_SECRET || botToken;
  const token = signSessionToken(user.id, sessionSecret);

  const email = `tg_${user.id}@tg.local`;

  return res.status(200).json({
    ok: true,
    tgId: user.id,
    email,
    token,
  });
}
