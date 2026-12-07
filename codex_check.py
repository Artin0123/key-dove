#!/usr/bin/env python3
"""Codex 帐号每日巡检（GitHub Actions）。

流程（对齐 gpt-checker/scripts/runner.ts，但 token 刷新统一由 key-dove 云端执行）：
  GET /api/codex/sync 取启用帐号
    → 需要时 POST /api/codex/accounts/:id/refresh 换新 token（云端集中刷新）
    → GET chatgpt.com/backend-api/wham/usage 查额度（401 则强制刷新后重试一次）
    → 依窗口是否已开始倒数为条件送极简保活讯息（"only reply 1."，SSE 读取终止事件）
    → POST /api/codex/status 整批写回额度与巡检结果（成功且仍有可用额度时自动恢复转发禁用态，失败不禁用）

Discord 通知由 .github/workflows/main.yml 统一发送。
零第三方依赖，仅使用 Python 标准库。环境变量：PAGES_URL / ADMIN_PASSWORD。
"""

import json
import os
import sys
import time
import uuid
from datetime import datetime, timezone
from http.client import HTTPSConnection
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses"
RESPONSES_HOST = "chatgpt.com"
RESPONSES_PATH = "/backend-api/codex/responses"
CODEX_VERSION = "0.155.1"
CODEX_USER_AGENT = "codex_cli_rs/0.155.1"
CODEX_ORIGINATOR = "codex_cli_rs"
DEFAULT_KEEPALIVE_MODEL = "gpt-6-luna"

REFRESH_MARGIN_MS = 5 * 60 * 1000
UNSTARTED_TOLERANCE_SECONDS = 10
HUB_TIMEOUT_S = 30
USAGE_TIMEOUT_S = 25
KEEPALIVE_TIMEOUT_S = 90
MAX_STREAM_BYTES = 1024 * 1024
KEEPALIVE_PROMPT = "only reply 1."


class UpstreamError(Exception):
    def __init__(self, kind, message, status=None):
        super().__init__(message)
        self.kind = kind
        self.status = status


def is_cloudflare_block(body):
    words = ["cf-chl", "challenge-platform", "Just a moment", "cf_clearance",
             "Unable to load site"]
    return any(w in body for w in words)


def describe_failure(status, body):
    if is_cloudflare_block(body):
        return f"{status} blocked by Cloudflare"
    compact = " ".join(body.split())[:240]
    return f"{status} {compact}" if compact else str(status)


# ── key-dove 面板 API client ─────────────────────────────────────────────────

BASE = os.environ.get("PAGES_URL", "").rstrip("/")
PASSWORD = os.environ.get("ADMIN_PASSWORD", "")


def hub_call(method, path, body=None, allow_http_error=False):
    if not BASE or not PASSWORD:
        raise RuntimeError("缺少 PAGES_URL 或 ADMIN_PASSWORD 环境变量")
    data = json.dumps(body).encode() if body is not None else None
    req = Request(
        BASE + path,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {PASSWORD}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": CODEX_USER_AGENT,
        },
    )
    try:
        with urlopen(req, timeout=HUB_TIMEOUT_S) as res:
            text = res.read().decode("utf-8", "replace")
    except HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        if allow_http_error:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                pass
        raise RuntimeError(
            f"panel {method} {path} failed: HTTP {err.code} {raw[:300]}"
        ) from err
    except URLError as err:
        raise RuntimeError(f"panel {method} {path} failed: {err.reason}") from err
    if not text:
        return {}
    try:
        return json.loads(text)
    except json.JSONDecodeError as err:
        raise RuntimeError(f"panel {method} {path} returned invalid JSON") from err


def refresh_via_hub(account_id, force=False):
    """云端集中刷新；成功回传新凭证 dict，refresh 失效抛 UpstreamError。"""
    res = hub_call(
        "POST",
        f"/api/codex/accounts/{account_id}/refresh",
        {"force": force},
        allow_http_error=True,
    )
    if res.get("ok"):
        return res.get("account") or {}
    error = str(
        res.get("error") or res.get("detail") or res.get("title") or "refresh failed"
    )
    if res.get("code") == "REFRESH_INVALID" or "refresh_invalid" in error:
        raise UpstreamError("refresh_invalid", error, 401)
    raise UpstreamError("refresh_failed", error)


# ── 上游直连（GHA runner 可达 chatgpt.com）──────────────────────────────────

def fetch_usage(access_token, account_id):
    """GET wham/usage → 额度快照（结构与 key-dove usage_json 契约一致）。"""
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
        body = err.read().decode("utf-8", "replace")
        raise UpstreamError(
            "usage_failed",
            describe_failure(err.code, body),
            err.code,
        ) from err
    except URLError as err:
        raise UpstreamError(
            "usage_failed", f"{err.reason}"
        ) from err

    if status != 200:
        raise UpstreamError(
            "usage_failed", describe_failure(status, body),
            status,
        )
    try:
        return parse_usage(json.loads(body))
    except json.JSONDecodeError as err:
        raise UpstreamError("usage_failed", "usage response is not JSON") from err


def parse_window(name, raw):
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


def parse_usage(payload):
    """整理 wham/usage 回应：primary / secondary / additional_rate_limits[] 摊平。"""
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

    return {
        "fetchedAt": int(time.time()),
        "planType": payload.get("plan_type") if isinstance(payload.get("plan_type"), str) else None,
        "windows": windows,
    }


def window_not_started(w, usage):
    """窗口还没开始倒数：以「抓取当下」为准，距离重置 == 窗口长度。"""
    if w.get("windowSeconds") is None:
        return False
    left = w.get("resetAfterSeconds")
    if left is None and w.get("resetAt") is not None:
        left = w["resetAt"] - usage["fetchedAt"]
    return left is not None and left >= w["windowSeconds"] - UNSTARTED_TOLERANCE_SECONDS


def keepalive_eligible_window(usage):
    for w in usage["windows"]:
        if window_not_started(w, usage):
            return w
    return None


def classify_event(ev):
    """终止事件：completed/done 成功；failed/incomplete/cancelled/error 失败。"""
    if not isinstance(ev, dict):
        return None
    etype = ev.get("type")
    resp = ev.get("response") if isinstance(ev.get("response"), dict) else {}
    if etype in ("response.completed", "response.done"):
        status = resp.get("status")
        if not status or status == "completed":
            return (None, None)
        return (status, f"response {status}")
    if etype in ("response.failed", "response.incomplete",
                 "response.cancelled", "response.canceled"):
        err = resp.get("error")
        message = None
        if isinstance(err, dict) and isinstance(err.get("message"), str):
            message = err["message"]
        detail = resp.get("incomplete_details")
        if message is None and isinstance(detail, dict):
            message = detail.get("reason")
        if message is None and isinstance(resp.get("status"), str):
            message = resp["status"]
        return (etype, f"{etype}: {message or etype}")
    if etype == "error":
        message = ev.get("message")
        if message is None:
            err = ev.get("error")
            if isinstance(err, dict):
                message = err.get("message")
        if message is None:
            message = ev.get("code")
        return (etype, f"error: {message or 'unknown'}")
    return None


def send_keepalive(access_token, account_id, model):
    """送极简保活讯息（"only reply 1."）：请求送达对方并收到回应即算送出；回传 (status, upstream_error)。"""
    body = json.dumps({
        "model": model,
        "instructions": "",
        "input": [{"type": "message", "role": "user",
                   "content": [{"type": "input_text", "text": KEEPALIVE_PROMPT}]}],
        "stream": True,
        "store": False,
    })
    conn = HTTPSConnection(RESPONSES_HOST, timeout=KEEPALIVE_TIMEOUT_S)
    try:
        conn.request(
            "POST",
            RESPONSES_PATH,
            body=body.encode(),
            headers={
                "Authorization": f"Bearer {access_token}",
                "ChatGPT-Account-Id": account_id,
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "User-Agent": CODEX_USER_AGENT,
                "Originator": CODEX_ORIGINATOR,
                "Version": CODEX_VERSION,
                "session-id": str(uuid.uuid4()),
            },
        )
        res = conn.getresponse()
        status = res.status
        if status != 200:
            payload = res.read().decode("utf-8", "replace")
            if is_cloudflare_block(payload):
                raise UpstreamError(
                    "keepalive_failed",
                    describe_failure(status, payload),
                    status,
                )
            return status, describe_failure(status, payload)

        # 逐行读取 SSE；事件可能被切在不同 chunk
        data_lines = []
        total = 0
        for raw in res:
            total += len(raw)
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            if line == "":
                data = "\n".join(data_lines)
                data_lines = []
                if not data or data == "[DONE]":
                    continue
                try:
                    ev = json.loads(data)
                except json.JSONDecodeError:
                    continue
                terminal = classify_event(ev)
                if terminal:
                    kind, message = terminal
                    return status, (None if kind is None else message)
                continue
            if line.startswith("data:"):
                data_lines.append(line[5:].lstrip(" "))
            if total > MAX_STREAM_BYTES:
                return status, "stream exceeded 1 MiB without completion"
        return status, "stream ended without a terminal event"
    finally:
        conn.close()


# ── 单帐号巡检流程 ──────────────────────────────────────────────────────────

def needs_refresh(account, now_ms):
    return not account.get("access_token") or (
        account.get("expires_at") or 0) - now_ms < REFRESH_MARGIN_MS


def has_available_quota(usage):
    if not isinstance(usage, dict):
        return False
    windows = usage.get("windows") or []
    return all((w.get("usedPercent") or 0) < 100 for w in windows)


def run_account(account, model=DEFAULT_KEEPALIVE_MODEL):
    now_ms = int(time.time() * 1000)
    label = account.get("email") or account.get("account_id") or account["id"]
    result = {
        "id": account["id"],
        "label": label,
        "status": "failed",
        "reason": "",
        "http_status": None,
        "usage": account.get("usage"),
        "anomalies": [],
        "upstream_error": None,
        "status_update": None,
    }

    def last_run(status, reason):
        return {
            "last_run": {
                "at": datetime.now(timezone.utc).isoformat(),
                "mode": "keepalive",
                "status": status,
                "reason": reason,
                "http_status": result["http_status"],
                "upstream_error": result["upstream_error"],
            }
        }

    current = dict(account)
    if not current.get("account_id"):
        result["reason"] = "缺少 account_id，无法查询额度；请重新登录或导入补齐"
        result["anomalies"].append(result["reason"])
        result["status_update"] = {
            "usage_error": result["reason"],
            **last_run("failed", result["reason"]),
        }
        return result

    def refresh(force=False):
        nonlocal current
        creds = refresh_via_hub(current["id"], force)
        current = {**current, **{
            "access_token": creds.get("access_token") or current.get("access_token"),
            "refresh_token": creds.get("refresh_token") or current.get("refresh_token"),
            "id_token": creds.get("id_token") or current.get("id_token"),
            "expires_at": creds.get("expires_at") or 0,
            "email": creds.get("email") or current.get("email") or "",
            "plan_type": creds.get("plan_type") or current.get("plan_type") or "",
        }}

    def usage_with_retry():
        try:
            return fetch_usage(current["access_token"], current["account_id"])
        except UpstreamError as err:
            if err.status == 401:
                refresh(force=True)
                return fetch_usage(current["access_token"], current["account_id"])
            raise

    try:
        if needs_refresh(current, now_ms):
            refresh()

        usage = usage_with_retry()
        result["usage"] = usage

        w = keepalive_eligible_window(usage)
        if not w:
            result["status"] = "skipped"
            result["reason"] = (
                "窗口已开始倒数，不用再送" if usage["windows"]
                else "没有额度窗口，不用送"
            )
        else:
            status, upstream_error = send_keepalive(
                current["access_token"], current["account_id"], model
            )
            if status == 401:
                refresh(force=True)
                status, upstream_error = send_keepalive(
                    current["access_token"], current["account_id"], model
                )
            result["status"] = "sent"
            result["http_status"] = status
            result["upstream_error"] = upstream_error
            result["reason"] = (
                f"窗口 {w['name']}；对方回报错误，仍算送出：{upstream_error}"
                if upstream_error else f"窗口 {w['name']}"
            )
            time.sleep(3)
            try:
                usage = usage_with_retry()
                result["usage"] = usage
            except (UpstreamError, RuntimeError) as err:
                result["anomalies"].append(f"送保活后重新查额度失败：{err}")

        result["status_update"] = {
            "usage": result["usage"],
            "usage_error": None,
            "recover_if_ok": (
                has_available_quota(result["usage"])
                and not result["upstream_error"]
            ),
            **last_run(result["status"], result["reason"]),
        }
        return result
    except (UpstreamError, RuntimeError) as err:
        message = str(err)
        if isinstance(err, UpstreamError) and err.status is not None:
            result["http_status"] = err.status
        result["status"] = "failed"
        result["reason"] = message
        result["anomalies"].insert(0, message)
        result["status_update"] = {
            "usage_error": message,
            **last_run("failed", message),
        }
        return result


# ── 主流程 ──────────────────────────────────────────────────────────────────

def main():
    sync = hub_call("GET", "/api/codex/sync", allow_http_error=True)
    if sync.get("code") == "CODEX_DISABLED":
        print("KV 模式未启用 Codex 功能，跳过。")
        return 0
    if not sync.get("ok"):
        detail = sync.get("error") or sync.get("detail") or sync.get("title") or sync
        print(f"读取 /api/codex/sync 失败: {detail}", file=sys.stderr)
        return 1
    accounts = sync.get("accounts") or []
    if not accounts:
        print("没有启用的 Codex 帐号，跳过。")
        return 0

    raw_model = sync.get("test_model")
    model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else DEFAULT_KEEPALIVE_MODEL
    print(f"codex accounts={len(accounts)} model={model}")

    results = []
    for account in accounts:
        result = run_account(account, model)
        results.append(result)
        print(
            f"[{result['status']}] {result['label']}: {result['reason']}"
        )

    updates = [
        {"id": r["id"], **r["status_update"]}
        for r in results
        if r["status_update"]
    ]
    if updates:
        try:
            hub_call("POST", "/api/codex/status", {"updates": updates})
        except RuntimeError as err:
            print(f"额度结果写回面板失败：{err}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
