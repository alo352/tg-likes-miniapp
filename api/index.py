from __future__ import annotations

import hashlib
import secrets
import time
from typing import Any, Dict, Optional

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title="FF LIKE SHOP API")

USERS: Dict[str, Dict[str, Any]] = {}
TOKENS: Dict[str, str] = {}
TOPUP_ORDERS: Dict[str, Dict[str, Any]] = {}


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
