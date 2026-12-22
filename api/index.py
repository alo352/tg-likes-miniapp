from __future__ import annotations

import hashlib
import os
import secrets
import time
from typing import Any, Dict, Optional

from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field

app = FastAPI(title="FF LIKE SHOP Pro Dashboard")

# In-memory demo stores (replace with Redis/PostgreSQL in production)
USERS: Dict[str, Dict[str, Any]] = {}
TOKENS: Dict[str, str] = {}
TOPUP_ORDERS: Dict[str, Dict[str, Any]] = {}

BOT_USERNAME = os.getenv("BOT_USERNAME", "parnetka")
DC_CARD = os.getenv("DC_CARD", "9762000208700509")
VISA_CARD = os.getenv("VISA_CARD", "4200 0000 0000 0000")


class LoginRequest(BaseModel):
    email: str
    password: str
    initData: str = ""


class TopupRequest(BaseModel):
    token: str = ""
    method: str = "dc"
    amount_tjs: float = Field(ge=10)
    code: str
    tg_user_id: Optional[int] = None
    tg_username: Optional[str] = None


class OrderRequest(BaseModel):
    uid: str
    pack: int
    initData: str = ""


def _hash_password(password: str) -> str:
    return hashlib.sha256(password.encode("utf-8")).hexdigest()


def _get_email_from_auth(authorization: Optional[str], fallback_token: str = "") -> Optional[str]:
    token = ""
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization.split(" ", 1)[1].strip()
    elif fallback_token:
        token = fallback_token.strip()
    return TOKENS.get(token)


DASHBOARD_HTML = r"""<!DOCTYPE html>
<html lang="tg">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>FF LIKE SHOP — Pro Dashboard</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    :root {
      --bg: #070911;
      --surface: rgba(16, 21, 36, 0.86);
      --surface-2: rgba(25, 33, 56, 0.82);
      --text: #f5f7ff;
      --muted: #9aa6c7;
      --cyan: #00e5ff;
      --violet: #9b5cff;
      --pink: #ff3b9a;
      --emerald: #10b981;
      --amber: #ffb020;
      --danger: #ff4d6d;
      --line: rgba(255, 255, 255, 0.12);
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    body {
      margin: 0; min-height: 100vh; padding: 16px 14px 40px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, sans-serif;
      color: var(--text); background: var(--bg); overflow-x: hidden; position: relative;
    }
    .aurora {
      position: fixed; inset: -25%; z-index: -2;
      background:
        radial-gradient(circle at 18% 22%, rgba(0, 229, 255, 0.24), transparent 38%),
        radial-gradient(circle at 82% 18%, rgba(155, 92, 255, 0.28), transparent 42%),
        radial-gradient(circle at 70% 82%, rgba(255, 59, 154, 0.22), transparent 44%),
        radial-gradient(circle at 25% 80%, rgba(16, 185, 129, 0.16), transparent 40%);
      filter: blur(26px); animation: auroraDrift 14s ease-in-out infinite alternate;
    }
    .grid-overlay {
      position: fixed; inset: 0; z-index: -1; pointer-events: none;
      background-image:
        linear-gradient(to right, rgba(255,255,255,0.035) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(255,255,255,0.035) 1px, transparent 1px);
      background-size: 28px 28px;
      mask-image: radial-gradient(circle at 50% 25%, #000 35%, transparent 88%);
    }
    @keyframes auroraDrift {
      0% { transform: translate3d(-2%, -2%, 0) scale(1) rotate(0deg); }
      50% { transform: translate3d(3%, 2%, 0) scale(1.06) rotate(4deg); }
      100% { transform: translate3d(-1%, 4%, 0) scale(1.03) rotate(-3deg); }
    }
    .wrap { max-width: 540px; margin: 0 auto; }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 12px; }
    .brand { display: flex; align-items: center; gap: 10px; }
    .logo-orb {
      width: 42px; height: 42px; border-radius: 14px; display: grid; place-items: center; font-size: 20px;
      background: linear-gradient(135deg, var(--cyan), var(--violet), var(--pink));
      background-size: 220% 220%; animation: gradShift 5s ease infinite;
    }
    .title {
      font-size: 18px; font-weight: 800;
      background: linear-gradient(90deg, #ffffff, #8be9fd, #e0aaff);
      -webkit-background-clip: text; -webkit-text-fill-color: transparent;
    }
    .sub { font-size: 11px; color: var(--muted); }
    .top-right { display: flex; align-items: center; gap: 8px; }
    .balance-chip {
      font-size: 12px; font-weight: 800; padding: 7px 12px; border-radius: 999px;
      background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(16, 185, 129, 0.42);
      color: #34d399; white-space: nowrap; cursor: pointer;
    }
    .btn-logout {
      font-size: 11.5px; font-weight: 700; padding: 7px 10px; border-radius: 999px;
      border: 1px solid var(--line); background: var(--surface); color: var(--muted); cursor: pointer;
    }
    .user-bar {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      padding: 9px 13px; border-radius: 14px; background: var(--surface); border: 1px solid var(--line);
      font-size: 12px; color: var(--muted); margin-bottom: 12px;
    }
    .user-bar strong { color: var(--text); }
    .menu-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; margin-bottom: 14px; }
    .menu-btn {
      display: flex; align-items: center; gap: 9px; padding: 12px 13px; border-radius: 15px;
      border: 1px solid var(--line); background: var(--surface); color: var(--text);
      font-size: 13.5px; font-weight: 800; cursor: pointer; text-align: left;
    }
    .menu-btn.active {
      border-color: var(--cyan);
      background: linear-gradient(135deg, rgba(0, 229, 255, 0.18), rgba(155, 92, 255, 0.18));
      color: #ffffff;
    }
    .card {
      position: relative; background: var(--surface); border: 1px solid var(--line);
      border-radius: 20px; padding: 16px; margin-bottom: 14px; backdrop-filter: blur(18px);
    }
    .card-heading { font-size: 16px; font-weight: 800; margin: 0 0 4px; }
    .card-sub { font-size: 12.5px; color: var(--muted); margin: 0 0 14px; line-height: 1.48; }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 7px; }
    input, select {
      width: 100%; padding: 13px 14px; border-radius: 14px; border: 1px solid var(--line);
      background: var(--surface-2); color: var(--text); font-size: 15px; margin-bottom: 13px; outline: none;
    }
    .btn {
      width: 100%; padding: 14px 16px; border: 0; border-radius: 15px; font-size: 15px; font-weight: 800;
      color: #070911; cursor: pointer; text-decoration: none; display: block; text-align: center;
      background: linear-gradient(120deg, var(--cyan), var(--violet), var(--pink), var(--cyan));
      background-size: 260% 260%; animation: gradShift 6s ease infinite;
    }
    .btn-pay { background: linear-gradient(120deg, var(--emerald), var(--cyan), #38bdf8); margin-top: 6px; }
    .btn-ghost {
      width: 100%; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line);
      background: var(--surface-2); color: var(--text); font-size: 13.5px; font-weight: 700;
      cursor: pointer; margin-top: 8px; text-decoration: none; display: block; text-align: center;
    }
    .btn-copy {
      padding: 6px 11px; border-radius: 10px; border: 1px solid rgba(0, 229, 255, 0.35);
      background: rgba(0, 229, 255, 0.14); color: var(--cyan); font-size: 12px; font-weight: 700; cursor: pointer;
    }
    @keyframes gradShift {
      0% { background-position: 0% 50%; }
      50% { background-position: 100% 50%; }
      100% { background-position: 0% 50%; }
    }
    .method-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 13px; }
    .method-btn {
      padding: 12px; border-radius: 14px; border: 1px solid var(--line);
      background: var(--surface-2); color: var(--text); font-size: 14px; font-weight: 800; cursor: pointer; text-align: left;
    }
    .method-btn.active { border-color: var(--emerald); background: rgba(16, 185, 129, 0.15); }
    .method-sub { display: block; font-size: 11px; color: var(--muted); font-weight: 500; margin-top: 3px; }
    .quick-amounts { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px; }
    .amt-btn {
      padding: 9px 6px; border-radius: 12px; border: 1px solid var(--line);
      background: var(--surface-2); color: var(--text); font-size: 13px; font-weight: 700; cursor: pointer;
    }
    .amt-btn.active { border-color: var(--cyan); background: rgba(0, 229, 255, 0.15); color: var(--cyan); }
    .pay-row {
      display: flex; justify-content: space-between; align-items: center; gap: 10px;
      padding: 12px 14px; border-radius: 14px; background: var(--surface-2); border: 1px solid var(--line);
      margin-bottom: 10px; font-size: 13.5px;
    }
    .pay-row strong { word-break: break-all; text-align: right; color: var(--cyan); }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .metric { background: var(--surface-2); border: 1px solid var(--line); border-radius: 15px; padding: 12px; }
    .metric .k { font-size: 11px; color: var(--muted); }
    .metric .v { font-size: 16px; font-weight: 800; margin-top: 4px; }
    .msg {
      margin-top: 12px; padding: 10px 12px; border-radius: 12px;
      background: rgba(255, 255, 255, 0.04); font-size: 13px; color: var(--muted); line-height: 1.5;
    }
    .rule-list { margin: 0; padding-left: 18px; color: var(--muted); font-size: 13.5px; line-height: 1.7; }
    .amoled-overlay {
      position: fixed; inset: 0; z-index: 999; background: #000;
      display: flex; align-items: center; justify-content: center; padding: 20px;
    }
    .amoled-box {
      width: 100%; max-width: 420px; text-align: center; padding: 28px 20px; border-radius: 26px;
      background: #07090f; border: 1px solid rgba(0, 229, 255, 0.28);
    }
    .amoled-meta {
      text-align: left; padding: 12px 14px; border-radius: 15px;
      background: rgba(255, 255, 255, 0.04); font-size: 13px; margin: 14px 0 16px;
    }
    .amoled-meta div { display: flex; justify-content: space-between; margin-bottom: 6px; }
    .amoled-meta span { color: var(--muted); }
    .amoled-meta strong { color: var(--cyan); }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="aurora"></div>
  <div class="grid-overlay"></div>
  <div class="wrap">
    <div class="top">
      <div class="brand">
        <div class="logo-orb">⚡</div>
        <div><div class="title">FF LIKE SHOP</div><div class="sub">Pro Dashboard</div></div>
      </div>
      <div class="top-right hidden" id="authTopActions">
        <div class="balance-chip" id="balanceChip" onclick="refreshBalance()">Баланс: 0.00 с.</div>
        <button type="button" class="btn-logout" onclick="logoutAccount()">Баромад</button>
      </div>
    </div>

    <div id="authScreen">
      <div class="card">
        <h2 class="card-heading">Воридшавӣ ба ҳисоб</h2>
        <p class="card-sub">Email ва пароли худро ворид кунед.</p>
        <label for="authEmail">Email</label>
        <input id="authEmail" type="email" placeholder="example@mail.com" />
        <label for="authPassword">Парол</label>
        <input id="authPassword" type="password" placeholder="••••••••" />
        <button type="button" class="btn" id="loginBtn" onclick="loginAccount()">Ворид шудан</button>
        <div class="msg" id="authMsg">Ҳисоби шумо дар сервер нигоҳ дошта мешавад.</div>
      </div>
    </div>

    <div id="dashboardScreen" class="hidden">
      <div class="user-bar">
        <span>Ҳисоб: <strong id="activeEmail">—</strong></span>
        <span id="tgIdLabel">ID: —</span>
      </div>

      <div class="menu-grid" id="menuGrid">
        <button type="button" class="menu-btn active" data-sec="send_like" onclick="openSection('send_like')">🔥 Задани лайк</button>
        <button type="button" class="menu-btn" data-sec="vip_like" onclick="openSection('vip_like')">👑 VIP LIKE</button>
        <button type="button" class="menu-btn" data-sec="topup" onclick="openSection('topup')">💰 Пур кардан</button>
        <button type="button" class="menu-btn" data-sec="balance" onclick="openSection('balance')">💳 Баланси ман</button>
        <button type="button" class="menu-btn" data-sec="profile" onclick="openSection('profile')">👤 Профили ман</button>
        <button type="button" class="menu-btn" data-sec="diamonds" onclick="openSection('diamonds')">💎 Алмаз</button>
        <button type="button" class="menu-btn" data-sec="rules" onclick="openSection('rules')">📜 Қонунҳо</button>
        <button type="button" class="menu-btn" data-sec="support" onclick="openSection('support')">🎧 Support</button>
      </div>

      <div id="sec_send_like" class="section">
        <div class="card">
          <h3 class="card-heading">🔥 Задани лайк</h3>
          <label for="uidInput">Player UID</label>
          <input id="uidInput" type="text" inputmode="numeric" placeholder="Масалан: 2857329577" />
          <label for="packSelect">Баста</label>
          <select id="packSelect">
            <option value="200">200 лайк — 2.00 с.</option>
            <option value="600">600 лайк — 5.70 с.</option>
            <option value="1000">1000 лайк — 9.50 с.</option>
            <option value="5000">5000 лайк — 29.47 с.</option>
          </select>
          <button type="button" class="btn" id="sendBtn" onclick="submitOrder()">Фиристодани дархост</button>
          <div class="msg" id="resMsg">UID-ро ворид кунед.</div>
        </div>
      </div>

      <div id="sec_vip_like" class="section hidden">
        <div class="card">
          <h3 class="card-heading">👑 VIP LIKE</h3>
          <p class="card-sub">VIP 600–1200 лайк/рӯз ва Авто-лайк.</p>
          <a class="btn" href="https://t.me/__BOT_USERNAME__" target="_blank" rel="noopener">Кушодани VIP дар бот</a>
        </div>
      </div>

      <div id="sec_topup" class="section hidden">
        <div class="card">
          <h3 class="card-heading">💰 Пур кардани баланс ва лимит</h3>
          <p class="card-sub">Ҳадди ақал: 10.00 с. Чекро бо рақами <strong>Ордер</strong> дар шарҳ ба чати бот фиристед.</p>
          <div class="method-grid" id="methodGrid">
            <button type="button" class="method-btn active" data-method="dc" onclick="selectMethod(this)">DC Sity<span class="method-sub">TJS</span></button>
            <button type="button" class="method-btn" data-method="visa" onclick="selectMethod(this)">Visa<span class="method-sub">TJS</span></button>
          </div>
          <div class="pay-row">
            <span>Корт</span>
            <strong id="payCardNumber">__DC_CARD__</strong>
            <button type="button" class="btn-copy" onclick="copyText('payCardNumber')">Нусха</button>
          </div>
          <div class="quick-amounts">
            <button type="button" class="amt-btn active" onclick="setAmount(10, this)">10 с.</button>
            <button type="button" class="amt-btn" onclick="setAmount(20, this)">20 с.</button>
            <button type="button" class="amt-btn" onclick="setAmount(50, this)">50 с.</button>
            <button type="button" class="amt-btn" onclick="setAmount(100, this)">100 с.</button>
          </div>
          <input id="topupInput" type="number" min="10" step="0.5" value="10" oninput="refreshOrderCode()" />
          <div class="pay-row">
            <span>Ордер</span>
            <strong id="payOrderCode">ORD-1035-WEB</strong>
            <button type="button" class="btn-copy" onclick="copyText('payOrderCode')">Нусха</button>
          </div>
          <button type="button" class="btn btn-pay" onclick="confirmTopup()">✓ Пардохт кардам</button>
          <div class="msg" id="payHint">Ҳангоми пардохт Ордер-ро дар шарҳ нависед.</div>
        </div>
      </div>

      <div id="sec_balance" class="section hidden">
        <div class="card">
          <h3 class="card-heading">💳 Баланси ман</h3>
          <div class="grid"><div class="metric"><div class="k">Баланс</div><div class="v" id="balViewAmount">0.00 с.</div></div></div>
          <button type="button" class="btn btn-pay" style="margin-top:12px;" onclick="refreshBalance()">Навсозӣ</button>
        </div>
      </div>

      <div id="sec_profile" class="section hidden">
        <div class="card">
          <h3 class="card-heading">👤 Профили ман</h3>
          <div class="pay-row"><span>Email</span><strong id="profEmail">—</strong></div>
          <div class="pay-row"><span>Баланс</span><strong id="profBalance">0.00 с.</strong></div>
        </div>
      </div>

      <div id="sec_diamonds" class="section hidden">
        <div class="card">
          <h3 class="card-heading">💎 Алмаз</h3>
          <p class="card-sub">Фармоиши алмаз тавассути бот.</p>
          <a class="btn" href="https://t.me/__BOT_USERNAME__" target="_blank" rel="noopener">Кушодани Алмаз дар бот</a>
        </div>
      </div>

      <div id="sec_rules" class="section hidden">
        <div class="card">
          <h3 class="card-heading">📜 Қонунҳо</h3>
          <ol class="rule-list">
            <li>UID-ро бодиққат санҷед.</li>
            <li>Чекро бо Ордер ба чати бот фиристед.</li>
          </ol>
        </div>
      </div>

      <div id="sec_support" class="section hidden">
        <div class="card">
          <h3 class="card-heading">🎧 Support</h3>
          <a class="btn btn-pay" href="https://t.me/__BOT_USERNAME__" target="_blank" rel="noopener">Навиштан ба Support</a>
        </div>
      </div>
    </div>
  </div>

  <div id="amoledPending" class="amoled-overlay hidden">
    <div class="amoled-box">
      <div style="font-size:34px;">⏳</div>
      <h3 style="margin:10px 0 6px;">Дархост сабт шуд!</h3>
      <div class="amoled-meta">
        <div><span>Ордер:</span><strong id="pendingOrder">—</strong></div>
        <div><span>Усул:</span><strong id="pendingMethod">DC Sity</strong></div>
        <div><span>Корт:</span><strong id="pendingCard">—</strong></div>
        <div><span>Маблағ:</span><strong id="pendingAmount">10.00 с.</strong></div>
      </div>
      <a class="btn btn-pay" id="openBotLink" href="https://t.me/__BOT_USERNAME__" target="_blank" rel="noopener">Фиристодани чек дар бот</a>
      <button type="button" class="btn-ghost" onclick="closeAmoled()">Бозгашт</button>
    </div>
  </div>

  <script>
    const PAYMENT_METHODS = {
      dc:   { label: "DC Sity", card: "__DC_CARD__" },
      visa: { label: "Visa",    card: "__VISA_CARD__" }
    };
    const BOT_USERNAME = "__BOT_USERNAME__";
    const AUTH_KEY = "ff_shop_auth_py_v1";
    let currentMethod = "dc";
    const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
    const tgUser = tg && tg.initDataUnsafe ? tg.initDataUnsafe.user : null;

    function loadSession() {
      try { return JSON.parse(localStorage.getItem(AUTH_KEY) || "null"); } catch (_) { return null; }
    }
    function saveSession(s) {
      try { localStorage.setItem(AUTH_KEY, JSON.stringify(s)); } catch (_) {}
    }
    function renderAuthState() {
      const s = loadSession();
      const loggedIn = Boolean(s && s.email);
      document.getElementById("authScreen").classList.toggle("hidden", loggedIn);
      document.getElementById("dashboardScreen").classList.toggle("hidden", !loggedIn);
      document.getElementById("authTopActions").classList.toggle("hidden", !loggedIn);
      if (loggedIn) {
        const bal = Number(s.balance || 0).toFixed(2) + " с.";
        document.getElementById("activeEmail").textContent = s.email;
        document.getElementById("balanceChip").textContent = "Баланс: " + bal;
        document.getElementById("balViewAmount").textContent = bal;
        document.getElementById("profEmail").textContent = s.email;
        document.getElementById("profBalance").textContent = bal;
      }
    }
    function openSection(secId) {
      document.querySelectorAll("#menuGrid .menu-btn").forEach(b => b.classList.toggle("active", b.dataset.sec === secId));
      document.querySelectorAll("#dashboardScreen .section").forEach(s => s.classList.toggle("hidden", s.id !== "sec_" + secId));
      if (secId === "topup") refreshOrderCode();
      if (secId === "balance" || secId === "profile") refreshBalance();
    }
    async function loginAccount() {
      const email = document.getElementById("authEmail").value.trim().toLowerCase();
      const password = document.getElementById("authPassword").value.trim();
      const res = await fetch("/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, initData: tg ? tg.initData : "" })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        document.getElementById("authMsg").textContent = data.detail || "Хатои воридшавӣ.";
        return;
      }
      saveSession({ email: data.email, token: data.token, balance: data.balance });
      renderAuthState();
    }
    function logoutAccount() {
      try { localStorage.removeItem(AUTH_KEY); } catch (_) {}
      renderAuthState();
    }
    async function refreshBalance() {
      const s = loadSession();
      if (!s || !s.token) return;
      const res = await fetch("/api/balance", { headers: { Authorization: "Bearer " + s.token } });
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok) { s.balance = data.balance; saveSession(s); renderAuthState(); }
    }
    function selectMethod(btn) {
      document.querySelectorAll("#methodGrid .method-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      currentMethod = btn.dataset.method;
      document.getElementById("payCardNumber").textContent = PAYMENT_METHODS[currentMethod].card;
      refreshOrderCode();
    }
    function setAmount(v, btn) {
      document.querySelectorAll(".amt-btn").forEach(b => b.classList.remove("active"));
      if (btn) btn.classList.add("active");
      document.getElementById("topupInput").value = v;
      refreshOrderCode();
    }
    function refreshOrderCode() {
      const amt = Math.max(0, Math.round(parseFloat(document.getElementById("topupInput").value) || 0));
      const tgPart = tgUser && tgUser.id ? String(tgUser.id) : "WEB";
      const code = "ORD-" + (amt * 100 + 35) + "-" + tgPart;
      document.getElementById("payOrderCode").textContent = code;
      return code;
    }
    async function copyText(id) {
      try { await navigator.clipboard.writeText(document.getElementById(id).textContent.trim()); } catch (_) {}
    }
    async function confirmTopup() {
      const s = loadSession();
      const amount = parseFloat(document.getElementById("topupInput").value);
      if (!Number.isFinite(amount) || amount < 10) return;
      const cfg = PAYMENT_METHODS[currentMethod];
      const code = refreshOrderCode();
      await fetch("/api/topup/request", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: s ? s.token : "", method: currentMethod, amount_tjs: amount, code,
          tg_user_id: tgUser ? tgUser.id : null, tg_username: tgUser ? tgUser.username : null
        })
      }).catch(() => {});
      document.getElementById("pendingOrder").textContent = code;
      document.getElementById("pendingMethod").textContent = cfg.label;
      document.getElementById("pendingCard").textContent = cfg.card;
      document.getElementById("pendingAmount").textContent = amount.toFixed(2) + " с.";
      document.getElementById("openBotLink").href = "https://t.me/" + BOT_USERNAME + "?start=topup_" + encodeURIComponent(code);
      document.getElementById("amoledPending").classList.remove("hidden");
    }
    function closeAmoled() { document.getElementById("amoledPending").classList.add("hidden"); }
    async function submitOrder() {
      const uid = document.getElementById("uidInput").value.trim();
      const pack = Number(document.getElementById("packSelect").value);
      const res = await fetch("/api/order", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid, pack, initData: tg ? tg.initData : "" })
      });
      const data = await res.json();
      document.getElementById("resMsg").textContent = data.message || data.detail || "Анҷом шуд.";
    }
    refreshOrderCode();
    renderAuthState();
    refreshBalance();
  </script>
</body>
</html>
"""


@app.get("/", response_class=HTMLResponse)
def dashboard() -> HTMLResponse:
    html = (
        DASHBOARD_HTML.replace("__BOT_USERNAME__", BOT_USERNAME)
        .replace("__DC_CARD__", DC_CARD)
        .replace("__VISA_CARD__", VISA_CARD)
    )
    return HTMLResponse(content=html)


@app.post("/api/auth/login")
def login(req: LoginRequest) -> Dict[str, Any]:
    email = req.email.strip().lower()
    if "@" not in email or len(req.password.strip()) < 4:
        raise HTTPException(status_code=400, detail="Email ё парол нодуруст аст.")
    pw_hash = _hash_password(req.password.strip())
    user = USERS.get(email)
    if user is None:
        user = {"email": email, "password_hash": pw_hash, "balance": 0.0}
        USERS[email] = user
    elif user["password_hash"] != pw_hash:
        raise HTTPException(status_code=401, detail="Парол нодуруст аст.")
    token = secrets.token_urlsafe(24)
    TOKENS[token] = email
    return {"ok": True, "email": email, "token": token, "balance": user["balance"]}


@app.get("/api/balance")
def get_balance(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    email = _get_email_from_auth(authorization)
    if not email or email not in USERS:
        raise HTTPException(status_code=401, detail="Unauthorized")
    return {"ok": True, "email": email, "balance": USERS[email]["balance"]}


@app.post("/api/topup/request")
def topup_request(req: TopupRequest) -> Dict[str, Any]:
    email = _get_email_from_auth(None, req.token) or "guest"
    TOPUP_ORDERS[req.code] = {
        "email": email,
        "method": req.method,
        "amount_tjs": req.amount_tjs,
        "tg_user_id": req.tg_user_id,
        "tg_username": req.tg_username,
        "status": "pending",
        "created_at": int(time.time()),
    }
    return {"ok": True, "code": req.code, "status": "pending"}


@app.post("/api/order")
def create_order(req: OrderRequest) -> Dict[str, Any]:
    if not req.uid.isdigit() or not (5 <= len(req.uid) <= 15):
        raise HTTPException(status_code=400, detail="UID нодуруст аст.")
    return {
        "ok": True,
        "uid": req.uid,
        "pack": req.pack,
        "message": f"Дархости {req.pack} лайк барои UID {req.uid} сабт шуд.",
    }
