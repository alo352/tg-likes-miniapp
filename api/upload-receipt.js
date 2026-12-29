import formidable from "formidable";
import fs from "fs";
import crypto from "crypto";
import { getDb } from "./_firebase.js";
import { verifyInitData } from "./_verifyInitData.js";

export const config = {
  api: { bodyParser: false },
};

const ALLOWED_MIME = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const ALLOWED_METHODS = new Set(["alif", "dc", "card"]);

function escapeHtml(v = "") {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

  let tempFilePath = "";

  try {
    const { fields, files } = await parseForm(req);
    const initData =
      req.headers["x-telegram-init-data"] || readField(fields, "initData");

    const rawAmount = Number(readField(fields, "amount", "0"));
    const amount = Number.isFinite(rawAmount) && rawAmount > 0
      ? Math.round(rawAmount * 100) / 100
      : 0;

    const rawMethod = readField(fields, "method", "card").toLowerCase();
    const method = ALLOWED_METHODS.has(rawMethod) ? rawMethod : "card";

    const rawTopupId = readField(fields, "topupId");
    const topupId = /^[a-zA-Z0-9_-]{3,64}$/.test(rawTopupId) ? rawTopupId : "";
    const note = readField(fields, "note").slice(0, 200);

    const tgUser = verifyInitData(initData, botToken);
    if (!tgUser?.id) {
      return res.status(401).json({ ok: false, error: "Invalid initData" });
    }

    const file = Array.isArray(files.receipt) ? files.receipt[0] : files.receipt;
    if (!file?.filepath) {
      return res.status(400).json({ ok: false, error: "Receipt file required" });
    }
    tempFilePath = file.filepath;

    const mime = String(file.mimetype || "").toLowerCase();
    if (!ALLOWED_MIME.has(mime)) {
      return res.status(400).json({ ok: false, error: "Only JPG, PNG, WEBP images allowed" });
    }

    const db = getDb();
    const tgId = String(tgUser.id);

    if (topupId) {
      const topupSnap = await db.ref(`topups/${topupId}`).get();
      if (topupSnap.exists()) {
        const topupData = topupSnap.val() || {};
        if (topupData.tgId && String(topupData.tgId) !== tgId) {
          return res.status(403).json({ ok: false, error: "Forbidden topupId" });
        }
      }
    }

    const receiptId = `rcp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const now = Date.now();

    await db.ref(`receipts/${receiptId}`).set({
      id: receiptId,
      topupId: topupId || null,
      note,
      userId: tgId,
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

    const buffer = await fs.promises.readFile(file.filepath);
    const formData = new FormData();
    formData.append("chat_id", adminChatId);
    formData.append(
      "photo",
      new Blob([buffer], { type: mime }),
      file.originalFilename || "receipt.jpg"
    );
    formData.append("parse_mode", "HTML");
    formData.append(
      "caption",
      `🧾 <b>Чек (авто-ирсол)</b>\n` +
        `🆔 ID: <code>${escapeHtml(receiptId)}</code>\n` +
        (topupId ? `🔗 Дархост: <code>PP-${escapeHtml(topupId)}</code>\n` : "") +
        `👤 Корбар: <code>${escapeHtml(tgId)}</code> (@${escapeHtml(tgUser.username || "—")})\n` +
        `💳 Усул: <b>${escapeHtml(method)}</b>\n` +
        `💰 Маблағ: <b>${amount} сомонӣ</b>` +
        (note ? `\n📝 Эзоҳ: ${escapeHtml(note)}` : "")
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
  } finally {
    if (tempFilePath) {
      await fs.promises.unlink(tempFilePath).catch(() => null);
    }
  }
}
