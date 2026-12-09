"""本機 mock KEY DOVE：實作 /api/codex/* 五個端點的測試替身（僅測試用）。"""

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REFRESH_MARGIN_MS = 5 * 60 * 1000


class MockHub:
    def __init__(self, proxy_password="test-pass"):
        self.proxy_password = proxy_password
        self.accounts: dict[str, dict] = {}
        self.status_updates: list[dict] = []
        self.logs: list[dict] = []
        self.oauth_payloads: list[dict] = []
        self.refresh_overrides: dict[str, dict] = {}  # id → {"status", "body"}
        self.refresh_counts: dict[str, int] = {}
        self.test_model = "gpt-6-luna"
        self.fail_threshold = 3  # 對應面板「失敗禁用門檻」（proxy_fail_threshold）
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self._thread = threading.Thread(
            target=self._server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self._thread.start()

    @property
    def url(self) -> str:
        host, port = self._server.server_address
        return f"http://{host}:{port}"

    def add_account(self, id, email, account_id, token, expires_at=None,
                    usage=None, proxy_disabled=False, fail_count=0):
        self.accounts[id] = {
            "id": id, "email": email, "account_id": account_id, "plan_type": "plus",
            "id_token": "", "access_token": token, "refresh_token": f"rt-{id}",
            "expires_at": expires_at if expires_at is not None else int(time.time() * 1000) + 3600_000,
            "enabled": 1, "proxy_disabled": 1 if proxy_disabled else 0,
            "fail_count": fail_count, "last_used_at": 0,
            "usage_json": json.dumps(usage) if usage else None,
            "usage_error": None, "last_run_json": None,
        }

    def stop(self):
        self._server.shutdown()
        self._server.server_close()

    # ── 內部 ────────────────────────────────────────────────────────────────

    def _make_handler(self):
        hub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                pass

            def _authed(self) -> bool:
                return self.headers.get("Authorization") == f"Bearer {hub.proxy_password}"

            def _body(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                if not raw:
                    return None
                try:
                    return json.loads(raw)
                except ValueError:
                    return None

            def _send(self, status, payload):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if not self._authed():
                    self._send(401, {"error": "Unauthorized"})
                    return
                if self.path == "/api/codex/sync":
                    rows = []
                    for row in hub.accounts.values():
                        if not row["enabled"]:
                            continue
                        out = dict(row)
                        out["usage"] = json.loads(out.pop("usage_json") or "null")
                        out["proxy_disabled"] = bool(out["proxy_disabled"])
                        out["enabled"] = bool(out["enabled"])
                        rows.append(out)
                    self._send(200, {"ok": True, "accounts": rows,
                                     "test_model": hub.test_model,
                                     "fail_threshold": hub.fail_threshold})
                    return
                self._send(404, {"error": "Not Found"})

            def do_POST(self):
                if not self._authed():
                    self._send(401, {"error": "Unauthorized"})
                    return
                body = self._body()
                if self.path == "/api/codex/status":
                    hub.status_updates.extend((body or {}).get("updates") or [])
                    self._send(200, {"ok": True, "updated": 1})
                    return
                if self.path == "/api/codex/logs":
                    hub.logs.append(body or {})
                    self._send(200, {"ok": True})
                    return
                if self.path == "/api/codex/accounts/oauth":
                    hub.oauth_payloads.append(body or {})
                    account_id = (body or {}).get("account_id") or f"new-{len(hub.oauth_payloads)}"
                    row = {
                        "id": f"acc-{account_id}", "email": body.get("email") or "",
                        "account_id": account_id, "plan_type": body.get("plan_type") or "",
                        "id_token": body.get("id_token") or "",
                        "access_token": body.get("access_token") or "",
                        "refresh_token": body.get("refresh_token") or "",
                        "expires_at": body.get("expires_at") or 0,
                        "enabled": 1, "proxy_disabled": 0, "fail_count": 0,
                        "last_used_at": 0, "usage_json": None, "usage_error": None,
                        "last_run_json": None,
                    }
                    hub.accounts[row["id"]] = row
                    self._send(200, {"ok": True, "id": row["id"]})
                    return
                if self.path.startswith("/api/codex/accounts/") and self.path.endswith("/refresh"):
                    self._refresh(self.path[len("/api/codex/accounts/"):-len("/refresh")],
                                  (body or {}).get("force") is True)
                    return
                self._send(404, {"error": "Not Found"})

            def _refresh(self, account_id, force):
                override = hub.refresh_overrides.get(account_id)
                if override:
                    self._send(override["status"], override["body"])
                    return
                row = hub.accounts.get(account_id)
                if row is None:
                    self._send(404, {"error": "Not Found"})
                    return
                hub.refresh_counts[account_id] = hub.refresh_counts.get(account_id, 0) + 1
                fresh = row["expires_at"] - int(time.time() * 1000) >= REFRESH_MARGIN_MS
                if not force and fresh:
                    self._send(200, self._payload(row))
                    return
                row["access_token"] = f"tok-{account_id}-{hub.refresh_counts[account_id]}"
                row["expires_at"] = int(time.time() * 1000) + 3600_000
                self._send(200, self._payload(row))

            @staticmethod
            def _payload(row):
                return {"ok": True, "account": {
                    "id": row["id"], "access_token": row["access_token"],
                    "refresh_token": row["refresh_token"], "id_token": row["id_token"],
                    "expires_at": row["expires_at"], "email": row["email"],
                    "plan_type": row["plan_type"],
                }}

        return Handler
