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

app = FastAPI(title="FF LIKE SHOP API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory demo stores (replace with Redis/KV in production)
USERS: Dict[str, Dict[str, Any]] = {}
TOKENS: Dict[str, str] = {}
TOPUP_ORDERS: Dict[str, Dict[str, Any]] = {}

# Supports both LIKE_API_* and LIKES_API_* variable names in Vercel
LIKE_API_URL = (os.getenv("LIKE_API_URL") or os.getenv("LIKES_API_URL") or "").strip()
LIKE_API_KEY = (os.getenv("LIKE_API_KEY") or os.getenv("LIKES_API_KEY") or "").strip()
PROXY_URL = os.getenv("PROXY_URL", "").strip()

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
    results: List[Dict[str, Any]] = []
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
        results.append(res)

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

    batch = _run_batch_likes(req.uid, req.pack)
    likes_given = int(batch["likes_given"])
    calls_made = int(batch["calls_made"])

    if likes_given <= 0 and user is not None:
        user["balance"] = round(float(user["balance"]) + price, 2)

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
        "balance": user["balance"] if user is not None else None,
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
