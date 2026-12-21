import hashlib
import hmac
import json
import os
import sys
import time
from datetime import datetime, timezone
from urllib.parse import parse_qsl

import httpx
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

try:
    import redis.asyncio as redis_async
except ImportError:
    redis_async = None

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
LIKES_API_URL = os.getenv("LIKES_API_URL", "https://api.freefirelike.com/like").strip()
LIKES_API_KEY = os.getenv("LIKES_API_KEY", "").strip()
ALERT_CHAT_ID = os.getenv("ALERT_CHAT_ID", "").strip()
ADMIN_KEY = os.getenv("ADMIN_KEY", "").strip()
REDIS_URL = (
    os.getenv("REDIS_URL")
    or os.getenv("KV_URL")
    or os.getenv("UPSTASH_REDIS_URL")
    or ""
).strip()

try:
    COOLDOWN_SECONDS = int(os.getenv("COOLDOWN_SECONDS", "86400"))  # 24 соат
except ValueError:
    COOLDOWN_SECONDS = 86400

try:
    MAX_ORDERS_PER_UID = int(os.getenv("MAX_ORDERS_PER_UID", "2"))  # 2 бор дар 24 соат барои як UID
except ValueError:
    MAX_ORDERS_PER_UID = 2

raw_allowed_packs = os.getenv("ALLOWED_PACKS", "100,200")
ALLOWED_PACKS: set[int] = set()
for part in raw_allowed_packs.split(","):
    part = part.strip()
    if part.isdigit() and int(part) > 0:
        ALLOWED_PACKS.add(int(part))
if not ALLOWED_PACKS:
    ALLOWED_PACKS = {100, 200}

# Fallback дар хотира (агар REDIS_URL танзим нашуда бошад ё дастнорас бошад)
order_history: dict[str, list[float]] = {}
daily_likes_memory: dict[str, int] = {}
daily_orders_memory: dict[str, int] = {}
_redis_client = None


class OrderRequest(BaseModel):
    uid: str
    pack: int = 100
    initData: str


class ResetUidRequest(BaseModel):
    uid: str


def get_redis_client():
    global _redis_client
    if not REDIS_URL or redis_async is None:
        return None
    if _redis_client is None:
        _redis_client = redis_async.from_url(REDIS_URL, decode_responses=True)
    return _redis_client


def _day_key() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def verify_admin_key(x_admin_key: str | None) -> None:
    if not ADMIN_KEY:
        raise HTTPException(status_code=503, detail="ADMIN_KEY танзим нашудааст")
    if not x_admin_key or not hmac.compare_digest(x_admin_key.strip(), ADMIN_KEY):
        raise HTTPException(status_code=403, detail="Дастрасӣ рад шуд")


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
    if not user_raw:
        return {}
    try:
        user_obj = json.loads(user_raw)
        return user_obj if isinstance(user_obj, dict) else {}
    except Exception:
        return {}


def extract_player_name(api_data: dict, uid: str) -> str:
    for key in ("PlayerNickname", "nickname", "player_name", "account_name", "name", "nick"):
        val = api_data.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return f"UID {uid}"


def extract_region(api_data: dict) -> str:
    for key in ("Region", "region", "server", "country"):
        val = api_data.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


async def get_recent_uid_timestamps(uid: str) -> list[float]:
    now = time.time()
    client = get_redis_client()
    if client is not None:
        try:
            key = f"ff_likes:uid:{uid}"
            raw_items = await client.lrange(key, 0, -1)
            timestamps: list[float] = []
            for item in raw_items:
                try:
                    ts = float(item)
                    if (now - ts) < COOLDOWN_SECONDS:
                        timestamps.append(ts)
                except (TypeError, ValueError):
                    continue
            return timestamps
        except Exception as exc:
            print(f"Redis read error: {exc}", file=sys.stderr)

    timestamps = [t for t in order_history.get(uid, []) if (now - t) < COOLDOWN_SECONDS]
    order_history[uid] = timestamps
    return timestamps


async def check_cooldown(uid: str) -> None:
    """Санҷиши лимит: то MAX_ORDERS_PER_UID (2 бор) дар 24 соат ТАНҲО барои UID."""
    now = time.time()
    timestamps = await get_recent_uid_timestamps(uid)
    if len(timestamps) >= MAX_ORDERS_PER_UID:
        oldest = timestamps[0]
        remaining_min = max(1, int((COOLDOWN_SECONDS - (now - oldest)) // 60))
        print(f"RATE_LIMIT uid={uid} remaining_min={remaining_min}", file=sys.stderr)
        raise HTTPException(
            status_code=429,
            detail=f"Лутфан {remaining_min} дақиқа интизор шавед (лимити {MAX_ORDERS_PER_UID} бор дар 24 соат барои ин UID).",
        )


async def record_order_and_stats(uid: str, likes_given: int) -> tuple[int, int]:
    """Сабти фармоиш ва зиёд кардани омори рӯзонаи лайкҳо дар Redis (ё хотира)."""
    now = time.time()
    day = _day_key()
    client = get_redis_client()

    if client is not None:
        try:
            uid_key = f"ff_likes:uid:{uid}"
            raw_items = await client.lrange(uid_key, 0, -1)
            valid_ts = [
                str(ts)
                for item in raw_items
                for ts in [float(item)]
                if (now - ts) < COOLDOWN_SECONDS
            ]
            valid_ts.append(str(now))

            pipe = client.pipeline()
            pipe.delete(uid_key)
            pipe.rpush(uid_key, *valid_ts)
            pipe.expire(uid_key, COOLDOWN_SECONDS)

            day_key = f"ff_likes:day:{day}"
            day_orders_key = f"ff_likes:orders:{day}"
            pipe.incrby(day_key, likes_given)
            pipe.expire(day_key, 172800)  # 48 соат
            pipe.incr(day_orders_key)
            pipe.expire(day_orders_key, 172800)

            results = await pipe.execute()
            used_count = len(valid_ts)
            daily_total = int(results[3] or likes_given)
            return used_count, daily_total
        except Exception as exc:
            print(f"Redis write error: {exc}", file=sys.stderr)

    timestamps = [t for t in order_history.get(uid, []) if (now - t) < COOLDOWN_SECONDS]
    timestamps.append(now)
    order_history[uid] = timestamps

    daily_likes_memory[day] = daily_likes_memory.get(day, 0) + likes_given
    daily_orders_memory[day] = daily_orders_memory.get(day, 0) + 1
    return len(timestamps), daily_likes_memory[day]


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
        if not res.content:
            return {}
        data = res.json()
        return data if isinstance(data, dict) else {"raw": data}


async def send_alert(text: str) -> None:
    """Фиристодани огоҳинома ба канал ё гурӯҳ."""
    if not BOT_TOKEN or not ALERT_CHAT_ID:
        return
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            res = await client.post(url, json={"chat_id": ALERT_CHAT_ID, "text": text})
            if res.status_code >= 400:
                print(f"Alert HTTP {res.status_code}: {res.text}", file=sys.stderr)
    except Exception as exc:
        print(f"Alert error: {exc}", file=sys.stderr)


@app.get("/api/admin/stats")
async def admin_stats(x_admin_key: str | None = Header(default=None)):
    verify_admin_key(x_admin_key)
    day = _day_key()
    client = get_redis_client()

    if client is not None:
        try:
            likes_val = await client.get(f"ff_likes:day:{day}")
            orders_val = await client.get(f"ff_likes:orders:{day}")
            return {
                "ok": True,
                "storage": "redis",
                "date_utc": day,
                "daily_likes_total": int(likes_val or 0),
                "daily_orders_total": int(orders_val or 0),
                "allowed_packs": sorted(ALLOWED_PACKS),
            }
        except Exception as exc:
            print(f"Redis stats error: {exc}", file=sys.stderr)

    return {
        "ok": True,
        "storage": "memory",
        "date_utc": day,
        "daily_likes_total": daily_likes_memory.get(day, 0),
        "daily_orders_total": daily_orders_memory.get(day, 0),
        "allowed_packs": sorted(ALLOWED_PACKS),
    }


@app.post("/api/admin/reset-uid")
async def admin_reset_uid(req: ResetUidRequest, x_admin_key: str | None = Header(default=None)):
    verify_admin_key(x_admin_key)
    uid = (req.uid or "").strip()
    if not uid.isdigit() or not (5 <= len(uid) <= 15):
        raise HTTPException(status_code=400, detail="UID бояд аз 5 то 15 рақам бошад.")

    deleted_redis = 0
    client = get_redis_client()
    if client is not None:
        try:
            deleted_redis = await client.delete(f"ff_likes:uid:{uid}")
        except Exception as exc:
            print(f"Redis reset error: {exc}", file=sys.stderr)

    deleted_memory = 1 if order_history.pop(uid, None) is not None else 0
    print(f"ADMIN_RESET uid={uid} redis={deleted_redis} memory={deleted_memory}", file=sys.stderr)
    return {
        "ok": True,
        "uid": uid,
        "redis_deleted": deleted_redis,
        "memory_deleted": deleted_memory,
    }


@app.post("/api/order")
async def create_order(req: OrderRequest):
    try:
        user = verify_init_data(req.initData, BOT_TOKEN)
        user_id = user.get("id")
        username = user.get("username") or ""

        uid = (req.uid or "").strip()
        if not uid.isdigit() or not (5 <= len(uid) <= 15):
            raise HTTPException(status_code=400, detail="Player UID бояд аз 5 то 15 рақам бошад.")

        if req.pack not in ALLOWED_PACKS:
            raise HTTPException(
                status_code=400,
                detail=f"Бастаи нодуруст аст. Бастаҳои иҷозатдодашуда: {sorted(ALLOWED_PACKS)}.",
            )

        await check_cooldown(uid)

        calls_needed = 2 if req.pack == 200 else 1
        current_timestamps = await get_recent_uid_timestamps(uid)
        remaining_quota = MAX_ORDERS_PER_UID - len(current_timestamps)
        if remaining_quota < calls_needed:
            raise HTTPException(
                status_code=429,
                detail=f"Барои бастаи {req.pack} лимити кофӣ нест (боқимонда: {max(0, remaining_quota)}/{MAX_ORDERS_PER_UID} дар 24 соат).",
            )

        total_likes_given = 0
        likes_before = None
        likes_after = None
        player_name = f"UID {uid}"
        region = ""
        last_status = None
        last_source = ""
        any_charged = False
        used_count = len(current_timestamps)
        daily_total = 0
        last_api_data: dict = {}

        for i in range(calls_needed):
            try:
                api_data = await call_likes_api(uid, 100 if req.pack == 200 else req.pack)
            except httpx.HTTPError as exc:
                print(f"API HTTP error for UID {uid} (call {i + 1}): {exc}", file=sys.stderr)
                if total_likes_given == 0:
                    raise HTTPException(status_code=502, detail="Хато дар пайвастшавӣ бо сервери API.")
                break

            last_api_data = api_data
            likes_raw = api_data.get("LikesGivenByAPI", 0)
            try:
                likes_given = int(likes_raw or 0)
            except (TypeError, ValueError):
                likes_given = 0

            charged = bool(api_data.get("charged_this_request", False))
            source = str(api_data.get("server_source") or "")
            last_status = api_data.get("status")
            last_source = source
            any_charged = any_charged or charged

            player_name = extract_player_name(api_data, uid)
            region = extract_region(api_data) or region

            print(
                f"ORDER uid={uid} user={user_id} pack={req.pack} call={i + 1}/{calls_needed} "
                f"likes_given={likes_given} status={last_status} source={source} charged={charged}"
            )

            if likes_given <= 0 or (source == "backup" and not charged):
                if total_likes_given == 0:
                    return {
                        "ok": False,
                        "message": "Ҳоло лайк фиристода нашуд (лимит сарф нашуд). Лутфан баъдтар санҷед.",
                        "player_name": player_name,
                        "region": region,
                        "likes_given": 0,
                        "status": last_status,
                        "server_source": last_source,
                        "charged": charged,
                    }
                break

            if likes_before is None:
                likes_before = api_data.get("LikesbeforeCommand")
            likes_after = api_data.get("LikesafterCommand")
            total_likes_given += likes_given
            used_count, daily_total = await record_order_and_stats(uid, likes_given)

        await send_alert(
            f"Фармоиши нав!\n"
            f"Корбар: @{username or user_id} ({user_id})\n"
            f"Ном: {player_name}\n"
            f"UID: {uid}\n"
            f"Баста: {req.pack}\n"
            f"Лайк дода шуд: +{total_likes_given}\n"
            f"Дархости {used_count} аз {MAX_ORDERS_PER_UID} (24 соат)\n"
            f"Ҷамъи лайкҳои имрӯз: {daily_total}\n"
            f"Манбаъ: {last_source or 'main'}"
        )

        return {
            "ok": True,
            "message": f"Фармоиш барои {player_name} ({total_likes_given} Likes) бомуваффақият анҷом шуд ({used_count}/{MAX_ORDERS_PER_UID}).",
            "player_name": player_name,
            "region": region,
            "likes_given": total_likes_given,
            "orders_used": used_count,
            "max_orders": MAX_ORDERS_PER_UID,
            "daily_likes_total": daily_total,
            "likes_before": likes_before,
            "likes_after": likes_after,
            "daily_remaining": last_api_data.get("daily_remaining"),
            "monthly_remaining": last_api_data.get("monthly_remaining"),
            "status": last_status,
            "server_source": last_source,
            "charged": any_charged,
        }
    except HTTPException:
        raise
    except Exception as exc:
        print(f"UNHANDLED /api/order error: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise HTTPException(status_code=500, detail=f"Хатои дохилӣ: {type(exc).__name__}")
