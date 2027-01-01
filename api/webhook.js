import crypto from "crypto";
import { getDb } from "./_firebase.js";

const DAILY_LIKE_QUOTA = 200;

const roundMoney = (v) => Math.round(Number(v || 0) * 100) / 100;

function escapeHtml(v = "") {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isAuthorizedAdmin(adminChatId, msgChatId, fromId) {
  if (!adminChatId) return false;
  return msgChatId === adminChatId || fromId === adminChatId;
}

// Нархҳо бояд бо PACKAGE_PRICES дар order.js мувофиқ бошанд.
function getFallbackPriceTjs(likesCount) {
  const n = Number(likesCount || 200);
  if (n >= 40000) return 235.79;
  if (n >= 30000) return 176.84;
  if (n >= 24000) return 141.47;
  if (n >= 20000) return 117.9;
  if (n >= 13400) return 78.99;
  if (n >= 10000) return 58.95;
  if (n >= 6600) return 38.91;
  if (n >= 5000) return 29.47;
  if (n >= 3000) return 25.4;
  if (n >= 2000) return 19;
  if (n >= 1400) return 13.3;
  if (n >= 1000) return 9.5;
  if (n >= 800) return 7.6;
  if (n >= 600) return 5.7;
  if (n >= 400) return 3.8;
  return 2;
}

async function callTelegram(method, payload) {
  const botToken = (process.env.BOT_TOKEN || "").trim();
  if (!botToken) return null;
  const r = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  if (!r) return null;
  return r.json().catch(() => null);
}

async function sendLikesBatch(order, capLikes = DAILY_LIKE_QUOTA) {
  const baseUrl = (process.env.LIKE_API_URL || "https://api.freefirelike.com/like").trim();
  const apiKey = (process.env.LIKE_API_KEY || "").trim();
  const targetLikes = Math.max(1, Math.min(Number(order.likesCount || capLikes), capLikes));
  const totalBatches = Math.max(1, Math.ceil(targetLikes / 100));
  const maxBatchesPerReq = Math.max(1, Number(process.env.MAX_LIKE_BATCHES || 2));
  const batches = Math.min(totalBatches, maxBatchesPerReq);

  const requests = Array.from({ length: batches }, async () => {
    const url = new URL(baseUrl);
    url.searchParams.set("uid", String(order.uid));
    url.searchParams.set("server_name", String(order.server_name || "ru"));
    if (apiKey) url.searchParams.set("key", apiKey);

    try {
      const resp = await fetch(url.toString(), {
        headers: apiKey ? { "x-api-key": apiKey } : {},
        signal: AbortSignal.timeout(15000),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok && !data.message && !data.error) {
        data.message = `HTTP ${resp.status}`;
      }
      return data;
    } catch (e) {
      return { message: e.message || "API error" };
    }
  });

  const results = await Promise.all(requests);

  let nickname = "";
  let likesBefore = null;
  let likesAfter = null;
  let totalGiven = 0;
  let lastMessage = "";

  for (const data of results) {
    const nick = data.PlayerNickname || data.nickname || data.name || "";
    if (nick && !nickname) nickname = nick;

    const beforeVal = Number(data.LikesbeforeCommand ?? data.likesBefore ?? data.likes_before);
    const afterVal = Number(data.LikesafterCommand ?? data.likesAfter ?? data.likes_after);
    const givenVal = Number(data.LikesGivenByAPI ?? data.likesGiven ?? data.likes_given ?? 0);

    if (Number.isFinite(beforeVal)) {
      likesBefore = likesBefore === null ? beforeVal : Math.min(likesBefore, beforeVal);
    }
    if (Number.isFinite(afterVal)) {
      likesAfter = likesAfter === null ? afterVal : Math.max(likesAfter, afterVal);
    }
    if (Number.isFinite(givenVal) && givenVal > 0) {
      totalGiven += givenVal;
    }
    if (data.message || data.error) {
      lastMessage = String(data.message || data.error);
    }
  }

  const hasIncrease =
    totalGiven > 0 ||
    (likesBefore !== null && likesAfter !== null && likesAfter > likesBefore);

  return {
    ok: hasIncrease,
    nickname,
    likesBefore,
    likesGiven: totalGiven,
    likesAfter,
    message: lastMessage || (hasIncrease ? "" : "Лайк илова нашуд (лимит ё кулдаун)"),
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).json({ ok: true });

  const webhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  if (!webhookSecret) {
    return res.status(500).json({ ok: false, error: "TELEGRAM_WEBHOOK_SECRET is not set" });
  }
  const gotSecret = String(req.headers["x-telegram-bot-api-secret-token"] || "");
  const aSec = Buffer.from(gotSecret);
  const bSec = Buffer.from(webhookSecret);
  if (aSec.length !== bSec.length || !crypto.timingSafeEqual(aSec, bSec)) {
    return res.status(401).json({ ok: false, error: "Invalid webhook secret" });
  }

  try {
    const update = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const db = getDb();
    const adminChatId = (process.env.ADMIN_CHAT_ID || "").trim();

    // 1) Қабули чек (акс ё файл) аз корбар дар бот
    const msg = update.message;
    if (msg && (msg.photo || msg.document)) {
      const from = msg.from || {};
      const tgId = String(from.id || "");
      const userName =
        [from.first_name, from.last_name].filter(Boolean).join(" ").trim() ||
        (from.username ? `@${from.username}` : "Корбар");

      const userSnap = await db.ref(`users/${tgId}`).get();
      const userData = userSnap.exists() ? userSnap.val() : {};
      const lastTopupId = userData.lastTopupId;

      if (!lastTopupId) {
        await callTelegram("sendMessage", {
          chat_id: msg.chat.id,
          text: "Аввал дар Mini App маблағ ва усули пардохтро интихоб карда, «Пардохт кардам» пахш кунед.",
        });
        return res.status(200).json({ ok: true });
      }

      const topupRef = db.ref(`topups/${lastTopupId}`);
      const topupSnap = await topupRef.get();
      const topup = topupSnap.exists() ? topupSnap.val() : null;

      if (!topup) {
        return res.status(200).json({ ok: true });
      }

      if (topup.status === "cancelled") {
        await callTelegram("sendMessage", {
          chat_id: msg.chat.id,
          text: "⛔ Ин дархости пуркунӣ бекор (Отмена) шудааст. Дар Mini App дархости нав кушоед.",
        });
        return res.status(200).json({ ok: true });
      }

      if (topup.status === "approved") {
        await callTelegram("sendMessage", {
          chat_id: msg.chat.id,
          text: "✅ Ин дархости пуркунӣ аллакай тасдиқ шудааст. Аксро аз нав фиристодан лозим нест.",
        });
        return res.status(200).json({ ok: true });
      }

      if (topup.status === "rejected") {
        await callTelegram("sendMessage", {
          chat_id: msg.chat.id,
          text: "❌ Ин дархости пуркунӣ рад шудааст. Дар Mini App дархости нав кушоед.",
        });
        return res.status(200).json({ ok: true });
      }

      if (topup.expiresAt && Date.now() > Number(topup.expiresAt)) {
        await callTelegram("sendMessage", {
          chat_id: msg.chat.id,
          text: "⏳ Мӯҳлати 15 дақиқа барои ин пардохт гузашт. Лутфан дар Mini App дархости нав кушоед.",
        });
        return res.status(200).json({ ok: true });
      }

      const photoFileId = msg.photo?.[msg.photo.length - 1]?.file_id || null;
      const docFileId = msg.document?.file_id || null;
      const captionText = String(msg.caption || "").trim();

      await topupRef.update({
        receiptFileId: photoFileId || docFileId,
        receiptType: photoFileId ? "photo" : "document",
        receiptCaption: captionText,
        receiptReceivedAt: Date.now(),
        status: "pending",
      });

      await callTelegram("sendMessage", {
        chat_id: msg.chat.id,
        parse_mode: "HTML",
        text:
          `✅ <b>Чек тасдиқ шуд (қабул гардид).</b>\n` +
          `Дар давоми 5 дақиқа пас аз санҷиши админ маблағ ба балансатон гузаронида мешавад.`,
      });

      if (adminChatId) {
        const adminCaption =
          `🧾 <b>Чек барои санҷиш</b>\n` +
          `🆔 ID: <code>${escapeHtml(topup.id)}</code>\n` +
          `👤 Ном: <b>${escapeHtml(userName)}</b> (<code>${escapeHtml(tgId)}</code>)\n` +
          `🏦 Усул: <b>${escapeHtml(topup.methodLabel || topup.method || "—")}</b>\n` +
          `💰 Маблағ: <b>${roundMoney(topup.amount)} TJS</b> (+${Number(topup.limitsToAdd || Math.floor(Number(topup.amount || 0)))} лимит)` +
          (captionText ? `\n📝 Эзоҳ: ${escapeHtml(captionText)}` : "");

        const kb = {
          inline_keyboard: [[
            { text: "✅ Тасдиқи баланс", callback_data: `topup_ok:${topup.id}` },
            { text: "❌ Рад кардан", callback_data: `topup_no:${topup.id}` },
          ]],
        };

        if (photoFileId) {
          await callTelegram("sendPhoto", {
            chat_id: adminChatId,
            photo: photoFileId,
            caption: adminCaption,
            parse_mode: "HTML",
            reply_markup: kb,
          });
        } else if (docFileId) {
          await callTelegram("sendDocument", {
            chat_id: adminChatId,
            document: docFileId,
            caption: adminCaption,
            parse_mode: "HTML",
            reply_markup: kb,
          });
        }
      }

      return res.status(200).json({ ok: true });
    }

    // 2) Коркарди тугмаҳои callback
    const cq = update.callback_query;
    if (!cq?.data) return res.status(200).json({ ok: true });

    const rawData = String(cq.data);
    const [action, targetId] = rawData.split(":");
    if (!targetId) return res.status(200).json({ ok: true });

    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;
    const fromId = String(cq.from?.id || "");
    const msgChatId = String(chatId || "");

    // 2a) Чекҳои авто-ирсолшуда аз Mini App (receipts/{id})
    if (action === "approve_rcp" || action === "reject_rcp") {
      if (!isAuthorizedAdmin(adminChatId, msgChatId, fromId)) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Шумо иҷозати тасдиқи чекро надоред.",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }

      const rcpRef = db.ref(`receipts/${targetId}`);
      const snap = await rcpRef.get();
      if (!snap.exists()) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Чек дар база ёфт нашуд",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }

      const rcp = snap.val();
      const amount = roundMoney(rcp.amount || 0);
      const now = Date.now();
      const isMedia = Boolean(cq.message?.photo || cq.message?.document);

      if (action === "approve_rcp") {
        if (rcp.status === "approved") {
          await callTelegram("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Ин чек аллакай тасдиқ шудааст",
            show_alert: true,
          });
          return res.status(200).json({ ok: true });
        }

        if (rcp.status === "rejected") {
          await callTelegram("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Ин чек аллакай рад шудааст",
            show_alert: true,
          });
          return res.status(200).json({ ok: true });
        }

        // Маблағ аз дархости серверӣ (topups) гирифта мешавад, на аз формаи корбар.
        let creditAmount = roundMoney(rcp.amount || 0);
        let creditLimits = Math.floor(creditAmount);
        if (rcp.topupId) {
          const topupSnap = await db.ref(`topups/${rcp.topupId}`).get();
          const topupData = topupSnap.exists() ? (topupSnap.val() || {}) : null;
          if (!topupData) {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: cq.id,
              text: "Дархости пуркунӣ ёфт нашуд",
              show_alert: true,
            });
            return res.status(200).json({ ok: true });
          }
          if (topupData.status === "approved") {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: cq.id,
              text: "Ин дархост аллакай тасдиқ шудааст",
              show_alert: true,
            });
            return res.status(200).json({ ok: true });
          }
          if (topupData.status === "cancelled" || topupData.status === "rejected") {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: cq.id,
              text: "Ин дархост бекор шудааст — пул нагузашт",
              show_alert: true,
            });
            return res.status(200).json({ ok: true });
          }
          if (String(topupData.tgId || "") !== String(rcp.userId || "")) {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: cq.id,
              text: "Дархост ба ин корбар мувофиқ нест",
              show_alert: true,
            });
            return res.status(200).json({ ok: true });
          }
          creditAmount = roundMoney(topupData.amount || 0);
          creditLimits = Number(topupData.limitsToAdd ?? Math.floor(creditAmount));
        }

        if (!rcp.userId || creditAmount <= 0) {
          await callTelegram("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Маълумоти чек нодуруст аст",
            show_alert: true,
          });
          return res.status(200).json({ ok: true });
        }

        const claimTx = await rcpRef.transaction((curr) => {
          if (!curr) return curr;
          if (curr.status === "approved" || curr.status === "rejected") return;
          return {
            ...curr,
            status: "processing_approve",
            updatedAt: now,
          };
        });

        if (!claimTx.committed) {
          await callTelegram("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Ин чек аллакай коркард шудааст",
            show_alert: true,
          });
          return res.status(200).json({ ok: true });
        }

        const userRef = db.ref(`users/${rcp.userId}`);
        const balTx = await userRef.transaction((curr) => {
          const base = curr || { tgId: String(rcp.userId), balanceTjs: 0, limits: 0, createdAt: now };
          return {
            ...base,
            balanceTjs: roundMoney(Number(base.balanceTjs || 0) + creditAmount),
            limits: Number(base.limits || 0) + creditLimits,
            updatedAt: now,
          };
        });

        if (!balTx.committed) {
          await rcpRef.update({ status: "pending", updatedAt: Date.now() });
          await callTelegram("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Хатои баланс, дубора пахш кунед",
            show_alert: true,
          });
          return res.status(200).json({ ok: true });
        }

        await rcpRef.update({
          status: "approved",
          approvedAt: now,
          approvedBy: fromId,
          amount: creditAmount,
          updatedAt: now,
        });

        if (rcp.topupId) {
          await db.ref(`topups/${rcp.topupId}`).update({
            status: "approved",
            approvedAt: now,
            receiptNumber: targetId,
            updatedAt: now,
          });
        }

        await db.ref(`receipts/${rcp.userId}/${targetId}`).set({
          topupId: rcp.topupId || "",
          receiptNumber: targetId,
          amount: creditAmount,
          method: rcp.methodLabel || rcp.method || "Alif",
          approvedAt: now,
          status: "approved",
        });

        if (chatId && messageId) {
          const baseCaption = String(cq.message?.caption || cq.message?.text || "").slice(0, 880);
          await callTelegram(isMedia ? "editMessageCaption" : "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            parse_mode: "HTML",
            [isMedia ? "caption" : "text"]:
              `${escapeHtml(baseCaption)}\n\n` +
              `✅ <b>ТАСДИҚ ШУД</b> (+${creditAmount.toFixed(2)} TJS)`,
            reply_markup: { inline_keyboard: [] },
          });
        }

        await callTelegram("sendMessage", {
          chat_id: rcp.userId,
          parse_mode: "HTML",
          text:
            `✅ <b>Пардохти шумо тасдиқ шуд!</b>\n` +
            `💰 Баланс: <b>+${creditAmount.toFixed(2)} TJS</b>\n` +
            `🆔 Рақам: <code>${escapeHtml(targetId)}</code>`,
        });

        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Чек тасдиқ шуд ва баланс пур карда шуд",
        });
      } else {
        if (rcp.status === "approved") {
          await callTelegram("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "Ин чек аллакай тасдиқ шудааст",
            show_alert: true,
          });
          return res.status(200).json({ ok: true });
        }

        await rcpRef.update({
          status: "rejected",
          rejectedAt: now,
          rejectedBy: fromId,
          updatedAt: now,
        });

        if (rcp.topupId) {
          await db.ref(`topups/${rcp.topupId}`).update({
            status: "rejected",
            rejectedAt: now,
            updatedAt: now,
          });
        }

        if (rcp.userId) {
          await db.ref(`receipts/${rcp.userId}/${targetId}`).set({
            topupId: rcp.topupId || "",
            receiptNumber: targetId,
            amount,
            method: rcp.methodLabel || rcp.method || "Alif",
            approvedAt: null,
            rejectedAt: now,
            status: "rejected",
          });
        }

        if (chatId && messageId) {
          const baseCaption = String(cq.message?.caption || cq.message?.text || "").slice(0, 880);
          await callTelegram(isMedia ? "editMessageCaption" : "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            parse_mode: "HTML",
            [isMedia ? "caption" : "text"]:
              `${escapeHtml(baseCaption)}\n\n❌ <b>РАД ШУД</b>`,
            reply_markup: { inline_keyboard: [] },
          });
        }

        if (rcp.userId) {
          await callTelegram("sendMessage", {
            chat_id: rcp.userId,
            parse_mode: "HTML",
            text:
              `❌ <b>Чеки шумо рад карда шуд.</b>\n` +
              `🆔 Рақам: <code>${escapeHtml(targetId)}</code>\n` +
              `Агар савол дошта бошед, бо дастгирӣ тамос гиред: @parnetka`,
          });
        }

        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Чек рад карда шуд",
        });
      }

      return res.status(200).json({ ok: true });
    }

    if (action === "topup_no") {
      if (!isAuthorizedAdmin(adminChatId, msgChatId, fromId)) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Шумо иҷозати ин амалро надоред.",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }

      const topupRef = db.ref(`topups/${targetId}`);
      const snap = await topupRef.get();
      if (!snap.exists()) {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Дархост ёфт нашуд", show_alert: true });
        return res.status(200).json({ ok: true });
      }
      const topup = snap.val();
      if (topup.status === "approved") {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Аллакай тасдиқ шудааст", show_alert: true });
        return res.status(200).json({ ok: true });
      }

      await topupRef.update({ status: "rejected", rejectedAt: Date.now(), rejectedBy: fromId, updatedAt: Date.now() });
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Рад шуд" });

      if (chatId && messageId) {
        const isMedia = Boolean(cq.message?.photo || cq.message?.document);
        await callTelegram(isMedia ? "editMessageCaption" : "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          [isMedia ? "caption" : "text"]:
            `❌ <b>Пополнение рад шуд</b>\n🆔 ID: <code>${escapeHtml(targetId)}</code>`,
        });
      }

      if (topup.tgId) {
        await callTelegram("sendMessage", {
          chat_id: topup.tgId,
          text: "❌ Чек ё пардохти шумо тасдиқ нашуд. Агар савол дошта бошед, ба дастгирӣ муроҷиат кунед.",
        });
      }
      return res.status(200).json({ ok: true });
    }

    if (action === "topup_ok") {
      if (!isAuthorizedAdmin(adminChatId, msgChatId, fromId)) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Шумо иҷозати ин амалро надоред.",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }

      const topupRef = db.ref(`topups/${targetId}`);
      const snap = await topupRef.get();
      if (!snap.exists()) {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Дархост ёфт нашуд", show_alert: true });
        return res.status(200).json({ ok: true });
      }

      const topup = snap.val();
      if (!topup.tgId) {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Дархост корбар надорад", show_alert: true });
        return res.status(200).json({ ok: true });
      }
      if (topup.status === "cancelled") {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Корбар дархостро бекор кардааст — пул нагузашт",
          show_alert: true,
        });
        if (chatId && messageId) {
          const isMedia = Boolean(cq.message?.photo || cq.message?.document);
          await callTelegram(isMedia ? "editMessageCaption" : "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            parse_mode: "HTML",
            [isMedia ? "caption" : "text"]:
              `⛔ <b>Пул нагузашт (корбар Отмена кард)</b>\n🆔 ID: <code>${escapeHtml(targetId)}</code>`,
          });
        }
        if (topup.tgId) {
          await callTelegram("sendMessage", {
            chat_id: topup.tgId,
            text: "⛔ Дархости пардохт бекор шуда буд — пул ба балансатон нагузашт.",
          });
        }
        return res.status(200).json({ ok: true });
      }

      if (topup.status === "approved") {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Аллакай тасдиқ шудааст" });
        return res.status(200).json({ ok: true });
      }

      const claimTx = await topupRef.transaction((curr) => {
        if (!curr || curr.status === "approved" || curr.status === "cancelled") return;
        return {
          ...curr,
          status: "processing_approve",
          updatedAt: Date.now(),
        };
      });

      if (!claimTx.committed) {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Аллакай коркард шудааст" });
        return res.status(200).json({ ok: true });
      }

      const amount = roundMoney(topup.amount || 0);
      const limitsToAdd = Number(topup.limitsToAdd ?? Math.floor(amount));
      const userRef = db.ref(`users/${topup.tgId}`);
      const approvedAt = Date.now();

      const balTx = await userRef.transaction((curr) => {
        const base = curr || { tgId: String(topup.tgId), balanceTjs: 0, limits: 0, createdAt: approvedAt };
        return {
          ...base,
          balanceTjs: roundMoney(Number(base.balanceTjs || 0) + amount),
          limits: Number(base.limits || 0) + limitsToAdd,
          updatedAt: approvedAt,
        };
      });

      if (!balTx.committed) {
        await topupRef.update({ status: "pending", updatedAt: Date.now() });
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Хатои баланс, дубора пахш кунед", show_alert: true });
        return res.status(200).json({ ok: true });
      }

      const receiptNumber = topup.receiptNumber || `PP-${targetId}`;
      await topupRef.update({
        status: "approved",
        approvedAt,
        approvedBy: fromId,
        receiptNumber,
        updatedAt: approvedAt,
      });

      if (topup.tgId) {
        await db.ref(`receipts/${topup.tgId}/${receiptNumber}`).set({
          topupId: targetId,
          receiptNumber,
          amount,
          method: topup.methodLabel || topup.method || "Alif",
          approvedAt,
        });
      }

      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: `+${limitsToAdd} лимит зам шуд` });

      if (chatId && messageId) {
        const isMedia = Boolean(cq.message?.photo || cq.message?.document);
        await callTelegram(isMedia ? "editMessageCaption" : "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          [isMedia ? "caption" : "text"]:
            `✅ <b>Баланс тасдиқ шуд</b>\n👤 TG ID: <code>${escapeHtml(topup.tgId)}</code>\n💰 +${amount} TJS\n🎟 +${limitsToAdd} лимит`,
        });
      }

      if (topup.tgId) {
        await callTelegram("sendMessage", {
          chat_id: topup.tgId,
          parse_mode: "HTML",
          text:
            `✅ <b>Пулатон гузашт!</b>\n` +
            `💰 Баланс: <b>+${amount} TJS</b>\n` +
            `🎟 Лимит: <b>+${limitsToAdd}</b>`,
        });
      }
      return res.status(200).json({ ok: true });
    }

    // 3) Фармоишҳои лайк + авто-лайки рӯзонаи 200-лайкӣ
    const orderRef = db.ref(`orders/${targetId}`);
    const orderSnap = await orderRef.get();
    const order = orderSnap.exists() ? orderSnap.val() : null;

    if (!order) {
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Фармоиш ёфт нашуд", show_alert: true });
      return res.status(200).json({ ok: true });
    }

    if (action === "reject") {
      if (!isAuthorizedAdmin(adminChatId, msgChatId, fromId)) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Шумо иҷозати ин амалро надоред.",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }
      await orderRef.update({ status: "rejected", rejectedBy: fromId, updatedAt: Date.now() });
      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Рад шуд" });
      if (chatId && messageId) {
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `❌ <b>Рад карда шуд</b>\n🆔 ID: <code>${escapeHtml(order.id || targetId)}</code>\n🎮 UID: <code>${escapeHtml(order.uid)}</code>`,
        });
      }
      return res.status(200).json({ ok: true });
    }

    if (action === "approve") {
      if (!isAuthorizedAdmin(adminChatId, msgChatId, fromId)) {
        await callTelegram("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Шумо иҷозати ин амалро надоред.",
          show_alert: true,
        });
        return res.status(200).json({ ok: true });
      }

      if (order.status === "approved") {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Аллакай иҷро шудааст" });
        return res.status(200).json({ ok: true });
      }

      const fallbackPrice = getFallbackPriceTjs(order.likesCount);
      const priceMatch = String(order.price || "").match(/(\d+(?:\.\d+)?)/);
      const priceToDeduct = roundMoney(order.priceTjs ?? (priceMatch ? priceMatch[1] : fallbackPrice));

      let deducted = true;
      if (order.tgId) {
        const userRef = db.ref(`users/${order.tgId}`);
        const tx = await userRef.transaction((curr) => {
          if (!curr) return curr;
          const curBal = roundMoney(curr.balanceTjs || 0);
          if (curBal < priceToDeduct) return;
          return {
            ...curr,
            balanceTjs: roundMoney(curBal - priceToDeduct),
            updatedAt: Date.now(),
          };
        });
        deducted = Boolean(tx.committed);
      }

      if (!deducted) {
        await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Баланс нокифоя аст", show_alert: true });
        return res.status(200).json({ ok: true });
      }

      await callTelegram("answerCallbackQuery", { callback_query_id: cq.id, text: "Рӯзи 1 (200 лайк) фиристода мешавад..." });

      const rawLikes = Math.max(DAILY_LIKE_QUOTA, Number(order.likesCount || DAILY_LIKE_QUOTA));
      const daysTotal = Math.ceil(rawLikes / DAILY_LIKE_QUOTA);
      const totalLikes = daysTotal * DAILY_LIKE_QUOTA;
      const result = await sendLikesBatch(order, DAILY_LIKE_QUOTA);
      const status = result.ok ? "approved" : "failed";

      if (!result.ok && order.tgId) {
        const userRef = db.ref(`users/${order.tgId}`);
        await userRef.transaction((curr) => {
          if (!curr) return curr;
          return {
            ...curr,
            balanceTjs: roundMoney(Number(curr.balanceTjs || 0) + priceToDeduct),
            updatedAt: Date.now(),
          };
        });
      }

      const now = Date.now();
      const deliveredLikes = result.ok ? DAILY_LIKE_QUOTA : 0;
      const remainingLikes = Math.max(0, totalLikes - deliveredLikes);
      const daysDone = result.ok ? (remainingLikes === 0 ? daysTotal : 1) : 0;
      const daysLeft = Math.ceil(remainingLikes / DAILY_LIKE_QUOTA);
      const percent = Math.min(100, Math.round((deliveredLikes / totalLikes) * 1000) / 10);

      if (result.ok) {
        await db.ref(`autoLikes/${targetId}`).set({
          orderId: String(order.id || targetId),
          tgId: String(order.tgId || ""),
          uid: String(order.uid),
          server_name: String(order.server_name || "ru"),
          nickname: result.nickname || "",
          requestedLikes: rawLikes,
          totalLikes,
          deliveredLikes,
          remainingLikes,
          dailyQuota: DAILY_LIKE_QUOTA,
          daysTotal,
          daysDone,
          daysLeft,
          percent,
          status: remainingLikes > 0 ? "active" : "completed",
          createdAt: now,
          lastRunAt: now,
          nextRunAt: now + 24 * 60 * 60 * 1000,
        });
      }

      await orderRef.update({
        status,
        result,
        autoLike: result.ok ? { requestedLikes: rawLikes, totalLikes, deliveredLikes, remainingLikes, daysTotal, daysDone, daysLeft, percent } : null,
        updatedAt: now,
      });

      if (chatId && messageId) {
        const line = result.ok
          ? `✅ <b>Рӯзи 1 иҷро шуд</b>\n👤 ${escapeHtml(result.nickname || "—")}\n➕ +${result.likesGiven || DAILY_LIKE_QUOTA} (аз ${totalLikes}, ${daysTotal} рӯз)\n📊 ${result.likesBefore ?? "—"} → ${result.likesAfter ?? "—"}\n⏳ Боқӣ: ${daysLeft} рӯз (${percent}%)\n💸 -${priceToDeduct} TJS`
          : `⚠️ <b>Хато</b>: ${escapeHtml(result.message || "API ҷавоб надод")} (баланс баргардонида шуд)`;
        await callTelegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: "HTML",
          text: `🆔 <code>${escapeHtml(order.id || targetId)}</code> | UID: <code>${escapeHtml(order.uid)}</code>\n${line}`,
        });
      }

      if (order.tgId && result.ok) {
        await callTelegram("sendMessage", {
          chat_id: order.tgId,
          parse_mode: "HTML",
          text:
            `⚡ <b>Авто-лайк оғоз шуд (рӯзи ${daysDone}/${daysTotal})</b>\n` +
            `🆔 UID: <code>${escapeHtml(order.uid)}</code>\n` +
            `👤 Номи аккаунт: <b>${escapeHtml(result.nickname || "—")}</b>\n` +
            `📊 Пеш аз лайк: <b>${result.likesBefore ?? "—"}</b>\n` +
            `✅ Имрӯз рафт: <b>+${result.likesGiven || DAILY_LIKE_QUOTA}</b>\n` +
            `📈 Ҳозира шуд: <b>${result.likesAfter ?? "—"}</b>\n` +
            `📦 Ҷамъ: <b>${deliveredLikes} / ${totalLikes}</b> (${percent}%)\n` +
            `⏳ Рӯзҳои боқимонда: <b>${daysLeft} рӯз</b>`,
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("webhook error:", err);
    return res.status(200).json({ ok: false, error: err.message });
  }
}
