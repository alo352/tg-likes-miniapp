import crypto from "crypto";
import fs from "fs";
import formidable from "formidable";
import { getDb } from "./_firebase.js";
import { verifyInitData } from "./_verifyInitData.js";

export const config = {
  api: { bodyParser: false },
};

const ALLOWED_MIME = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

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

    const tgUser = verifyInitData(initData, botToken);
    if (!tgUser?.id) {
      return res.status(401).json({ ok: false, error: "Invalid initData" });
    }

    const rawTopupId = readField(fields, "topupId");
    const topupId = /^[a-zA-Z0-9_-]{3,64}$/.test(rawTopupId) ? rawTopupId : "";
    if (!topupId) {
      return res.status(400).json({ ok: false, error: "Аввал дар Mini App дархости пардохт кушоед." });
    }

    const note = readField(fields, "note").slice(0, 200);
    const tgId = String(tgUser.id);
    const db = getDb();

    const topupRef = db.ref(`topups/${topupId}`);
    const topupSnap = await topupRef.get();
    if (!topupSnap.exists()) {
      return res.status(404).json({ ok: false, error: "Дархости пардохт ёфт нашуд." });
    }

    const topup = topupSnap.val() || {};
    if (String(topup.tgId || "") !== tgId) {
      return res.status(403).json({ ok: false, error: "Forbidden topupId" });
    }
    if (topup.status === "approved") {
      return res.status(409).json({ ok: false, error: "Ин дархост аллакай тасдиқ шудааст." });
    }
    if (topup.status === "cancelled" || topup.status === "rejected") {
      return res.status(409).json({ ok: false, error: "Ин дархост бекор шудааст. Дархости нав кушоед." });
    }
    if (topup.expiresAt && Date.now() > Number(topup.expiresAt)) {
      return res.status(409).json({ ok: false, error: "Мӯҳлати 15 дақиқа гузашт. Дархости нав кушоед." });
    }

    // Маблағ ва усул аз дархости серверӣ гирифта мешаванд, на аз формаи корбар.
    const rawAmount = Number(topup.amount || 0);
    const amount = Number.isFinite(rawAmount) && rawAmount > 0
      ? Math.round(rawAmount * 100) / 100
      : 0;
    if (amount < 2) {
      return res.status(400).json({ ok: false, error: "Маблағи дархост нодуруст аст." });
    }
    const method = String(topup.method || "card").toLowerCase().slice(0, 20);
    const methodLabel = String(topup.methodLabel || method);

    const file = Array.isArray(files.receipt) ? files.receipt[0] : files.receipt;
    if (!file?.filepath) {
      return res.status(400).json({ ok: false, error: "Receipt file required" });
    }
    tempFilePath = file.filepath;

    const mime = String(file.mimetype || "").toLowerCase();
    if (!ALLOWED_MIME.has(mime)) {
      return res.status(400).json({ ok: false, error: "Only JPG, PNG, WEBP images allowed" });
    }

    const receiptId = `rcp_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const now = Date.now();

    await db.ref(`receipts/${receiptId}`).set({
      id: receiptId,
      topupId,
      note,
      userId: tgId,
      username: tgUser.username || "",
      amount,
      method,
      methodLabel,
      status: "pending",
      createdAt: now,
    });

    await topupRef.update({
      lastReceiptId: receiptId,
      receiptReceivedAt: now,
      status: "pending",
      updatedAt: now,
    });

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
        `🔗 Дархост: <code>PP-${escapeHtml(topupId)}</code>\n` +
        `👤 Корбар: <code>${escapeHtml(tgId)}</code> (@${escapeHtml(tgUser.username || "—")})\n` +
        `💳 Усул: <b>${escapeHtml(methodLabel)}</b>\n` +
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
      { method: "POST", body: formData, signal: AbortSignal.timeout(15000) }
    );
    const tgData = await tgResp.json().catch(() => ({}));

    if (!tgData.ok) {
      return res.status(502).json({ ok: false, error: "Telegram sendPhoto failed" });
    }

    return res.status(200).json({ ok: true, receiptId, topupId });
  } catch (err) {
    console.error("upload-receipt error:", err);
    return res.status(500).json({ ok: false, error: err.message || "Upload error" });
  } finally {
    if (tempFilePath) {
      await fs.promises.unlink(tempFilePath).catch(() => null);
    }
  }
}
