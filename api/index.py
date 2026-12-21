import hashlib
import hmac
import json
import os
import time
from urllib.parse import parse_qsl

import httpx
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

app = FastAPI()

BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
LIKES_API_URL = os.getenv("LIKES_API_URL", "https://api.freefirelike.com/like").strip()
LIKES_API_KEY = os.getenv("LIKES_API_KEY", "").strip()
ALERT_CHAT_ID = os.getenv("ALERT_CHAT_ID", "").strip()
COOLDOWN_SECONDS = int(os.getenv("COOLDOWN_SECONDS", "86400"))  # 24 соат

# Эзоҳ: дар Vercel serverless ҳангоми cold start ин луғат тоза мешавад.
# Барои нигоҳдории доимӣ Upstash Redis ё Postgres-ро истифода баред.
last_orders: dict[str, float] = {}


class OrderRequest(BaseModel):
    uid: str
    pack: int = 100
    initData: str


def verify_init_data(init_data: str, bot_token: str) -> dict:
    """Санҷиши амниятии initData аз Telegram WebApp."""
    if not init_data or not bot_token:
        raise HTTPException(status_code=401, detail="initData ё BOT_TOKEN мавҷуд нест")

    parsed = dict(parse_qsl(init_data, keep_blank_values=True))
    received_hash = parsed.pop("hash", None)
    if not received_hash:
        raise HTTPException(status_code=401, detail="hash дар initData ёфт нашуд")

    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(parsed.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()
    calculated_hash = hmac.new(
        secret_key, data_check_string.encode(), hashlib.sha256
    ).hexdigest()

    if not hmac.compare_digest(calculated_hash, received_hash):
        raise HTTPException(status_code=401, detail="initData нодуруст аст")

    user_raw = parsed.get("user")
    return json.loads(user_raw) if user_raw else {}


def check_cooldown(user_id: int | str | None, uid: str) -> None:
    """Санҷиши кулдауни 24-соата барои корбар ва UID."""
    now = time.time()
    keys = [f"uid:{uid}"]
    if user_id:
        keys.append(f"user:{user_id}")

    for key in keys:
        last_ts = last_orders.get(key)
        if last_ts and (now - last_ts) < COOLDOWN_SECONDS:
            remaining_min = int((COOLDOWN_SECONDS - (now - last_ts)) // 60)
            raise HTTPException(
                status_code=429,
                detail=f"Лутфан {remaining_min} дақиқа интизор шавед (лимити 24-соата).",
            )


def mark_cooldown(user_id: int | str | None, uid: str) -> None:
    """Танҳо пас аз фиристодани воқеии лайк кулдаунро сабт мекунад."""
    now = time.time()
    last_orders[f"uid:{uid}"] = now
    if user_id:
        last_orders[f"user:{user_id}"] = now


async def call_likes_api(uid: str, pack: int) -> dict:
    """Дархости GET ба API-и беруна: https://api.freefirelike.com/like?key=...&uid=..."""
    if not LIKES_API_URL:
        return {"simulated": True, "LikesGivenByAPI": pack, "status": 1}

    params = {"uid": uid}
    if LIKES_API_KEY:
        params["key"] = LIKES_API_KEY

    async with httpx.AsyncClient(timeout=20) as client:
        res = await client.get(LIKES_API_URL, params=params)
        res.raise_for_status()
        return res.json() if res.content else {}


async def send_alert(text: str) -> None:
    """Фиристодани огоҳинома ба гурӯҳ ё админ (ихтиёрӣ)."""
    if not BOT_TOKEN or not ALERT_CHAT_ID:
        return
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            await client.post(url, json={"chat_id": ALERT_CHAT_ID, "text": text})
    except Exception as exc:
        print(f"Alert error: {exc}")


@app.post("/api/order")
async def create_order(req: OrderRequest):
    user = verify_init_data(req.initData, BOT_TOKEN)
    user_id = user.get("id")
    username = user.get("username", "")

    uid = req.uid.strip()
    if not uid.isdigit():
        raise HTTPException(status_code=400, detail="Player UID бояд танҳо рақам бошад.")

    check_cooldown(user_id, uid)

    try:
        api_data = await call_likes_api(uid, req.pack)
    except Exception as exc:
        print(f"API error for UID {uid}: {exc}")
        raise HTTPException(status_code=502, detail="Хато дар пайвастшавӣ бо сервери API.")

    likes_given = int(api_data.get("LikesGivenByAPI", 0) or 0)
    status = api_data.get("status")
    server_source = api_data.get("server_source", "")
    charged = api_data.get("charged_this_request", False)

    # Логи кӯтоҳ барои дидан дар Vercel Runtime Logs (бе нишон додани калид)
    print(
        f"ORDER uid={uid} user={user_id} likes_given={likes_given} "
        f"status={status} source={server_source} charged={charged}"
    )

    # Агар API лайк надода бошад ё аз backup бо натиҷаи 0 баргардонад:
    # кулдаунро НАМЕГУЗОРЕМ, то корбар беҳуда маҳкам нашавад.
    if likes_given <= 0 or (server_source == "backup" and not charged):
        return {
            "ok": False,
            "message": "Ҳоло лайк фиристода нашуд (лимит сарф нашуд). Лутфан баъдтар санҷед.",
            "likes_given": likes_given,
            "status": status,
            "server_source": server_source,
            "charged": charged,
        }

    # Танҳо дар ҳолати муваффақ кулдаунро сабт мекунем
    mark_cooldown(user_id, uid)

    await send_alert(
        f"Фармоиши нав!\n"
        f"Корбар: @{username or user_id} ({user_id})\n"
        f"UID: {uid}\n"
        f"Лайк дода шуд: {likes_given}\n"
        f"Манбаъ: {server_source or 'main'}"
    )

    return {
        "ok": True,
        "message": f"Фармоиш барои UID {uid} ({likes_given} Likes) бомуваффақият анҷом шуд.",
        "likes_given": likes_given,
        "likes_before": api_data.get("LikesbeforeCommand"),
        "likes_after": api_data.get("LikesafterCommand"),
        "daily_remaining": api_data.get("daily_remaining"),
        "monthly_remaining": api_data.get("monthly_remaining"),
        "status": status,
        "server_source": server_source,
        "charged": charged,
    }
