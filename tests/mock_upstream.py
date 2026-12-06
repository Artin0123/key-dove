"""本機 mock chatgpt.com 上游：/backend-api/codex/responses 與 wham/usage 測試替身。"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class MockUpstream:
    def __init__(self):
        self.tokens: dict[str, dict] = {}   # access_token → {"email", "account_id"}
        self.flags: dict[str, dict] = {}    # access_token → {"status": 429} 由測試動態設定
        self.usage: dict[str, dict] = {}    # access_token → wham/usage payload
        self.requests: list[dict] = []      # 每次回應成功的請求紀錄（headers + body）
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self._thread = threading.Thread(
            target=self._server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self._thread.start()

    @property
    def port(self) -> int:
        return self._server.server_address[1]

    def allow(self, token, email="a@example.com", account_id="acc-a"):
        self.tokens[token] = {"email": email, "account_id": account_id}

    def stop(self):
        self._server.shutdown()
        self._server.server_close()

    def _make_handler(self):
        up = self

        class Handler(BaseHTTPRequestHandler):
            # HTTP/1.0：回應不帶 Content-Length，讀到 EOF 為止（模擬 SSE 串流結束）
            protocol_version = "HTTP/1.0"

            def log_message(self, fmt, *args):
                pass

            def _token(self):
                auth = self.headers.get("Authorization") or ""
                return auth[7:] if auth.startswith("Bearer ") else ""

            def _send_json(self, status, payload):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                token = self._token()
                if token not in up.tokens:
                    self._send_json(401, {"error": "Unauthorized"})
                    return
                if self.path == "/backend-api/wham/usage":
                    self._send_json(200, up.usage.get(token) or {
                        "plan_type": "plus",
                        "rate_limit": {
                            "primary_window": {"used_percent": 10, "limit_window_seconds": 18000,
                                                "reset_at": 999, "reset_after_seconds": 18000},
                            "secondary_window": {"used_percent": 20, "limit_window_seconds": 604800,
                                                 "reset_at": 999, "reset_after_seconds": 604800},
                        },
                    })
                    return
                self._send_json(404, {"error": "Not Found"})

            def do_POST(self):
                if self.path != "/backend-api/codex/responses":
                    self._send_json(404, {"error": "Not Found"})
                    return
                token = self._token()
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw)
                except ValueError:
                    body = {}
                if token in up.flags:
                    self._send_json(up.flags[token].get("status", 429),
                                    {"error": up.flags[token].get("error", "quota exhausted")})
                    return
                if token not in up.tokens:
                    self._send_json(401, {"error": "Unauthorized"})
                    return
                up.requests.append({"headers": dict(self.headers), "body": body})
                model = body.get("model", "")
                # 逐塊送 SSE，驗證透傳與跨 chunk 事件合併
                events = [
                    {"type": "response.created", "response": {"id": "resp_1", "status": "in_progress"}},
                    {"type": "response.output_text.delta", "delta": "hello "},
                    {"type": "response.completed", "response": {
                        "id": "resp_1", "status": "completed", "model": model,
                        "output": []}},
                ]
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                try:
                    for ev in events:
                        data = json.dumps(ev)
                        chunk = f"event: {ev['type']}\ndata: {data}\n\n".encode()
                        half = len(chunk) // 2
                        self.wfile.write(chunk[:half])
                        self.wfile.flush()
                        self.wfile.write(chunk[half:])
                        self.wfile.flush()
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                except OSError:
                    pass  # 客户端已断线，测试场景下正常

        return Handler
