from __future__ import annotations

import hashlib
import json
import os
import secrets
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title="FF LIKE SHOP API")

USERS: Dict[str, Dict[str, Any]] = {}
TOKENS: Dict[str, str] = {}
TOPUP_ORDERS: Dict[str, Dict[str, Any]] = {}

LIKE_API_URL = os.getenv("LIKE_API_URL", "").strip()
LIKE_API_KEY = os.getenv("LIKE_API_KEY", "").strip()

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


def _call_like_provider(uid: str, pack: int) -> Dict[str, Any]:
    if not LIKE_API_URL:
        raise HTTPException(
            status_code=503,
            detail="LIKE_API_URL танзим нашудааст; API-и лайкҳо пайваст нест.",
        )

    payload = json.dumps({"uid": uid, "pack": pack}).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if LIKE_API_KEY:
        headers["Authorization"] = f"Bearer {LIKE_API_KEY}"

    req = urllib.request.Request(LIKE_API_URL, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="ignore")
        raise HTTPException(status_code=502, detail=f"Хатои провайдери лайк ({exc.code}): {body[:200]}")
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Пайвастшавӣ ба API-и лайк нашуд: {exc}")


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
    user = USERS.get(email) if email else None
    if user is not None:
        if float(user["balance"]) < price:
            raise HTTPException(status_code=400, detail="Баланс нокифоя аст.")
        user["balance"] = round(float(user["balance"]) - price, 2)

    provider_res = _call_like_provider(req.uid, req.pack)
    likes_given = int(provider_res.get("likes_given") or provider_res.get("added") or 0)

    if likes_given <= 0 and user is not None:
        user["balance"] = round(float(user["balance"]) + price, 2)

    return {
        "ok": likes_given > 0,
        "uid": req.uid,
        "pack": req.pack,
        "player_name": provider_res.get("player_name") or provider_res.get("nickname") or f"UID {req.uid}",
        "region": provider_res.get("region"),
        "likes_before": provider_res.get("likes_before"),
        "likes_after": provider_res.get("likes_after"),
        "likes_given": likes_given,
        "balance": user["balance"] if user is not None else None,
        "message": provider_res.get("message")
        or (
            f"+{likes_given} лайк ба UID {req.uid} фиристода шуд."
            if likes_given > 0
            else "Провайдер лайк илова накард; баланс баргардонида шуд."
        ),
    }
