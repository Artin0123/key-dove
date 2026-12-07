"""上游直連 chatgpt.com：JWT claims 解碼、額度查詢、SSE 解析與轉發標頭／body 組裝。

僅使用標準庫。連線工廠與主機常數集中在模組層，方便測試以本機 mock 取代真實上游。
"""

import base64
import hashlib
import json
import threading
import time
import uuid
from collections import deque
from http.client import HTTPConnection, HTTPSConnection
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from constants import (
    CODEX_ORIGINATOR,
    CODEX_USER_AGENT,
    CODEX_VERSION,
    MODELS_URL,
    RESPONSES_HOST,
    RESPONSES_PATH,
    USAGE_TIMEOUT_S,
    USAGE_URL,
    UPSTREAM_TIMEOUT_S,
)

AUTH_CLAIM = "https://api.openai.com/auth"
PROFILE_CLAIM = "https://api.openai.com/profile"

# 測試可替換的連線工廠（預設直連 chatgpt.com 的 HTTPS）
_conn_factory = HTTPSConnection
_conn_timeout = UPSTREAM_TIMEOUT_S
_pool_lock = threading.Lock()
_pool: deque = deque()
_MAX_POOL_SIZE = 8


def open_upstream():
    key = (_conn_factory, RESPONSES_HOST, _conn_timeout)
    with _pool_lock:
        while _pool:
            conn, ckey = _pool.pop()
            if ckey == key and getattr(conn, "sock", None) is not None:
                conn._from_pool = True
                return conn
            try:
                conn.close()
            except Exception:
                pass
    conn = _conn_factory(RESPONSES_HOST, timeout=_conn_timeout)
    conn._pool_key = key
    conn._from_pool = False
    return conn


def release_upstream(conn) -> None:
    if conn is None:
        return
    key = (_conn_factory, RESPONSES_HOST, _conn_timeout)
    if getattr(conn, "_pool_key", None) == key and getattr(conn, "sock", None) is not None:
        with _pool_lock:
            if len(_pool) < _MAX_POOL_SIZE:
                conn._from_pool = True
                _pool.append((conn, key))
                return
    try:
        conn.close()
    except Exception:
        pass


def is_cloudflare_block(body: str) -> bool:
    words = ("cf-chl", "challenge-platform", "Just a moment", "cf_clearance",
             "Unable to load site")
    return any(w in body for w in words)


def describe_failure(status: int, body: str) -> str:
    if is_cloudflare_block(body):
        return f"{status} blocked by Cloudflare"
    compact = " ".join(body.split())[:240]
    return f"{status} {compact}" if compact else str(status)


# ── JWT（只解碼、不驗簽；token 來源是 OpenAI，僅取 metadata）───────────────

def decode_jwt_claims(token: str | None) -> dict | None:
    if not isinstance(token, str) or not token:
        return None
    parts = token.split(".")
    if len(parts) < 2:
        return None
    segment = parts[1]
    pad = "=" * (-len(segment) % 4)
    try:
        payload = base64.urlsafe_b64decode(segment + pad).decode("utf-8", "replace")
        parsed = json.loads(payload)
        return parsed if isinstance(parsed, dict) else None
    except (ValueError, UnicodeDecodeError):
        return None


def codex_claims(token: str | None) -> dict:
    """回傳 {"account_id", "email", "plan_type", "exp"(unix 秒)}，缺漏為 None。"""
    p = decode_jwt_claims(token) or {}
    auth = p.get(AUTH_CLAIM) if isinstance(p.get(AUTH_CLAIM), dict) else {}
    profile = p.get(PROFILE_CLAIM) if isinstance(p.get(PROFILE_CLAIM), dict) else {}
    return {
        "account_id": auth.get("chatgpt_account_id") if isinstance(auth.get("chatgpt_account_id"), str) else None,
        "email": p.get("email") if isinstance(p.get("email"), str) else profile.get("email"),
        "plan_type": auth.get("chatgpt_plan_type") if isinstance(auth.get("chatgpt_plan_type"), str) else None,
        "exp": p.get("exp") if isinstance(p.get("exp"), (int, float)) else None,
    }


# ── 額度查詢（GET wham/usage，結構與 key-dove usage_json 契約一致）──────────

def parse_window(name: str, raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    used = raw.get("used_percent")
    if not isinstance(used, (int, float)):
        return None
    return {
        "name": name,
        "usedPercent": used,
        "windowSeconds": raw.get("limit_window_seconds"),
        "resetAt": raw.get("reset_at"),
        "resetAfterSeconds": raw.get("reset_after_seconds"),
    }


def parse_usage(payload) -> dict:
    if not isinstance(payload, dict):
        payload = {}
    windows = []

    def collect(prefix, rl):
        if not isinstance(rl, dict):
            return
        for key in ("primary_window", "secondary_window"):
            w = parse_window(f"{prefix}{key[:-7]}", rl.get(key))
            if w:
                windows.append(w)

    collect("", payload.get("rate_limit"))
    for i, item in enumerate(payload.get("additional_rate_limits") or []):
        if not isinstance(item, dict):
            continue
        label = item.get("limit_name")
        label = label if isinstance(label, str) and label else f"additional[{i}]"
        collect(f"{label}.", item.get("rate_limit"))

    plan = payload.get("plan_type")
    return {
        "fetchedAt": int(time.time()),
        "planType": plan if isinstance(plan, str) else None,
        "windows": windows,
    }


def fetch_usage(access_token: str, account_id: str) -> dict:
    """直連 wham/usage 取即時額度；僅更新本機記憶體 UI，不回寫 D1。"""
    req = Request(
        USAGE_URL,
        headers={
            "Authorization": f"Bearer {access_token}",
            "ChatGPT-Account-Id": account_id,
            "Accept": "application/json",
            "User-Agent": CODEX_USER_AGENT,
            "Originator": CODEX_ORIGINATOR,
        },
    )
    try:
        with urlopen(req, timeout=USAGE_TIMEOUT_S) as res:
            body = res.read().decode("utf-8", "replace")
            status = res.status
    except HTTPError as err:
        try:
            body = err.read().decode("utf-8", "replace")
        finally:
            err.close()
        raise RuntimeError(describe_failure(err.code, body)) from err
    except (URLError, OSError) as err:
        raise RuntimeError(f"{err}") from err
    if status != 200:
        raise RuntimeError(describe_failure(status, body))
    try:
        return parse_usage(json.loads(body))
    except ValueError as err:
        raise RuntimeError("usage response is not JSON") from err


def parse_models(payload) -> list[str]:
    """解析 chatgpt.com/backend-api/codex/models 回應，保留可用模型的 slug（含 list 與 hide）。"""
    if not isinstance(payload, dict) or not isinstance(payload.get("models"), list):
        raise RuntimeError("invalid models payload")
    seen, out = set(), []
    for item in payload["models"]:
        if not isinstance(item, dict):
            continue
        if item.get("visibility") == "none":
            continue
        slug = item.get("slug")
        if isinstance(slug, str) and slug and slug not in seen:
            seen.add(slug)
            out.append(slug)
    return out


def fetch_models(access_token: str, account_id: str, timeout_s: float = 5.0) -> list[str]:
    """向 chatgpt.com/backend-api/codex/models 取得即時可用模型清單。"""
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
        "User-Agent": CODEX_USER_AGENT,
        "Originator": CODEX_ORIGINATOR,
    }
    if account_id:
        headers["ChatGPT-Account-Id"] = account_id
    req = Request(MODELS_URL, headers=headers)
    try:
        with urlopen(req, timeout=timeout_s) as res:
            body = res.read().decode("utf-8", "replace")
            status = res.status
    except HTTPError as err:
        try:
            body = err.read().decode("utf-8", "replace")
        finally:
            err.close()
        raise RuntimeError(describe_failure(err.code, body)) from err
    except (URLError, OSError) as err:
        raise RuntimeError(f"{err}") from err
    if status != 200:
        raise RuntimeError(describe_failure(status, body))
    try:
        models = parse_models(json.loads(body))
    except ValueError as err:
        raise RuntimeError("models response is not JSON") from err
    if not models:
        raise RuntimeError("models list is empty")
    return models


# ── 轉發請求組裝（RESPONSES_URL 必帶標頭與 body 預設值）────────────────────

def build_headers(account, session_id: str) -> dict:
    return {
        "Authorization": f"Bearer {account.access_token}",
        "ChatGPT-Account-Id": account.account_id or "",
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "User-Agent": CODEX_USER_AGENT,
        "Originator": CODEX_ORIGINATOR,
        "Version": CODEX_VERSION,
        "session-id": session_id or str(uuid.uuid4()),
    }


def prepare_request_body(raw: bytes):
    """解析客戶端 body；缺 store / instructions 時補預設值；一律上游強制 stream。

    回傳 (body_bytes, model, client_wants_stream)；非 JSON 或非物件拋 ValueError。
    """
    try:
        payload = json.loads(raw.decode("utf-8", "replace"))
    except (ValueError, UnicodeDecodeError) as err:
        raise ValueError("request body is not valid JSON") from err
    if not isinstance(payload, dict):
        raise ValueError("request body must be a JSON object")
    model = payload.get("model")
    model = model if isinstance(model, str) and model else ""
    client_wants_stream = payload.get("stream") is True
    payload.setdefault("store", False)
    payload.setdefault("instructions", "")
    payload["stream"] = True  # 上游一律收 SSE（非串流由代理收完再抽出 response）
    return json.dumps(payload, ensure_ascii=False).encode("utf-8"), model, client_wants_stream


# ── SSE 解析 ────────────────────────────────────────────────────────────────

def iter_sse_events(response):
    """逐事件 yield 解析後的 dict；data 行切在多個 chunk 時自動合併。

    僅辨識 data: 行（終止事件的 type 在 payload JSON 內），與 codex_check.py 一致。
    """
    data_lines = []
    for raw in response:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if line == "":
            data = "\n".join(data_lines)
            data_lines = []
            if not data or data == "[DONE]":
                continue
            try:
                ev = json.loads(data)
            except ValueError:
                continue
            if isinstance(ev, dict):
                yield ev
            continue
        if line.startswith("data:"):
            data_lines.append(line[5:].lstrip(" "))


TERMINAL_OK = ("response.completed", "response.done")
TERMINAL_FAIL = ("response.failed", "response.incomplete",
                 "response.cancelled", "response.canceled")


def classify_terminal_event(ev: dict):
    """終止事件 → (is_ok, response_obj_or_error_payload, summary)；非終止回傳 None。

    對齊 codex_check.classify_event：completed/done 成功；failed/incomplete/
    cancelled/error 失敗（訊息取 error.message / incomplete_details.reason）。
    """
    etype = ev.get("type")
    resp = ev.get("response") if isinstance(ev.get("response"), dict) else {}
    if etype in TERMINAL_OK:
        status = resp.get("status")
        if not status or status == "completed":
            return (True, resp, None)
        return (False, resp, f"response {status}")
    if etype in TERMINAL_FAIL:
        message = None
        err = resp.get("error")
        if isinstance(err, dict) and isinstance(err.get("message"), str):
            message = err["message"]
        detail = resp.get("incomplete_details")
        if message is None and isinstance(detail, dict):
            message = detail.get("reason")
        if message is None and isinstance(resp.get("status"), str):
            message = resp["status"]
        return (False, resp, f"{etype}: {message or etype}")
    if etype == "error":
        message = ev.get("message")
        if message is None:
            err = ev.get("error")
            if isinstance(err, dict):
                message = err.get("message")
        if message is None:
            message = ev.get("code")
        payload = ev.get("error") if isinstance(ev.get("error"), dict) else ev
        return (False, payload, f"error: {message or 'unknown'}")
    return None
