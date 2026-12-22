import hashlib
import hmac
import json
import os
import secrets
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
AUTH_SECRET = os.getenv("AUTH_SECRET", ADMIN_KEY or BOT_TOKEN or "dev-secret-change-me").strip()
REDIS_URL = (
    os.getenv("REDIS_URL")
    or os.getenv("KV_URL")
    or os.getenv("UPSTASH_REDIS_URL")
    or ""
).strip()

try:
    COOLDOWN_SECONDS = int(os.getenv("COOLDOWN_SECONDS", "86400"))
except ValueError:
    COOLDOWN_SECONDS = 86400

try:
    MAX_ORDERS_PER_UID = int(os.getenv("MAX_ORDERS_PER_UID", "2"))
except ValueError:
    MAX_ORDERS_PER_UID = 2

PACK_CATALOG: dict[int, dict] = {
    200:   {"likes": 200,   "days": 1,   "price_tjs": 2.00,   "label": "200 лайк • 1р. — 2.00 с."},
    400:   {"likes": 400,   "days": 2,   "price_tjs": 3.80,   "label": "400 лайк • 2р. — 3.80 с."},
    600:   {"likes": 600,   "days": 3,   "price_tjs": 5.70,   "label": "600 лайк • 3р. — 5.70 с."},
    800:   {"likes": 800,   "days": 4,   "price_tjs": 7.60,   "label": "800 лайк • 4р. — 7.60 с."},
    1000:  {"likes": 1000,  "days": 5,   "price_tjs": 9.50,   "label": "1000 лайк • 5р. — 9.50 с."},
    1400:  {"likes": 1400,  "days": 7,   "price_tjs": 13.30,  "label": "1400 лайк • 7р. — 13.30 с."},
    2000:  {"likes": 2000,  "days": 10,  "price_tjs": 19.00,  "label": "2000 лайк • 10р. — 19.00 с."},
    3000:  {"likes": 3000,  "days": 15,  "price_tjs": 25.40,  "label": "3000 лайк • 15р. — 25.40 с."},
    5000:  {"likes": 5000,  "days": 25,  "price_tjs": 29.47,  "label": "5000 лайк • 25р. — 29.47 с."},
    6600:  {"likes": 6600,  "days": 33,  "price_tjs": 38.91,  "label": "6600 лайк • 33р. — 38.91 с."},
    10000: {"likes": 10000, "days": 50,  "price_tjs": 58.95,  "label": "10000 лайк • 50р. — 58.95 с."},
    13400: {"likes": 13400, "days": 67,  "price_tjs": 78.99,  "label": "13400 лайк • 67р. — 78.99 с."},
    20000: {"likes": 20000, "days": 100, "price_tjs": 117.90, "label": "20000 лайк • 100р. — 117.90 с."},
    24000: {"likes": 24000, "days": 120, "price_tjs": 141.47, "label": "24000 лайк • 120р. — 141.47 с."},
    30000: {"likes": 30000, "days": 150, "price_tjs": 176.84, "label": "30000 лайк • 150р. — 176.84 с."},
    40000: {"likes": 40000, "days": 200, "price_tjs": 235.79, "label": "40000 лайк • 200р. — 235.79 с."},
}

ALLOWED_PACKS: set[int] = set(PACK_CATALOG.keys()) | {100}

order_history: dict[str, list[float]] = {}
daily_likes_memory: dict[str, int] = {}
daily_orders_memory: dict[str, int] = {}
users_memory: dict[str, dict] = {}
topups_memory: dict[str, dict] = {}
_redis_client = None


class OrderRequest(BaseModel):
    uid: str
    pack: int = 200
    initData: str = ""


class ResetUidRequest(BaseModel):
    uid: str


class LoginRequest(BaseModel):
    email: str
    password: str
    initData: str = ""


class TopupRequest(BaseModel):
    token: str
    method: str
    amount_tjs: float
    code: str | None = None
    tg_user_id: int | None = None
    tg_username: str | None = None


class TopupDecideRequest(BaseModel):
    code: str
    decision: str


def get_redis_client():
    global _redis_client
    if not REDIS_URL or redis_async is None:
        return None
    if _redis_client is None:
        _redis_client = redis_async.from_url(REDIS_URL, decode_responses=True)
    return _redis_client


def _day_key() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _normalize_email(email: str) -> str:
    return (email or "").strip().lower()


def _hash_password(password: str, salt: str) -> str:
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 120_000)
    return digest.hex()


def _make_token(email: str) -> str:
    nonce = secrets.token_hex(8)
    payload = f"{email}:{nonce}"
    sig = hmac.new(AUTH_SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}:{sig}"


def _verify_token(token: str) -> str:
    parts = (token or "").strip().split(":")
    if len(parts) != 3:
        raise HTTPException(status_code=401, detail="Токени нодуруст аст")
    email, nonce, sig = parts
    payload = f"{email}:{nonce}"
    expected = hmac.new(AUTH_SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig):
        raise HTTPException(status_code=401, detail="Токен беэътибор аст")
    return _normalize_email(email)


def verify_admin_key(x_admin_key: str | None) -> None:
    if not ADMIN_KEY:
        raise HTTPException(status_code=503, detail="ADMIN_KEY танзим нашудааст")
    if not x_admin_key or not hmac.compare_digest(x_admin_key.strip(), ADMIN_KEY):
        raise HTTPException(status_code=403, detail="Дастрасӣ рад шуд")


def verify_init_data(init_data: str, bot_token: str) -> dict:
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


async def get_user_record(email: str) -> dict | None:
    client = get_redis_client()
    if client is not None:
        try:
            raw = await client.get(f"ff_user:{email}")
            if raw:
                return json.loads(raw)
        except Exception as exc:
            print(f"Redis user read error: {exc}", file=sys.stderr)
    return users_memory.get(email)


async def save_user_record(email: str, record: dict) -> None:
    users_memory[email] = record
    client = get_redis_client()
    if client is not None:
        try:
            await client.set(f"ff_user:{email}", json.dumps(record))
        except Exception as exc:
            print(f"Redis user write error: {exc}", file=sys.stderr)


async def save_topup_record(code: str, record: dict) -> None:
    topups_memory[code] = record
    client = get_redis_client()
    if client is not None:
        try:
            await client.set(f"ff_topup:{code}", json.dumps(record), ex=604800)
        except Exception as exc:
            print(f"Redis topup write error: {exc}", file=sys.stderr)


async def get_topup_record(code: str) -> dict | None:
    client = get_redis_client()
    if client is not None:
        try:
            raw = await client.get(f"ff_topup:{code}")
            if raw:
                return json.loads(raw)
        except Exception as exc:
            print(f"Redis topup read error: {exc}", file=sys.stderr)
    return topups_memory.get(code)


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
    now = time.time()
    timestamps = await get_recent_uid_timestamps(uid)
    if len(timestamps) >= MAX_ORDERS_PER_UID:
        oldest = timestamps[0]
        remaining_min = max(1, int((COOLDOWN_SECONDS - (now - oldest)) // 60))
        raise HTTPException(
            status_code=429,
            detail=f"Лутфан {remaining_min} дақиқа интизор шавед (лимити {MAX_ORDERS_PER_UID} бор дар 24 соат барои ин UID).",
        )


async def record_order_and_stats(uid: str, likes_given: int) -> tuple[int, int]:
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
            pipe.expire(day_key, 172800)
            pipe.incr(day_orders_key)
            pipe.expire(day_orders_key, 172800)

            results = await pipe.execute()
            return len(valid_ts), int(results[3] or likes_given)
        except Exception as exc:
            print(f"Redis write error: {exc}", file=sys.stderr)

    timestamps = [t for t in order_history.get(uid, []) if (now - t) < COOLDOWN_SECONDS]
    timestamps.append(now)
    order_history[uid] = timestamps
    daily_likes_memory[day] = daily_likes_memory.get(day, 0) + likes_given
    daily_orders_memory[day] = daily_orders_memory.get(day, 0) + 1
    return len(timestamps), daily_likes_memory[day]


async def call_likes_api(uid: str, pack: int) -> dict:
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


async def send_alert(text: str, reply_markup: dict | None = None) -> None:
    if not BOT_TOKEN or not ALERT_CHAT_ID:
        return
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    payload = {"chat_id": ALERT_CHAT_ID, "text": text}
    if reply_markup:
        payload["reply_markup"] = reply_markup
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            res = await client.post(url, json=payload)
            if res.status_code >= 400:
                print(f"Alert HTTP {res.status_code}: {res.text}", file=sys.stderr)
    except Exception as exc:
        print(f"Alert error: {exc}", file=sys.stderr)


@app.post("/api/auth/login")
async def auth_login(req: LoginRequest):
    email = _normalize_email(req.email)
    password = (req.password or "").strip()
    if "@" not in email or len(email) < 5:
        raise HTTPException(status_code=400, detail="Email нодуруст аст.")
    if len(password) < 4:
        raise HTTPException(status_code=400, detail="Парол бояд ҳадди ақал 4 аломат бошад.")

    record = await get_user_record(email)
    if record is None:
        salt = secrets.token_hex(8)
        record = {
            "email": email,
            "salt": salt,
            "password_hash": _hash_password(password, salt),
            "balance": 0.0,
            "created_at": int(time.time()),
        }
        await save_user_record(email, record)
    else:
        expected_hash = _hash_password(password, record["salt"])
        if not hmac.compare_digest(expected_hash, record["password_hash"]):
            raise HTTPException(status_code=401, detail="Email ё парол нодуруст аст.")

    token = _make_token(email)
    return {
        "ok": True,
        "token": token,
        "email": email,
        "balance": round(float(record.get("balance", 0.0)), 2),
    }


@app.get("/api/balance")
async def get_balance(authorization: str | None = Header(default=None)):
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Authorization Bearer лозим аст")
    token = authorization.split(" ", 1)[1].strip()
    email = _verify_token(token)
    record = await get_user_record(email)
    if record is None:
        raise HTTPException(status_code=404, detail="Ҳисоб ёфт нашуд")
    return {
        "ok": True,
        "email": email,
        "balance": round(float(record.get("balance", 0.0)), 2),
    }


@app.post("/api/topup/request")
async def create_topup_request(req: TopupRequest):
    email = _verify_token(req.token)
    method = (req.method or "").strip().lower()
    if method not in {"dc", "visa"}:
        raise HTTPException(status_code=400, detail="Танҳо усулҳои DC Sity (dc) ва Visa (visa) дастрасанд.")

    amount = round(float(req.amount_tjs), 2)
    if amount <= 0 or amount > 100000:
        raise HTTPException(status_code=400, detail="Маблағ бояд аз 0 зиёд бошад.")

    code = (req.code or "").strip() or f"TOP-{method.upper()}-{int(amount)}-{secrets.token_hex(2).upper()}"
    record = {
        "code": code,
        "email": email,
        "method": method,
        "amount_tjs": amount,
        "status": "pending",
        "tg_user_id": req.tg_user_id,
        "tg_username": req.tg_username or "",
        "created_at": int(time.time()),
    }
    await save_topup_record(code, record)

    method_label = "DC Sity" if method == "dc" else "Visa"
    await send_alert(
        f"Дархости нави пуркунии баланс (интизори чек):\n"
        f"Email: {email}\n"
        f"Telegram: @{req.tg_username or '—'} ({req.tg_user_id or '—'})\n"
        f"Усул: {method_label}\n"
        f"Маблағ: {amount:.2f} с.\n"
        f"Код: {code}",
        reply_markup={
            "inline_keyboard": [
                [
                    {"text": "Тасдиқ кардан", "callback_data": f"topup_ok:{code}"},
                    {"text": "Рад кардан", "callback_data": f"topup_no:{code}"},
                ]
            ]
        },
    )

    return {"ok": True, "code": code, "status": "pending", "amount_tjs": amount, "method": method}


@app.post("/api/admin/topup/decide")
async def decide_topup(req: TopupDecideRequest, x_admin_key: str | None = Header(default=None)):
    verify_admin_key(x_admin_key)
    decision = (req.decision or "").strip().lower()
    if decision not in {"approve", "reject"}:
        raise HTTPException(status_code=400, detail="decision бояд approve ё reject бошад")

    topup = await get_topup_record(req.code.strip())
    if not topup:
        raise HTTPException(status_code=404, detail="Дархости пуркунӣ ёфт нашуд")
    if topup.get("status") != "pending":
        return {"ok": True, "code": req.code, "status": topup.get("status")}

    email = topup["email"]
    amount = float(topup["amount_tjs"])
    user = await get_user_record(email)
    if user is None:
        raise HTTPException(status_code=404, detail="Ҳисоби муштарӣ ёфт нашуд")

    if decision == "approve":
        user["balance"] = round(float(user.get("balance", 0.0)) + amount, 2)
        await save_user_record(email, user)
        topup["status"] = "approved"
    else:
        topup["status"] = "rejected"

    await save_topup_record(req.code.strip(), topup)
    return {
        "ok": True,
        "code": req.code.strip(),
        "status": topup["status"],
        "email": email,
        "balance": round(float(user.get("balance", 0.0)), 2),
    }


@app.get("/api/packs")
async def get_packs():
    return {"ok": True, "packs": list(PACK_CATALOG.values())}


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
    return {"ok": True, "uid": uid, "redis_deleted": deleted_redis, "memory_deleted": deleted_memory}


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
            raise HTTPException(status_code=400, detail="Бастаи нодуруст аст.")

        await check_cooldown(uid)

        pack_info = PACK_CATALOG.get(req.pack)
        calls_needed = 2 if req.pack >= 200 else 1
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
                api_data = await call_likes_api(uid, 100 if req.pack >= 200 else req.pack)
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

        price_tjs = pack_info["price_tjs"] if pack_info else None
        days = pack_info["days"] if pack_info else 1
        price_line = f"Нарх: {price_tjs:.2f} с. ({days} рӯз)\n" if price_tjs is not None else ""

        await send_alert(
            f"Фармоиши нав!\n"
            f"Корбар: @{username or user_id} ({user_id})\n"
            f"Ном: {player_name}\n"
            f"UID: {uid}\n"
            f"Баста: {req.pack}\n"
            f"{price_line}"
            f"Лайк дода шуд: +{total_likes_given}\n"
            f"Дархости {used_count} аз {MAX_ORDERS_PER_UID} (24 соат)\n"
            f"Ҷамъи лайкҳои имрӯз: {daily_total}"
        )

        return {
            "ok": True,
            "message": f"Фармоиш барои {player_name} ({total_likes_given} Likes) бомуваффақият анҷом шуд ({used_count}/{MAX_ORDERS_PER_UID}).",
            "player_name": player_name,
            "region": region,
            "pack": req.pack,
            "days": days,
            "price_tjs": price_tjs,
            "likes_given": total_likes_given,
            "orders_used": used_count,
            "max_orders": MAX_ORDERS_PER_UID,
            "daily_likes_total": daily_total,
            "likes_before": likes_before,
            "likes_after": likes_after,
            "status": last_status,
            "server_source": last_source,
            "charged": any_charged,
        }
    except HTTPException:
        raise
    except Exception as exc:
        print(f"UNHANDLED /api/order error: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise HTTPException(status_code=500, detail=f"Хатои дохилӣ: {type(exc).__name__}")
