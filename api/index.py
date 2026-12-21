import hashlib
import hmac
import json
import os
import time
from urllib.parse import parse_qsl

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["POST", "OPTIONS"],
    allow_headers=["*"],
)

BOT_TOKEN = os.environ.get("BOT_TOKEN", "")
MAX_AUTH_AGE_SEC = 86400


class OrderRequest(BaseModel):
    uid: str
    pack: int
    initData: str


def verify_init_data(init_data: str, bot_token: str) -> dict:
    if not bot_token or not init_data:
        raise HTTPException(status_code=401, detail="initData ё BOT_TOKEN мавҷуд нест")

    parsed = dict(parse_qsl(init_data, keep_blank_values=True))
    received_hash = parsed.pop("hash", None)
    if not received_hash:
        raise HTTPException(status_code=401, detail="hash ёфт нашуд")

    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(parsed.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()
    computed_hash = hmac.new(
        secret_key, data_check_string.encode(), hashlib.sha256
    ).hexdigest()

    if not hmac.compare_digest(computed_hash, received_hash):
        raise HTTPException(status_code=401, detail="Имзои initData нодуруст аст")

    auth_date = int(parsed.get("auth_date", "0"))
    if auth_date and (time.time() - auth_date) > MAX_AUTH_AGE_SEC:
        raise HTTPException(status_code=401, detail="Мӯҳлати initData гузаштааст")

    user_raw = parsed.get("user")
    return json.loads(user_raw) if user_raw else {}


@app.post("/api/order")
async def create_order(req: OrderRequest):
    if not req.uid.isdigit() or not (5 <= len(req.uid) <= 15):
        raise HTTPException(status_code=400, detail="UID нодуруст аст")
    if req.pack not in (100, 500, 1000):
        raise HTTPException(status_code=400, detail="Баста нодуруст аст")

    user = verify_init_data(req.initData, BOT_TOKEN)
    return {
        "ok": True,
        "message": f"Фармоиш барои UID {req.uid} ({req.pack} Likes) қабул шуд.",
        "tg_user_id": user.get("id"),
    }
