#!/usr/bin/env python3
"""Codex 帐号每日巡检（GitHub Actions）。

流程（对齐 gpt-checker/scripts/runner.ts，但 token 刷新统一由 key-hub 云端执行）：
  GET /api/codex/sync 取启用帐号与设定
    → 需要时 POST /api/codex/accounts/:id/refresh 换新 token（云端集中刷新）
    → GET chatgpt.com/backend-api/wham/usage 查额度（401 则强制刷新后重试一次）
    → 排程模式依窗口是否已开始倒数为条件送 "hi" 保活（SSE 读取终止事件）
    → POST /api/codex/status 整批写回额度与巡检结果
    → 仅送 hi 模式发送 Discord 通知（读取 codex 设定的 webhook）

零第三方依赖，仅使用 Python 标准库。环境变量：PAGES_URL / ADMIN_PASSWORD /
TRIGGER（schedule|manual）/ RUN_URL（可选）。
"""

import json
import math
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
DEFAULT_HI_MODEL = "gpt-6-luna"

REFRESH_MARGIN_MS = 5 * 60 * 1000
UNSTARTED_TOLERANCE_SECONDS = 10
HUB_TIMEOUT_S = 30
USAGE_TIMEOUT_S = 25
HI_TIMEOUT_S = 90
MAX_STREAM_BYTES = 1024 * 1024
HI_PROMPT = "only reply hi"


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
        return f"blocked by Cloudflare (HTTP {status})"
    compact = " ".join(body.split())[:240]
    return f"HTTP {status}: {compact}" if compact else f"HTTP {status}"


# ── key-hub 面板 API client ─────────────────────────────────────────────────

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
    error = str(res.get("error") or "refresh failed")
    if res.get("code") == "REFRESH_INVALID" or "refresh_invalid" in error:
        raise UpstreamError("refresh_invalid", error, 401)
    raise UpstreamError("refresh_failed", error)


# ── 上游直连（GHA runner 可达 chatgpt.com）──────────────────────────────────

def fetch_usage(access_token, account_id):
    """GET wham/usage → 额度快照（结构与 key-hub usage_json 契约一致）。"""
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
        if is_cloudflare_block(body):
            raise UpstreamError(
                "usage_failed",
                f"usage fetch failed: {describe_failure(err.code, body)}",
                err.code,
            ) from err
        raise UpstreamError(
            "usage_failed",
            f"usage fetch failed: {describe_failure(err.code, body)}",
            err.code,
        ) from err
    except URLError as err:
        raise UpstreamError(
            "usage_failed", f"usage request failed: {err.reason}"
        ) from err

    if status != 200:
        raise UpstreamError(
            "usage_failed", f"usage fetch failed: {describe_failure(status, body)}",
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


def hi_eligible_window(usage):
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


def send_hi(access_token, account_id, model):
    """送 hi：请求送达对方并收到回应即算送出；回传 (status, upstream_error)。"""
    body = json.dumps({
        "model": model,
        "instructions": "",
        "input": [{"type": "message", "role": "user",
                   "content": [{"type": "input_text", "text": HI_PROMPT}]}],
        "stream": True,
        "store": False,
    })
    conn = HTTPSConnection(RESPONSES_HOST, timeout=HI_TIMEOUT_S)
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
                    "hi_failed",
                    f"hi failed: {describe_failure(status, payload)}",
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


def run_account(account, mode, model):
    now_ms = int(time.time() * 1000)
    label = account.get("email") or account.get("account_id") or account["id"]
    result = {
        "id": account["id"],
        "label": label,
        "status": "failed",
        "reason": "",
        "usage": account.get("usage"),
        "anomalies": [],
        "upstream_error": None,
        "status_update": None,
    }

    current = dict(account)
    if not current.get("account_id"):
        result["reason"] = "缺少 account_id，无法查询额度；请重新登录或导入补齐"
        result["anomalies"].append(result["reason"])
        result["status_update"] = {"usage_error": result["reason"]}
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

    def last_run(status, reason):
        # last_run 只记录送 hi 流程；仅查额度模式不覆盖
        if mode != "hi":
            return {}
        return {
            "last_run": {
                "at": datetime.now(timezone.utc).isoformat(),
                "mode": mode,
                "status": status,
                "reason": reason,
                "upstream_error": result["upstream_error"],
            }
        }

    try:
        if needs_refresh(current, now_ms):
            refresh()

        usage = usage_with_retry()
        result["usage"] = usage

        if mode == "usage":
            result["status"] = "refreshed"
            result["reason"] = "已查询额度"
        else:
            w = hi_eligible_window(usage)
            if not w:
                result["status"] = "skipped"
                result["reason"] = (
                    "窗口已开始倒数，不用再送" if usage["windows"]
                    else "没有额度窗口，不用送"
                )
            else:
                status, upstream_error = send_hi(
                    current["access_token"], current["account_id"], model
                )
                if status == 401:
                    refresh(force=True)
                    status, upstream_error = send_hi(
                        current["access_token"], current["account_id"], model
                    )
                result["status"] = "sent"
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
                    result["anomalies"].append(f"送 hi 后重新查额度失败：{err}")

        result["status_update"] = {
            "usage": result["usage"],
            "usage_error": None,
            **last_run(result["status"], result["reason"]),
        }
        return result
    except (UpstreamError, RuntimeError) as err:
        message = str(err)
        result["status"] = "failed"
        result["reason"] = message
        result["anomalies"].insert(0, message)
        result["status_update"] = {
            "usage_error": message,
            **last_run("failed", message),
        }
        return result


# ── Discord 通知 ───────────────────────────────────────────────────────────

STATUS_TEXT = {
    "sent": "✅ 已送 hi",
    "skipped": "⏭️ 略过",
    "failed": "❌ 失败",
    "refreshed": "🔄 已查询",
}
COLOR = {
    "anomaly": 0xDC2626, "sent": 0x16A34A, "skipped": 0x6B7280,
    "refreshed": 0x2563EB, "failed": 0xDC2626,
}
MAX_EMBEDS = 10
MAX_EMBED_CHARS = 6000


def fmt_duration(seconds):
    if seconds is None:
        return "?"
    if seconds >= 86400:
        return f"{seconds / 86400:.1f} 天"
    if seconds >= 3600:
        return f"{seconds / 3600:.1f} 小时"
    return f"{max(0, round(seconds / 60))} 分"


def describe_usage(usage, now=None):
    if not usage:
        return "无额度资料"
    if not usage.get("windows"):
        return "无额度窗口"
    now = now or int(time.time())
    lines = []
    for w in usage["windows"]:
        left = w.get("resetAfterSeconds")
        if left is not None:
            left = left - (now - usage["fetchedAt"])
        elif w.get("resetAt") is not None:
            left = w["resetAt"] - now
        if w.get("resetAt"):
            at = f"<t:{int(w['resetAt'])}:f>"
        elif left is not None:
            at = f"<t:{now + left}:f>"
        else:
            at = "?"
        remain = round((100 - w["usedPercent"]) * 10) / 10
        lines.append(
            f"剩 **{remain}%** · {w['name']} · 重置 {at}（{fmt_duration(left)}后）"
        )
    return "\n".join(lines)


def build_discord_messages(results, run_url=None, now=None):
    now = now or int(time.time())
    ordered = sorted(results, key=lambda r: len(r["anomalies"]) > 0, reverse=True)
    embeds = []
    for r in ordered:
        anomaly = len(r["anomalies"]) > 0
        lines = [f"{STATUS_TEXT[r['status']]}：{r['reason']}", describe_usage(r["usage"], now)]
        for m in r["anomalies"]:
            if m != r["reason"]:
                lines.append(f"⚠️ {m}")
        embeds.append({
            "title": (f"⚠️ {r['label']}" if anomaly else r["label"])[:256],
            "description": "\n".join(lines)[:4000],
            "color": COLOR["anomaly"] if anomaly else COLOR[r["status"]],
        })
    def count(status):
        return sum(1 for r in results if r["status"] == status)

    anomalies = sum(1 for r in results if r["anomalies"])
    summary = (
        f"**Codex Check** 已送 {count('sent')}、略过 {count('skipped')}、"
        f"失败 {count('failed')}"
    )
    if anomalies:
        summary += f"，⚠️ 异常 {anomalies}"
    if run_url:
        summary += f"\n{run_url}"

    batches = [[]]
    size = 0
    for e in embeds:
        length = len(e["title"]) + len(e["description"])
        if len(batches[-1]) == MAX_EMBEDS or size + length > MAX_EMBED_CHARS:
            batches.append([])
            size = 0
        batches[-1].append(e)
        size += length
    return [
        {
            "content": summary if i == 0 else None,
            "embeds": batch,
            "allowed_mentions": {"parse": []},
        }
        for i, batch in enumerate(batches)
    ]


def post_discord(webhook_url, messages):
    for message in messages:
        for attempt in range(3):
            req = Request(
                webhook_url,
                data=json.dumps(message).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urlopen(req, timeout=HUB_TIMEOUT_S) as res:
                    res.read()
                break
            except HTTPError as err:
                body = err.read().decode("utf-8", "replace")
                if err.code == 429:
                    try:
                        retry_after = float(json.loads(body).get("retry_after", 1))
                    except Exception:
                        retry_after = 1
                    time.sleep(math.ceil(retry_after))
                    continue
                raise RuntimeError(
                    f"Discord webhook failed: HTTP {err.code} {body[:200]}"
                )
        else:
            raise RuntimeError("Discord webhook rate limited")


# ── 主流程 ──────────────────────────────────────────────────────────────────

def main():
    trigger = os.environ.get("TRIGGER") or "schedule"
    run_url = os.environ.get("RUN_URL") or None

    sync = hub_call("GET", "/api/codex/sync")
    if not sync.get("ok"):
        print(f"读取 /api/codex/sync 失败: {sync.get('error')}", file=sys.stderr)
        return 1
    accounts = sync.get("accounts") or []
    config = sync.get("config") or {}
    if not accounts:
        print("没有启用的 Codex 帐号，结束。")
        return 0

    # 排程固定查额度＋送 hi；手动执行依面板设定
    mode = "hi" if trigger == "schedule" else (
        "hi" if config.get("manual_mode") == "hi" else "usage"
    )
    print(f"trigger={trigger} mode={mode} accounts={len(accounts)}")

    results = []
    for account in accounts:
        result = run_account(account, mode, DEFAULT_HI_MODEL)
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
            for r in results:
                r["anomalies"].append(f"额度结果写回面板失败：{err}")

    # 只有送 hi 模式通知 Discord；仅查额度模式即使有异常也不通知
    webhook = config.get("discord_webhook_url")
    if mode == "hi" and webhook:
        try:
            post_discord(webhook, build_discord_messages(results, run_url))
        except RuntimeError as err:
            print(f"Discord 通知失败：{err}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
