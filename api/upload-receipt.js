import formidable from "formidable";
import fs from "fs";
import crypto from "crypto";
import { getDb } from "./_firebase.js";

export const config = {
  api: { bodyParser: false },
};

function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return null;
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

  if (computedHash !== hash) return null;

  const userRaw = params.get("user");
  return userRaw ? JSON.parse(userRaw) : null;
}

function parseForm(req) {
  const form = formidable({
    maxFileSize: 8 * 1024 * 1024,
    keepExtensions: true,
  });
  return new Promise((resolve, reject) => {
    form.parse(req, (err, fields, files) => {
      if (err) reject(err);
      else resolve({ fields, files });
    });
  });
}

function readField(fields, key, fallback = "") {
  const val = fields?.[key];
  if (Array.isArray(val)) return String(val[0] ?? fallback).trim();
  return String(val ?? fallback).trim();
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const botToken = (process.env.BOT_TOKEN || "").trim();
  const adminChatId = (process.env.ADMIN_CHAT_ID || "").trim();
  if (!botToken || !adminChatId) {
    return res.status(500).json({ ok: false, error: "Missing bot config" });
  }

  try {
    const { fields, files } = await parseForm(req);
    const initData = readField(fields, "initData");
    const amount = readField(fields, "amount", "0");
    const method = readField(fields, "method", "card");
    const topupId = readField(fields, "topupId");
    const note = readField(fields, "note");

    const tgUser = verifyInitData(initData, botToken);
    if (!tgUser) {
      return res.status(401).json({ ok: false, error: "Invalid initData" });
    }

    const file = Array.isArray(files.receipt) ? files.receipt[0] : files.receipt;
    if (!file?.filepath) {
      return res.status(400).json({ ok: false, error: "Receipt file required" });
    }

    const receiptId = `rcp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const db = getDb();
    const now = Date.now();

    await db.ref(`receipts/${receiptId}`).set({
      id: receiptId,
      topupId: topupId || null,
      note: note || "",
      userId: String(tgUser.id),
      username: tgUser.username || "",
      amount,
      method,
      status: "pending",
      createdAt: now,
    });

    if (topupId) {
      await db.ref(`topups/${topupId}`).update({
        lastReceiptId: receiptId,
        receiptReceivedAt: now,
        updatedAt: now,
      }).catch(() => null);
    }

    const buffer = fs.readFileSync(file.filepath);
    const formData = new FormData();
    formData.append("chat_id", adminChatId);
    formData.append(
      "photo",
      new Blob([buffer], { type: file.mimetype || "image/jpeg" }),
      file.originalFilename || "receipt.jpg"
    );
    formData.append("parse_mode", "HTML");
    formData.append(
      "caption",
      `🧾 <b>Чек (авто-ирсол)</b>\n` +
        `🆔 ID: <code>${receiptId}</code>\n` +
        (topupId ? `🔗 Дархост: <code>PP-${topupId}</code>\n` : "") +
        `👤 Корбар: <code>${tgUser.id}</code> (@${tgUser.username || "—"})\n` +
        `💳 Усул: <b>${method}</b>\n` +
        `💰 Маблағ: <b>${amount} сомонӣ</b>` +
        (note ? `\n📝 Эзоҳ: ${note}` : "")
    );
    formData.append(
      "reply_markup",
      JSON.stringify({
        inline_keyboard: [
          [
            { text: "✅ Тасдиқ", callback_data: `approve_rcp:${receiptId}` },
            { text: "❌ Рад", callback_data: `reject_rcp:${receiptId}` },
          ],
        ],
      })
    );

    const tgResp = await fetch(
      `https://api.telegram.org/bot${botToken}/sendPhoto`,
      { method: "POST", body: formData }
    );
    const tgData = await tgResp.json();

    if (!tgData.ok) {
      return res.status(502).json({ ok: false, error: "Telegram sendPhoto failed" });
    }

    return res.status(200).json({ ok: true, receiptId, topupId: topupId || null });
  } catch (err) {
    console.error("upload-receipt error:", err);
    return res.status(500).json({ ok: false, error: err.message || "Upload error" });
  }
}
