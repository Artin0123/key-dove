"""本機 Responses API 代理：ThreadingHTTPServer 監聽 127.0.0.1:<port>。

規劃書第 4.2 節邊界：
  - POST /v1/responses：轉發 chatgpt.com/backend-api/codex/responses，
    stream=true 逐塊透通 SSE；stream=false 上游強制 stream，收完抽出
    response.completed 的完整 response 物件以 JSON 回傳。
  - GET /v1/models：靜態模型清單，讓各類 AI 客戶端連線驗證不報錯。
  - 僅監聽 127.0.0.1 並檢查 Host 標頭，免設本機驗證金鑰。

Sticky 帳號語意（與 API Key 輪詢不同）：
  - 固定用同一帳號；429／refresh_invalid 單次即禁用並切換下一支剩餘額度最高者，
    當次請求對新帳號重試（每支帳號單次請求最多嘗試一次）；
  - 其他非 429 錯誤不換號重試，僅累計連續失敗達 fail_threshold 才禁用；
  - 401 先經雲端強制更新後對「同一帳號」重試一次（更新失效則視為憑證失效換號）；
  - key-dove 連不上屬基礎設施問題：回 502 給客戶端，不計帳號失敗次數。
"""

import json
import threading
import time
import uuid
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

import upstream
from accounts import now_ms
from constants import DEFAULT_KEEPALIVE_MODEL, LOG_BODY_MAX_CHARS
from hub import HubError

SERVER_PORT_NOTE = "127.0.0.1"
ALLOWED_HOSTS = {"127.0.0.1", "localhost"}


def truncate_log_body(text: str | None) -> str | None:
    if not text:
        return None
    return text[:LOG_BODY_MAX_CHARS]


class ProxyContext:
    _MODELS_TTL_S = 300.0

    def __init__(self, manager, reporter, port: int, models: list | None = None):
        self.manager = manager
        self.reporter = reporter
        self.port = port
        self.models = list(models or [DEFAULT_KEEPALIVE_MODEL])
        self._models_lock = threading.Lock()
        self._cached_models: list[str] = []
        self._models_fetched_at = 0.0
        self._models_account_id = ""

    def model_list(self) -> list:
        acct = self.manager.begin_request(set())
        acct_id = acct.id if acct is not None else ""
        now = time.monotonic()
        with self._models_lock:
            if (self._cached_models and self._models_account_id == acct_id
                    and now - self._models_fetched_at < self._MODELS_TTL_S):
                discovered = list(self._cached_models)
            else:
                discovered = []
        if not discovered and acct is not None and acct.access_token:
            try:
                discovered = upstream.fetch_models(acct.access_token, acct.account_id)
            except Exception:
                discovered = []
            if discovered:
                with self._models_lock:
                    self._cached_models = list(discovered)
                    self._models_fetched_at = time.monotonic()
                    self._models_account_id = acct_id
        seen, out = set(), []
        for m in discovered + list(self.models):
            if m and m not in seen:
                seen.add(m)
                out.append(m)
        return out


class ProxyHandler(BaseHTTPRequestHandler):
    ctx: ProxyContext = None  # 由 make_server() 以子類別繫結
    protocol_version = "HTTP/1.1"
    server_version = "codex-proxy/1.0"

    def log_message(self, fmt, *args):  # 靜默：零黑窗常駐，不輸出 stderr
        pass

    # ── 回應工具 ────────────────────────────────────────────────────────────

    def _host_allowed(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        if host.split(":")[0] not in ALLOWED_HOSTS:
            return False
        sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if sec_fetch_site == "cross-site":
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            parsed = urlparse(origin)
            if parsed.scheme not in ("http", "https") or (parsed.hostname or "").lower() not in ALLOWED_HOSTS:
                return False
        return True

    def _send_json(self, status: int, payload) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        # 提早拒絕（403/404/400/502/503…）時請求 body 可能未消化，
        # 關閉連線避免殘留 bytes 被 keep-alive 迴圈誤解析成下一個 request line
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def _send_raw(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    # ── 路由 ────────────────────────────────────────────────────────────────

    def do_GET(self):
        if not self._host_allowed():
            self._send_json(403, {"error": {"message": "Host not allowed", "type": "proxy_error"}})
            return
        if self.path.split("?")[0] == "/v1/models":
            models = self.ctx.model_list()
            self._send_json(200, {
                "object": "list",
                "data": [{"id": m, "object": "model", "owned_by": "codex"} for m in models],
            })
            return
        self._send_json(404, {"error": {"message": f"Unknown path: {self.path}", "type": "proxy_error"}})

    def do_POST(self):
        if not self._host_allowed():
            self._send_json(403, {"error": {"message": "Host not allowed", "type": "proxy_error"}})
            return
        if self.path.split("?")[0] == "/v1/responses":
            self._forward_responses()
            return
        self._send_json(404, {"error": {"message": f"Unknown path: {self.path}", "type": "proxy_error"}})

    # ── /v1/responses 主流程 ────────────────────────────────────────────────

    def _read_request_body(self) -> bytes:
        """讀取請求 body：同時支援 Transfer-Encoding: chunked 與 Content-Length。"""
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            chunks = bytearray()
            while True:
                line = self.rfile.readline()
                if not line:
                    raise ValueError("chunked 請求未正常結束")
                size_str = line.split(b";", 1)[0].strip()
                try:
                    size = int(size_str, 16)
                except ValueError as err:
                    raise ValueError("無效的 chunk 大小") from err
                if size == 0:
                    while True:
                        trailer = self.rfile.readline()
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            break
                    break
                data = self.rfile.read(size)
                if len(data) < size:
                    raise ValueError("chunked 請求內容不完整")
                chunks.extend(data)
                self.rfile.readline()  # 結尾 CRLF
            return bytes(chunks)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            raise ValueError("缺少 Content-Length")
        return self.rfile.read(length)

    def _forward_responses(self):
        try:
            raw = self._read_request_body()
        except ValueError as err:
            self._send_json(400, {"error": {"message": str(err), "type": "proxy_error"}})
            return
        try:
            body_bytes, model, want_stream = upstream.prepare_request_body(raw)
        except ValueError as err:
            self._send_json(400, {"error": {"message": str(err), "type": "proxy_error"}})
            return
        req_body_log = truncate_log_body(raw.decode("utf-8", "replace"))
        client_ua = (self.headers.get("User-Agent") or "").strip()[:512] or None
        started = time.perf_counter()

        manager = self.ctx.manager
        tried: set[str] = set()
        last_label = ""
        last_switch = None  # (帳號, reason)，全數耗盡時用來決定回應碼

        while True:
            acct = manager.begin_request(tried)
            if acct is None:
                if last_switch and last_switch[1] == "429":
                    status, message = 429, "所有 Codex 帳號額度已用盡"
                else:
                    status, message = 503, "沒有可用的 Codex 帳號（請於 key-dove 來源管理啟用，或等待巡檢恢復）"
                self._send_json(status, {"error": {"message": message, "type": "proxy_error"}})
                self.ctx.reporter.submit_log({
                    "ts": now_ms(), "method": "POST", "path": "/v1/responses",
                    "model": model, "stream": want_stream, "status": status,
                    "account_label": last_label or "codex",
                    "user_agent": client_ua,
                    "error": message,
                    "req_body": req_body_log,
                    "duration_ms": int((time.perf_counter() - started) * 1000),
                })
                return
            tried.add(acct.id)
            last_label = acct.label

            # 起手前確保 token 新鮮（雲端集中更新；失效直接禁用換號）
            try:
                manager.ensure_fresh(acct)
            except HubError as err:
                if err.kind == "refresh_invalid":
                    manager.report_failure(acct, f"refresh_invalid: {err}", immediate=True)
                    last_switch = (acct.id, "refresh_invalid")
                    continue
                self._send_json(502, {"error": {
                    "message": f"key-dove 無法更新 token：{err}", "type": "proxy_error"}})
                return

            out = self._attempt_once(acct, body_bytes, want_stream, session_id=str(uuid.uuid4()))

            if out.get("action") == "switch":
                manager.report_failure(acct, out["reason"], immediate=True)
                last_switch = (acct.id, "429" if out.get("code") == "429" else "refresh_invalid")
                continue

            # 已對客戶端回應：回報成敗（客戶端斷線不計成敗）、上報日誌、結束
            if out.get("client_gone"):
                pass
            elif out.get("success"):
                manager.report_success(acct)
            else:
                manager.report_failure(acct, out.get("error") or f"HTTP {out.get('status')}")
            entry = {
                "ts": now_ms(), "method": "POST", "path": "/v1/responses",
                "model": model, "stream": want_stream, "status": int(out.get("status") or 0),
                "account_id": acct.id,
                "account_label": acct.label,
                "user_agent": client_ua,
                "error": out.get("error"),
                "req_body": req_body_log,
                "res_body": truncate_log_body(out.get("res_body")),
            }
            if out.get("ttfb_ms") is not None:
                entry["ttfb_ms"] = int(out["ttfb_ms"])
            entry["duration_ms"] = int((time.perf_counter() - started) * 1000)
            self.ctx.reporter.submit_log(entry)
            return

    def _attempt_once(self, acct, body_bytes: bytes, want_stream: bool, session_id: str) -> dict:
        """對單一帳號嘗試一次（401 例外：雲端強制更新後同帳號再試一次）。"""
        res = None
        ttfb_ms = None
        for attempt in (0, 1):
            t0 = time.perf_counter()
            conn = upstream.open_upstream()
            try:
                conn.request("POST", upstream.RESPONSES_PATH, body=body_bytes,
                             headers=upstream.build_headers(acct, session_id))
                res = conn.getresponse()
            except (OSError, HTTPException) as err:
                was_pooled = getattr(conn, "_from_pool", False)
                conn.close()
                if was_pooled:
                    conn = upstream.open_upstream()
                    try:
                        conn.request("POST", upstream.RESPONSES_PATH, body=body_bytes,
                                     headers=upstream.build_headers(acct, session_id))
                        res = conn.getresponse()
                    except (OSError, HTTPException) as err2:
                        conn.close()
                        return self._responded(502, error=f"upstream connection failed: {err2}")
                else:
                    return self._responded(502, error=f"upstream connection failed: {err}")
            ttfb_ms = (time.perf_counter() - t0) * 1000
            if res.status == 401 and attempt == 0:
                will_close = getattr(res, "will_close", True)
                try:
                    res.read()
                except (OSError, HTTPException) as err:
                    res.close()
                    conn.close()
                    return self._responded(502, error=f"upstream read failed: {err}")
                res.close()
                if will_close:
                    conn.close()
                else:
                    upstream.release_upstream(conn)
                try:
                    self.ctx.manager.ensure_fresh(acct, force=True)
                except HubError as err:
                    if err.kind == "refresh_invalid":
                        return {"action": "switch", "code": "refresh_invalid",
                                "reason": f"refresh_invalid: {err}"}
                    return self._responded(502, error=f"key-dove 無法更新 token：{err}")
                continue
            break

        if res.status == 429:
            will_close = getattr(res, "will_close", True)
            try:
                body = res.read()
            except (OSError, HTTPException) as err:
                res.close()
                conn.close()
                self._send_json(502, {"error": {"message": f"upstream read failed: {err}", "type": "upstream_error"}})
                return self._responded(502, error=f"upstream read failed: {err}")
            res.close()
            if will_close:
                conn.close()
            else:
                upstream.release_upstream(conn)
            return {"action": "switch", "code": "429",
                    "reason": upstream.describe_failure(429, body.decode("utf-8", "replace"))}

        if res.status != 200:
            will_close = getattr(res, "will_close", True)
            try:
                body = res.read()
            except (OSError, HTTPException) as err:
                res.close()
                conn.close()
                self._send_json(502, {"error": {"message": f"upstream read failed: {err}", "type": "upstream_error"}})
                return self._responded(502, error=f"upstream read failed: {err}")
            res.close()
            if will_close:
                conn.close()
            else:
                upstream.release_upstream(conn)
            text = body.decode("utf-8", "replace")
            self._send_raw(res.status, "application/json; charset=utf-8", body)
            return self._responded(res.status, error=upstream.describe_failure(res.status, text),
                                   res_body=text)

        if want_stream:
            return self._stream_forward(conn, res, ttfb_ms)
        return self._collect_forward(conn, res, ttfb_ms)

    def _stream_forward(self, conn, res, ttfb_ms: float) -> dict:
        """SSE 逐塊透通；邊透通邊擷取終止事件的 response 物件供日誌上報。"""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        terminal_ok = None
        terminal_payload = None
        error_summary = None
        client_gone = False
        data_lines: list[str] = []
        pending_bytes = 0
        try:
            for raw in res:
                try:
                    self.wfile.write(raw)
                    pending_bytes += len(raw)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    client_gone = True
                    break
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if line == "":
                    try:
                        self.wfile.flush()
                        pending_bytes = 0
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        client_gone = True
                        break
                    data = "\n".join(data_lines)
                    data_lines = []
                    if data and data != "[DONE]":
                        try:
                            ev = json.loads(data)
                        except ValueError:
                            ev = None
                        if isinstance(ev, dict):
                            terminal = upstream.classify_terminal_event(ev)
                            if terminal is not None:
                                terminal_ok, terminal_payload, error_summary = terminal
                else:
                    if pending_bytes >= 4096:
                        try:
                            self.wfile.flush()
                            pending_bytes = 0
                        except (BrokenPipeError, ConnectionResetError, OSError):
                            client_gone = True
                            break
                    if line.startswith("data:"):
                        data_lines.append(line[5:].lstrip(" "))
            if not client_gone and pending_bytes > 0:
                try:
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    client_gone = True
        except (BrokenPipeError, ConnectionResetError, OSError):
            client_gone = True
        finally:
            will_close = getattr(res, "will_close", True)
            if not client_gone and not will_close:
                upstream.release_upstream(conn)
            else:
                conn.close()

        res_body = json.dumps(terminal_payload, ensure_ascii=False) if terminal_payload is not None else None
        return self._responded(
            200,
            success=terminal_ok is True,
            error=error_summary or (None if terminal_ok is not None
                                    else "stream ended without a terminal event"),
            res_body=res_body,
            ttfb_ms=ttfb_ms,
            client_gone=client_gone,
        )

    def _collect_forward(self, conn, res, ttfb_ms: float) -> dict:
        """非串流：上游收完 SSE，抽出終止事件的 response 物件以 JSON 回傳。"""
        terminal = None
        data_lines: list[str] = []
        try:
            for ev in upstream.iter_sse_events(res):
                t = upstream.classify_terminal_event(ev)
                if t is not None:
                    terminal = t
                    break
        finally:
            conn.close()

        if terminal is None:
            self._send_json(502, {"error": {
                "message": "stream ended without a terminal event", "type": "upstream_error"}})
            return self._responded(502, error="stream ended without a terminal event", ttfb_ms=ttfb_ms)

        is_ok, payload, error_summary = terminal
        res_body = json.dumps(payload, ensure_ascii=False)
        if is_ok:
            self._send_json(200, payload)
            return self._responded(200, success=True, res_body=res_body, ttfb_ms=ttfb_ms)
        # failed/incomplete/cancelled：照實回傳 response 物件（status=failed），計一次失敗
        if payload.get("type") == "error" or (error_summary or "").startswith("error:"):
            self._send_json(502, {"error": payload})
            return self._responded(502, error=error_summary, res_body=res_body, ttfb_ms=ttfb_ms)
        self._send_json(200, payload)
        return self._responded(200, success=False, error=error_summary,
                                res_body=res_body, ttfb_ms=ttfb_ms)

    @staticmethod
    def _responded(status: int, success: bool = False, error: str | None = None,
                   res_body: str | None = None, ttfb_ms: float | None = None,
                   client_gone: bool = False) -> dict:
        return {
            "action": "responded", "status": status, "success": success,
            "error": error, "res_body": res_body, "ttfb_ms": ttfb_ms,
            "client_gone": client_gone,
        }


def make_server(ctx: ProxyContext) -> ThreadingHTTPServer:
    handler = type("BoundProxyHandler", (ProxyHandler,), {"ctx": ctx})
    server = ThreadingHTTPServer((SERVER_PORT_NOTE, ctx.port), handler)
    server.daemon_threads = True
    return server
