from __future__ import annotations

import hashlib
import json
import math
import os
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

try:
    import redis  # type: ignore
except ImportError:
    redis = None

app = FastAPI(title="FF LIKE SHOP API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Fallback in-memory stores (used only if REDIS_URL is missing or redis package is not installed)
_MEM_USERS: Dict[str, Dict[str, Any]] = {}
_MEM_TOKENS: Dict[str, str] = {}
_MEM_TOPUPS: Dict[str, Dict[str, Any]] = {}

# Environment variables (from Vercel)
LIKE_API_URL = (os.getenv("LIKE_API_URL") or os.getenv("LIKES_API_URL") or "").strip()
LIKE_API_KEY = (os.getenv("LIKE_API_KEY") or os.getenv("LIKES_API_KEY") or "").strip()
PROXY_URL = os.getenv("PROXY_URL", "").strip()

REDIS_URL = (os.getenv("REDIS_URL") or "").strip()
BOT_TOKEN = (os.getenv("BOT_TOKEN") or "").strip()
ALERT_CHAT_ID = (os.getenv("ALERT_CHAT_ID") or "").strip()
ADMIN_KEY = (os.getenv("ADMIN_KEY") or "").strip()

# Units per request at provider (default: 100 likes per call)
PROVIDER_UNIT_LIKES = max(1, int(os.getenv("PROVIDER_UNIT_LIKES", "100")))
REQUEST_DELAY_SEC = max(0.0, float(os.getenv("LIKE_REQUEST_DELAY_SEC", "1.0")))

PACK_PRICES: Dict[int, float] = {
    200: 2.00,
    400: 3.80,
    600: 5.70,
    800: 7.60,
    1000: 9.50,
    1400: 13.30,
    2000: 19.00,
    3000: 25.40,
    5000: 29.47,
    6600: 38.91,
    10000: 58.95,
    13400: 78.99,
    20000: 117.90,
    24000: 141.47,
    30000: 176.84,
    40000: 235.79,
}

# --- Redis Helpers ---
_redis_client = None


def _get_redis():
    global _redis_client
    if not REDIS_URL or redis is None:
        return None
    if _redis_client is None:
        _redis_client = redis.from_url(REDIS_URL, decode_responses=True)
    return _redis_client


def _get_user(email: str) -> Optional[Dict[str, Any]]:
    r = _get_redis()
    if r is not None:
        raw = r.get(f"user:{email}")
        return json.loads(raw) if raw else None
    return _MEM_USERS.get(email)


def _save_user(email: str, data: Dict[str, Any]) -> None:
    r = _get_redis()
    if r is not None:
        r.set(f"user:{email}", json.dumps(data, ensure_ascii=False))
    else:
        _MEM_USERS[email] = data


def _save_token(token: str, email: str) -> None:
    r = _get_redis()
    if r is not None:
        # 30 days TTL
        r.setex(f"token:{token}", 30 * 24 * 3600, email)
    else:
        _MEM_TOKENS[token] = email


def _get_email_by_token(token: str) -> Optional[str]:
    if not token:
        return None
    r = _get_redis()
    if r is not None:
        return r.get(f"token:{token}")
    return _MEM_TOKENS.get(token)


def _save_topup(code: str, data: Dict[str, Any]) -> None:
    r = _get_redis()
    if r is not None:
        r.set(f"topup:{code}", json.dumps(data, ensure_ascii=False))
    else:
        _MEM_TOPUPS[code] = data


def _get_topup(code: str) -> Optional[Dict[str, Any]]:
    r = _get_redis()
    if r is not None:
        raw = r.get(f"topup:{code}")
        return json.loads(raw) if raw else None
    return _MEM_TOPUPS.get(code)


# --- Telegram Notification Helper ---
def _send_telegram_admin_alert(order: Dict[str, Any]) -> bool:
    if not BOT_TOKEN or not ALERT_CHAT_ID:
        return False

    code = order.get("code", "—")
    email = order.get("email", "guest")
    method = str(order.get("method", "dc")).upper()
    amount = float(order.get("amount_tjs", 0))
    tg_id = order.get("tg_user_id") or "—"
    tg_user = f"@{order['tg_username']}" if order.get("tg_username") else "—"

    text = (
        "💰 <b>Дархости нави пуркунии баланс</b>

"
        f"🧾 Код: <code>{code}</code>
"
        f"📧 Ҳисоб: <code>{email}</code>
"
        f"💳 Усул: <b>{method}</b>
"
        f"💵 Маблағ: <b>{amount:.2f} с.</b>
"
        f"👤 Telegram: {tg_user} (ID: <code>{tg_id}</code>)
"
        "⏳ Ҳолат: <b>Интизори тасдиқ</b>"
    )

    reply_markup = {
        "inline_keyboard": [
            [
                {"text": "✅ Тасдиқ кардан", "callback_data": f"topup_ok:{code}"},
                {"text": "❌ Рад кардан", "callback_data": f"topup_no:{code}"},
            ]
        ]
    }

    url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    payload = json.dumps(
        {
            "chat_id": ALERT_CHAT_ID,
            "text": text,
            "parse_mode": "HTML",
            "reply_markup": reply_markup,
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


# --- Models ---
class LoginRequest(BaseModel):
    email: str
    password: str
    initData: str = ""


class TopupRequest(BaseModel):
    token: str = ""
    method: str = "dc"
    amount_tjs: float = Field(ge=1)
    code: str
    tg_user_id: Optional[int] = None
    tg_username: Optional[str] = None


class AdminTopupAction(BaseModel):
    code: str
    action: str  # "approve" or "reject"
    admin_key: str = ""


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
    return _get_email_by_token(token)


# --- Free Fire Likes Provider ---
def _call_like_provider_once(uid: str) -> Dict[str, Any]:
    if not LIKE_API_URL:
        raise HTTPException(
            status_code=503,
            detail="LIKE_API_URL / LIKES_API_URL танзим нашудааст; API-и лайкҳо пайваст нест.",
        )

    base_url = LIKE_API_URL.rstrip("?")
    query = urllib.parse.urlencode({"key": LIKE_API_KEY, "uid": uid})
    if "key=" in base_url or "uid=" in base_url:
        full_url = base_url
    else:
        sep = "&" if "?" in base_url else "?"
        full_url = f"{base_url}{sep}{query}"

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) "
            "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
        ),
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
    }

    req = urllib.request.Request(full_url, headers=headers, method="GET")

    try:
        if PROXY_URL:
            proxy_handler = urllib.request.ProxyHandler({"http": PROXY_URL, "https": PROXY_URL})
            opener = urllib.request.build_opener(proxy_handler)
            with opener.open(req, timeout=25) as resp:
                raw = resp.read().decode("utf-8", errors="ignore")
        else:
            with urllib.request.urlopen(req, timeout=25) as resp:
                raw = resp.read().decode("utf-8", errors="ignore")

        return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="ignore")
        raise HTTPException(
            status_code=502,
            detail=f"Хатои провайдери лайк ({exc.code}): {body[:200]}",
        )
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Пайвастшавӣ ба API-и лайк нашуд: {exc}",
        )


def _run_batch_likes(uid: str, pack: int) -> Dict[str, Any]:
    calls_needed = max(1, math.ceil(pack / PROVIDER_UNIT_LIKES))
    total_given = 0
    first_before: Optional[int] = None
    last_after: Optional[int] = None
    player_name = f"UID {uid}"
    region: Optional[str] = None
    messages: List[str] = []

    for idx in range(calls_needed):
        if idx > 0 and REQUEST_DELAY_SEC > 0:
            time.sleep(REQUEST_DELAY_SEC)

        res = _call_like_provider_once(uid)

        given = int(
            res.get("likes_given")
            or res.get("LikesGivenByAPI")
            or res.get("added")
            or 0
        )
        total_given += given

        before_val = res.get("likes_before")
        if before_val is None:
            before_val = res.get("LikesbeforeCommand")
        after_val = res.get("likes_after")
        if after_val is None:
            after_val = res.get("LikesafterCommand")

        if before_val is not None:
            try:
                b_int = int(before_val)
                if first_before is None:
                    first_before = b_int
            except (TypeError, ValueError):
                pass

        if after_val is not None:
            try:
                last_after = int(after_val)
            except (TypeError, ValueError):
                pass

        name_val = res.get("player_name") or res.get("PlayerNickname") or res.get("nickname")
        if name_val:
            player_name = str(name_val)

        reg_val = res.get("region") or res.get("Region")
        if reg_val:
            region = str(reg_val)

        msg_val = res.get("message")
        if msg_val:
            messages.append(f"#{idx + 1}: {msg_val}")

    return {
        "calls_made": calls_needed,
        "player_name": player_name,
        "region": region,
        "likes_before": first_before,
        "likes_after": last_after,
        "likes_given": total_given,
        "messages": messages,
    }


# --- Endpoints ---
@app.get("/api/health")
def health() -> Dict[str, Any]:
    return {
        "ok": True,
        "redis_connected": _get_redis() is not None,
        "like_api_configured": bool(LIKE_API_URL),
        "telegram_alerts_configured": bool(BOT_TOKEN and ALERT_CHAT_ID),
    }


@app.post("/api/auth/login")
def login(req: LoginRequest) -> Dict[str, Any]:
    email = req.email.strip().lower()
    if "@" not in email or len(req.password.strip()) < 4:
        raise HTTPException(status_code=400, detail="Email ё парол нодуруст аст.")
    pw_hash = _hash_password(req.password.strip())
    user = _get_user(email)
    if user is None:
        user = {"email": email, "password_hash": pw_hash, "balance": 0.0}
        _save_user(email, user)
    elif user["password_hash"] != pw_hash:
        raise HTTPException(status_code=401, detail="Парол нодуруст аст.")
    token = secrets.token_urlsafe(24)
    _save_token(token, email)
    return {"ok": True, "email": email, "token": token, "balance": float(user.get("balance", 0.0))}


@app.get("/api/balance")
def get_balance(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    email = _get_email_from_auth(authorization)
    if not email:
        raise HTTPException(status_code=401, detail="Unauthorized")
    user = _get_user(email)
    if not user:
        raise HTTPException(status_code=401, detail="Unauthorized")
    return {"ok": True, "email": email, "balance": float(user.get("balance", 0.0))}


@app.post("/api/topup/request")
def topup_request(req: TopupRequest) -> Dict[str, Any]:
    email = _get_email_from_auth(None, req.token) or "guest"
    order_data: Dict[str, Any] = {
        "code": req.code,
        "email": email,
        "method": req.method,
        "amount_tjs": round(float(req.amount_tjs), 2),
        "tg_user_id": req.tg_user_id,
        "tg_username": req.tg_username,
        "status": "pending",
        "created_at": int(time.time()),
    }
    _save_topup(req.code, order_data)
    alert_sent = _send_telegram_admin_alert(order_data)
    return {"ok": True, "code": req.code, "status": "pending", "alert_sent": alert_sent}


@app.post("/api/admin/topup/action")
def admin_topup_action(
    req: AdminTopupAction,
    x_admin_key: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    provided_key = (x_admin_key or req.admin_key or "").strip()
    if not ADMIN_KEY or provided_key != ADMIN_KEY:
        raise HTTPException(status_code=403, detail="Admin key нодуруст аст.")

    order = _get_topup(req.code)
    if not order:
        raise HTTPException(status_code=404, detail="Фармоиш ёфт нашуд.")

    if order.get("status") != "pending":
        return {"ok": True, "code": req.code, "status": order.get("status"), "message": "Қаблан коркард шудааст."}

    if req.action == "approve":
        email = str(order.get("email") or "").strip().lower()
        amount = float(order.get("amount_tjs", 0.0))
        user = _get_user(email) if email and email != "guest" else None
        new_balance: Optional[float] = None
        if user is not None:
            new_balance = round(float(user.get("balance", 0.0)) + amount, 2)
            user["balance"] = new_balance
            _save_user(email, user)
        order["status"] = "approved"
        order["processed_at"] = int(time.time())
        _save_topup(req.code, order)
        return {"ok": True, "code": req.code, "status": "approved", "balance": new_balance}

    if req.action == "reject":
        order["status"] = "rejected"
        order["processed_at"] = int(time.time())
        _save_topup(req.code, order)
        return {"ok": True, "code": req.code, "status": "rejected"}

    raise HTTPException(status_code=400, detail="Амал бояд approve ё reject бошад.")


@app.post("/api/order")
def create_order(
    req: OrderRequest,
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    if not req.uid.isdigit() or not (5 <= len(req.uid) <= 15):
        raise HTTPException(status_code=400, detail="UID нодуруст аст.")

    price = PACK_PRICES.get(req.pack)
    if price is None:
        raise HTTPException(status_code=400, detail="Бастаи нодуруст аст.")

    email = _get_email_from_auth(authorization)
    user = _get_user(email) if email else None
    if user is not None:
        if float(user.get("balance", 0.0)) < price:
            raise HTTPException(status_code=400, detail="Баланс нокифоя аст.")
        user["balance"] = round(float(user.get("balance", 0.0)) - price, 2)
        _save_user(email, user)

    batch = _run_batch_likes(req.uid, req.pack)
    likes_given = int(batch["likes_given"])
    calls_made = int(batch["calls_made"])

    if likes_given <= 0 and user is not None:
        user["balance"] = round(float(user.get("balance", 0.0)) + price, 2)
        _save_user(email, user)

    return {
        "ok": likes_given > 0,
        "uid": req.uid,
        "pack": req.pack,
        "calls_made": calls_made,
        "player_name": batch["player_name"],
        "region": batch["region"],
        "likes_before": batch["likes_before"],
        "likes_after": batch["likes_after"],
        "likes_given": likes_given,
        "balance": float(user.get("balance", 0.0)) if user is not None else None,
        "message": (
            f"+{likes_given} лайк ({calls_made} дархост ба API) ба UID {req.uid} фиристода шуд."
            if likes_given > 0
            else (
                " | ".join(batch["messages"])
                if batch["messages"]
                else "Провайдер лайк илова накард; баланс баргардонида шуд."
            )
        ),
    }
