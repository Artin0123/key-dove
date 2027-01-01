"""整合測試：mock KEY DOVE + mock 上游，端對端驗證代理轉發、Sticky 故障轉移、
狀態回寫與日誌上報（永不使用真實帳號或金鑰）。"""

import json
import os
import sys
import threading
import time
import unittest
from http.client import HTTPConnection
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # api-test/
sys.path.insert(0, os.path.join(ROOT, "codex-proxy"))                # 本機代理模組
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))       # tests/ → mock_hub

import cache
import proxy
import upstream
import config
import hub as hub_mod
import oauth
from accounts import AccountManager
from mock_hub import MockHub
from mock_upstream import MockUpstream

FUTURE_MS = int(time.time() * 1000) + 3600_000


def usage_payload(primary_used, secondary_used=10):
    return {
        "fetchedAt": 1765000000, "planType": "plus",
        "windows": [
            {"name": "primary", "usedPercent": primary_used, "windowSeconds": 18000,
             "resetAt": 1765018000, "resetAfterSeconds": 18000},
            {"name": "secondary", "usedPercent": secondary_used, "windowSeconds": 604800,
             "resetAt": 1765600000, "resetAfterSeconds": 604800},
        ],
    }


class ProxyTestBase(unittest.TestCase):
    def setUp(self):
        self.hub = MockHub()
        self.up = MockUpstream()
        self._orig = (upstream._conn_factory, upstream.RESPONSES_HOST, upstream.USAGE_URL)
        upstream._conn_factory = HTTPConnection
        upstream.RESPONSES_HOST = f"127.0.0.1:{self.up.port}"
        upstream.USAGE_URL = f"http://127.0.0.1:{self.up.port}/backend-api/wham/usage"

        self.client = hub_mod.HubClient(self.hub.url, "test-pass")
        self.reporter = hub_mod.Reporter(self.client)
        self.manager = AccountManager(3, hub_client=self.client)

        def on_disable(account_id, fail_count, reason):
            from accounts import now_ms
            self.reporter.submit_status({
                "id": account_id,
                "proxy_disabled": True,
                "fail_count": fail_count,
                "last_used_at": now_ms(),
                "usage_error": (reason or "proxy failure")[:500],
            })

        self.manager.on_disable = on_disable
        self.ctx = proxy.ProxyContext(self.manager, self.reporter, 0)
        self.server = proxy.make_server(self.ctx)
        self.port = self.server.server_address[1]
        threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    def tearDown(self):
        (upstream._conn_factory, upstream.RESPONSES_HOST, upstream.USAGE_URL) = self._orig
        self.server.shutdown()
        self.server.server_close()
        self.hub.stop()
        self.up.stop()

    # ── 工具 ────────────────────────────────────────────────────────────────

    def add_account(self, id, email, token, primary_used=10, expires_at=FUTURE_MS):
        self.hub.add_account(id, email, f"accid-{id}", token,
                             expires_at=expires_at, usage=usage_payload(primary_used))
        self.up.allow(token, email=email, account_id=f"accid-{id}")

    def sync(self):
        rows, model, threshold = self.client.sync()
        self.manager.reset_from_sync(rows, fail_threshold=threshold)

    def post(self, payload, host=None, path="/v1/responses", method="POST", extra_headers=None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=15)
        body = json.dumps(payload).encode() if payload is not None else b""
        headers = {"Content-Type": "application/json", "Content-Length": str(len(body))}
        if host:
            headers["Host"] = host
        if extra_headers:
            headers.update(extra_headers)
        conn.request(method, path, body=body, headers=headers)
        res = conn.getresponse()
        data = res.read()
        ctype = res.headers.get("Content-Type") or ""
        conn.close()
        return res.status, data, ctype

    def header(self, req, name):
        """http.client 會將標頭名正規化（如 ChatGPT-Account-Id → Chatgpt-Account-Id）。"""
        for key, value in req["headers"].items():
            if key.lower() == name.lower():
                return value
        return None

    def fail_count(self, account_id) -> int:
        with self.manager.lock:
            return self.manager.accounts[account_id].fail_count

    def wait_until(self, cond, timeout=5):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if cond():
                return True
            time.sleep(0.05)
        return False

    def request_body(self, model="gpt-5-codex", stream=False):
        return {
            "model": model,
            "instructions": "You are helpful.",
            "input": [{"type": "message", "role": "user",
                       "content": [{"type": "input_text", "text": "hi"}]}],
            "stream": stream,
        }


class TestProxyEndpoints(ProxyTestBase):
    def test_models_static_list(self):
        status, data, _ = self.post(None, path="/v1/models", method="GET")
        self.assertEqual(status, 200)
        payload = json.loads(data)
        self.assertEqual(payload["object"], "list")
        ids = [m["id"] for m in payload["data"]]
        self.assertEqual(ids, ["gpt-6-luna"])

    def test_models_parse_filters_visibility(self):
        parsed = upstream.parse_models({
            "models": [
                {"slug": "gpt-6.2-astra", "visibility": "list", "supported_in_api": False},
                {"slug": "hidden-usable", "visibility": "hide", "supported_in_api": True},
                {"slug": "disabled-none", "visibility": "none", "supported_in_api": True},
                {"slug": "gpt-5.6-luna", "visibility": "list", "supported_in_api": True},
                {"slug": "gpt-6.2-astra", "visibility": "list", "supported_in_api": False},
            ]
        })
        self.assertEqual(parsed, ["gpt-6.2-astra", "hidden-usable", "gpt-5.6-luna"])

    def test_host_header_check(self):
        status, _, _ = self.post(self.request_body(), host="evil.example.com")
        self.assertEqual(status, 403)

    def test_unknown_path_404(self):
        status, _, _ = self.post(self.request_body(), path="/v1/chat/completions")
        self.assertEqual(status, 404)

    def test_no_accounts_503(self):
        status, data, _ = self.post(self.request_body())
        self.assertEqual(status, 503)
        self.assertIn("沒有可用的", json.loads(data)["error"]["message"])

    def test_invalid_json_body_400(self):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=10)
        body = b"not-json"
        conn.request("POST", "/v1/responses", body=body,
                     headers={"Content-Type": "application/json",
                              "Content-Length": str(len(body))})
        res = conn.getresponse()
        self.assertEqual(res.status, 400)
        res.read()
        conn.close()


class TestForwarding(ProxyTestBase):
    def test_nonstream_success_extracts_response(self):
        self.add_account("acc-a", "a@example.com", "tok-a", primary_used=10)
        self.sync()
        status, data, ctype = self.post(
            self.request_body(stream=False),
            extra_headers={"User-Agent": "OpenAI/Python 1.0"},
        )
        self.assertEqual(status, 200)
        self.assertIn("application/json", ctype)
        payload = json.loads(data)
        self.assertEqual(payload["status"], "completed")
        self.assertEqual(payload["model"], "gpt-5-codex")

        # 上游必帶標頭與 body 預設值
        self.wait_until(lambda: len(self.up.requests) >= 1)
        req = self.up.requests[0]
        self.assertEqual(self.header(req, "Originator"), "codex_cli_rs")
        self.assertEqual(self.header(req, "Version"), "0.155.1")
        self.assertEqual(self.header(req, "User-Agent"), "codex_cli_rs/0.155.1")
        self.assertTrue(self.header(req, "session-id"))
        self.assertEqual(self.header(req, "Authorization"), "Bearer tok-a")
        self.assertEqual(self.header(req, "ChatGPT-Account-Id"), "accid-acc-a")
        self.assertIs(req["body"]["stream"], True)      # 上游一律收 SSE
        self.assertIs(req["body"]["store"], False)
        self.assertEqual(req["body"]["model"], "gpt-5-codex")

        # 日誌上報（fire-and-forget）
        self.assertTrue(self.wait_until(lambda: len(self.hub.logs) >= 1))
        entry = self.hub.logs[0]
        self.assertEqual(entry["account_id"], "acc-a")
        self.assertEqual(entry["account_label"], "a@example.com")
        self.assertNotIn("client_ip", entry)
        self.assertEqual(entry["user_agent"], "OpenAI/Python 1.0")
        self.assertEqual(entry["model"], "gpt-5-codex")
        self.assertIs(entry["stream"], False)           # 記客戶端原始要求
        self.assertEqual(entry["status"], 200)
        self.assertIn("completed", entry["res_body"])
        self.assertGreater(self.manager.accounts["acc-a"].last_used_at, 0)

    def test_stream_passthrough(self):
        self.add_account("acc-a", "a@example.com", "tok-a")
        self.sync()
        status, data, ctype = self.post(self.request_body(stream=True))
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", ctype)
        text = data.decode()
        self.assertIn("data: {\"type\": \"response.completed\"", text)
        self.assertIn("[DONE]", text)
        self.wait_until(lambda: len(self.hub.logs) >= 1)
        self.assertIs(self.hub.logs[0]["stream"], True)

    def test_chunked_request_body(self):
        self.add_account("acc-a", "a@example.com", "tok-a")
        self.sync()
        raw = json.dumps(self.request_body(stream=False)).encode("utf-8")
        chunked = (
            f"{len(raw[:12]):x}\r\n".encode() + raw[:12] + b"\r\n"
            + f"{len(raw[12:]):x}\r\n".encode() + raw[12:] + b"\r\n"
            + b"0\r\n\r\n"
        )
        conn = HTTPConnection("127.0.0.1", self.port, timeout=15)
        conn.putrequest("POST", "/v1/responses")
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Transfer-Encoding", "chunked")
        conn.endheaders()
        conn.send(chunked)
        res = conn.getresponse()
        data = res.read()
        conn.close()
        self.assertEqual(res.status, 200)
        self.assertEqual(json.loads(data)["status"], "completed")

    def test_429_failover_to_next_account(self):
        self.add_account("acc-a", "a@example.com", "tok-a", primary_used=10)
        self.add_account("acc-b", "b@example.com", "tok-b", primary_used=30)
        self.sync()
        self.assertEqual(self.manager.active_id, "acc-a")
        self.up.flags["tok-a"] = {"status": 429}

        status, data, _ = self.post(self.request_body())
        self.assertEqual(status, 200)
        self.assertTrue(self.wait_until(lambda: len(self.up.requests) >= 1))
        self.assertEqual(self.header(self.up.requests[0], "Authorization"), "Bearer tok-b")

        # 禁用事件背景寫回 D1（429 單次即觸發）
        self.assertTrue(self.wait_until(lambda: any(
            u.get("id") == "acc-a" and u.get("proxy_disabled") is True
            for u in self.hub.status_updates)))
        update = next(u for u in self.hub.status_updates if u.get("id") == "acc-a")
        self.assertGreaterEqual(update["fail_count"], 1)
        self.assertGreater(update["last_used_at"], 0)
        self.assertTrue(update["usage_error"])

        with self.manager.lock:
            self.assertTrue(self.manager.accounts["acc-a"].proxy_disabled)
            self.assertEqual(self.manager.active_id, "acc-b")

    def test_429_all_accounts_returns_429(self):
        self.add_account("acc-a", "a@example.com", "tok-a")
        self.add_account("acc-b", "b@example.com", "tok-b")
        self.sync()
        self.up.flags["tok-a"] = {"status": 429}
        self.up.flags["tok-b"] = {"status": 429}
        status, data, _ = self.post(self.request_body())
        self.assertEqual(status, 429)
        self.assertTrue(self.wait_until(lambda: len(self.hub.logs) >= 1))
        self.assertEqual(self.hub.logs[0]["status"], 429)

    def test_stale_token_preflight_refresh(self):
        self.add_account("acc-a", "a@example.com", "tok-a",
                         expires_at=int(time.time() * 1000) - 1000)  # 已過期
        self.up.tokens.pop("tok-a")  # 舊 token 上游一律 401
        self.up.allow("tok-acc-a-1", email="a@example.com", account_id="accid-acc-a")
        self.sync()
        status, data, _ = self.post(self.request_body())
        self.assertEqual(status, 200)
        self.assertEqual(self.hub.refresh_counts.get("acc-a"), 1)
        self.assertEqual(self.up.requests[0]["headers"].get("Authorization"),
                         "Bearer tok-acc-a-1")

    def test_401_midflight_force_refresh(self):
        self.add_account("acc-a", "a@example.com", "tok-a")  # token 未過期但上游已撤銷
        self.up.tokens.pop("tok-a")
        self.up.allow("tok-acc-a-1", email="a@example.com", account_id="accid-acc-a")
        self.sync()
        status, data, _ = self.post(self.request_body())
        self.assertEqual(status, 200)
        self.assertEqual(self.hub.refresh_counts.get("acc-a"), 1)  # 起手不需換，401 後強刷一次

    def test_refresh_invalid_disables_and_switches(self):
        self.add_account("acc-a", "a@example.com", "tok-a",
                         expires_at=int(time.time() * 1000) - 1000)
        self.add_account("acc-b", "b@example.com", "tok-b")
        self.hub.refresh_overrides["acc-a"] = {
            "status": 401,
            "body": {"error": "refresh_invalid: refresh_token_reused",
                     "code": "REFRESH_INVALID"},
        }
        self.sync()
        status, data, _ = self.post(self.request_body())
        self.assertEqual(status, 200)
        self.assertEqual(self.header(self.up.requests[0], "Authorization"), "Bearer tok-b")
        self.assertTrue(self.wait_until(lambda: any(
            u.get("id") == "acc-a" and u.get("proxy_disabled") is True
            for u in self.hub.status_updates)))

    def test_consecutive_failures_reach_threshold(self):
        self.manager.fail_threshold = 3
        self.add_account("acc-a", "a@example.com", "tok-a")
        self.add_account("acc-b", "b@example.com", "tok-b")
        self.sync()
        self.up.flags["tok-a"] = {"status": 500}

        # 前 2 次：500 透通、不禁用、不換號（帳號回報在回應之後，須等狀態就位）
        for expected in (1, 2):
            status, _, _ = self.post(self.request_body())
            self.assertEqual(status, 500)
            self.assertTrue(self.wait_until(lambda: self.fail_count("acc-a") == expected))
        self.assertEqual(self.hub.refresh_counts.get("acc-a", 0), 0)
        self.assertFalse(any(u.get("id") == "acc-a" for u in self.hub.status_updates))

        # 第 3 次達門檻 → 禁用寫回，且本回應仍為 500
        status, _, _ = self.post(self.request_body())
        self.assertEqual(status, 500)
        self.assertTrue(self.wait_until(lambda: any(
            u.get("id") == "acc-a" and u.get("proxy_disabled") is True
            for u in self.hub.status_updates)))
        with self.manager.lock:
            self.assertEqual(self.manager.active_id, "acc-b")

    def test_sync_applies_panel_fail_threshold(self):
        """同步雲端時，面板「失敗禁用門檻」即時覆寫本機門檻（不需重啓）。"""
        self.add_account("acc-a", "a@example.com", "tok-a")
        self.hub.fail_threshold = 2
        self.sync()
        self.assertEqual(self.manager.fail_threshold, 2)
        # 門檻 2 生效：第 2 次失敗即禁用
        self.up.flags["tok-a"] = {"status": 500}
        self.post(self.request_body())
        self.assertTrue(self.wait_until(lambda: self.fail_count("acc-a") == 1))
        self.post(self.request_body())
        self.assertTrue(self.wait_until(lambda: any(
            u.get("id") == "acc-a" and u.get("proxy_disabled") is True
            for u in self.hub.status_updates)))

    def test_success_resets_fail_count(self):
        self.manager.fail_threshold = 3
        self.add_account("acc-a", "a@example.com", "tok-a")
        self.add_account("acc-b", "b@example.com", "tok-b")
        self.sync()
        self.up.flags["tok-a"] = {"status": 500}
        self.post(self.request_body())
        self.post(self.request_body())
        self.assertTrue(self.wait_until(lambda: self.fail_count("acc-a") == 2))
        self.up.flags.pop("tok-a")  # 恢復
        self.post(self.request_body())
        self.assertTrue(self.wait_until(lambda: self.fail_count("acc-a") == 0))
        self.assertFalse(any(u.get("id") == "acc-a" for u in self.hub.status_updates))


class TestAccountManager(unittest.TestCase):
    @staticmethod
    def make_rows():
        return [
            {"id": "acc-a", "email": "a@example.com", "account_id": "accid-a",
             "access_token": "tok-a", "expires_at": FUTURE_MS,
             "usage": usage_payload(12)},
            {"id": "acc-b", "email": "b@example.com", "account_id": "accid-b",
             "access_token": "tok-b", "expires_at": FUTURE_MS,
             "usage": usage_payload(5)},
        ]

    def test_hint_used_when_valid(self):
        m = AccountManager(3)
        m.reset_from_sync(self.make_rows(), active_hint="acc-a")
        self.assertEqual(m.active_id, "acc-a")

    def test_reset_from_sync_applies_fail_threshold(self):
        """面板「失敗禁用門檻」隨帳號同一把鎖落地；不傳則維持原值（啟動到首次同步前用預設 3）。"""
        m = AccountManager(3)
        m.reset_from_sync(self.make_rows(), fail_threshold=2)
        self.assertEqual(m.fail_threshold, 2)
        m.reset_from_sync(self.make_rows())  # 未帶門檻 → 不覆寫
        self.assertEqual(m.fail_threshold, 2)

    def test_fallback_picks_highest_remaining(self):
        m = AccountManager(3)
        m.reset_from_sync(self.make_rows(), active_hint="acc-z")
        self.assertEqual(m.active_id, "acc-b")  # B 用 5% → 剩餘 95% 最高

    def test_none_usage_treated_as_100_percent(self):
        rows = self.make_rows()
        rows.append({"id": "acc-c", "email": "c@example.com", "account_id": "accid-c",
                     "access_token": "tok-c", "expires_at": FUTURE_MS, "usage": None})
        m = AccountManager(3)
        m.reset_from_sync(rows)
        self.assertEqual(m.active_id, "acc-c")  # 無額度資料視為 100% 剩餘

    def test_disabled_hint_falls_back(self):
        rows = self.make_rows()
        rows[0]["proxy_disabled"] = True
        m = AccountManager(3)
        m.reset_from_sync(rows, active_hint="acc-a")
        self.assertEqual(m.active_id, "acc-b")

    def test_begin_request_excludes_tried(self):
        m = AccountManager(3)
        m.reset_from_sync(self.make_rows(), active_hint="acc-a")
        acct = m.begin_request({"acc-a"})
        self.assertEqual(acct.id, "acc-b")
        self.assertEqual(m.active_id, "acc-b")
        self.assertIsNone(m.begin_request({"acc-a", "acc-b"}))

    def test_immediate_disable_switches_active(self):
        m = AccountManager(3)
        m.reset_from_sync(self.make_rows(), active_hint="acc-a")
        events = []
        m.on_disable = lambda id, fc, reason: events.append((id, fc, reason))
        with m.lock:
            acct = m.accounts["acc-a"]
        disabled = m.report_failure(acct, "429 quota", immediate=True)
        self.assertTrue(disabled)
        self.assertEqual(events[0][0], "acc-a")
        self.assertEqual(m.active_id, "acc-b")

    def test_snapshot_statuses(self):
        rows = self.make_rows()
        rows[1]["proxy_disabled"] = True
        m = AccountManager(3)
        m.reset_from_sync(rows, active_hint="acc-a")
        snap = {r["id"]: r for r in m.snapshot()}
        self.assertEqual(snap["acc-a"]["status"], "使用中")
        self.assertEqual(snap["acc-b"]["status"], "已停用")
        self.assertEqual(snap["acc-a"]["primary"], "88%")  # 顯示剩餘 %
        self.assertEqual(snap["acc-a"]["secondary"], "90%")


class TestHubClient(unittest.TestCase):
    def test_missing_config_raises(self):
        client = hub_mod.HubClient("", "")
        with self.assertRaises(hub_mod.HubError) as ctx:
            client.sync()
        self.assertEqual(ctx.exception.kind, "network")

    def test_sync_returns_fail_threshold(self):
        """同步回應帶出面板「失敗禁用門檻」，原值透傳（不回退、不粉飾）。"""
        hub = MockHub()
        try:
            client = hub_mod.HubClient(hub.url, "test-pass")
            hub.fail_threshold = 5
            _, _, threshold = client.sync()
            self.assertEqual(threshold, 5)
            hub.fail_threshold = 1
            _, _, threshold = client.sync()
            self.assertEqual(threshold, 1)
        finally:
            hub.stop()

    def test_unauthorized_maps_to_network_error(self):
        hub = MockHub(proxy_password="right-pass")
        try:
            client = hub_mod.HubClient(hub.url, "wrong-pass")
            with self.assertRaises(hub_mod.HubError) as ctx:
                client.sync()
            self.assertEqual(ctx.exception.kind, "network")
            self.assertEqual(ctx.exception.status, 401)
        finally:
            hub.stop()


class TestConfig(unittest.TestCase):
    def test_roundtrip_and_defaults(self):
        with mock.patch("config.config_path",
                        return_value=os.path.join(self.__class__.__name__ + "-tmp-config.json")):
            try:
                cfg = config.load()
                self.assertEqual(cfg["port"], 18787)
                cfg.update({"hub_url": "https://hub.example.com/",
                            "proxy_password": "pw", "port": 9000,
                            "active_account_id": "acc-a"})
                config.save(cfg)
                loaded = config.load()
                self.assertEqual(loaded["hub_url"], "https://hub.example.com")  # 去尾斜線
                self.assertEqual(loaded["port"], 9000)
                self.assertEqual(loaded["active_account_id"], "acc-a")
                config.set_active_account("acc-b")
                self.assertEqual(config.load()["active_account_id"], "acc-b")
                self.assertEqual(config.load()["port"], 9000)  # 其他欄位不受影響
            finally:
                if os.path.exists(config.config_path()):
                    os.remove(config.config_path())

    def test_ensure_exists_creates_default_file(self):
        tmp = os.path.join(self.__class__.__name__ + "-ensure-config.json")
        with mock.patch("config.config_path", return_value=tmp):
            try:
                self.assertFalse(os.path.exists(tmp))
                created = config.ensure_exists()
                self.assertEqual(created, tmp)
                self.assertTrue(os.path.exists(tmp))
                with open(tmp, "r", encoding="utf-8") as fh:
                    raw = json.load(fh)
                self.assertEqual(set(raw.keys()), set(config.CONFIG_KEYS))
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)


class TestOAuthHelpers(unittest.TestCase):
    def test_pkce(self):
        verifier, challenge = oauth.make_pkce()
        self.assertEqual(len(verifier), 43)
        import base64, hashlib
        expected = base64.urlsafe_b64encode(
            hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        self.assertEqual(challenge, expected)

    def test_wait_for_callback_cancel(self):
        """取消事件被設定：立即抛 OAuthCancelled（不等到逾時）並關閉 server。"""
        srv = oauth._CallbackServer(expected_state="s")
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(oauth.OAuthCancelled):
            oauth.wait_for_callback(timeout_s=5, expected_state="s", server=srv, cancel=cancel)
        # 逾時路徑不變：無 callback 且未取消 → OAuthError
        srv2 = oauth._CallbackServer(expected_state="s")
        with self.assertRaises(oauth.OAuthError) as ctx:
            oauth.wait_for_callback(timeout_s=0.2, expected_state="s", server=srv2)
        self.assertNotIsInstance(ctx.exception, oauth.OAuthCancelled)

    def test_authorize_url_params(self):
        url = oauth.build_authorize_url("challenge", state="test-state-123")
        self.assertIn("code_challenge=challenge", url)
        self.assertIn("code_challenge_method=S256", url)
        self.assertIn("response_type=code", url)
        self.assertIn("state=test-state-123", url)
        self.assertIn("originator=codex_cli_rs", url)
        self.assertIn("id_token_add_organizations=true", url)
        self.assertIn("codex_cli_simplified_flow=true", url)
        self.assertIn("scope=openid+email+profile+offline_access", url)
        self.assertIn("redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback", url)

    def test_build_cpa_fields_from_claims(self):
        import base64
        payload = {
            "email": "user@example.com",
            "exp": 1765000000,
            "https://api.openai.com/auth": {
                "chatgpt_account_id": "acct-123",
                "chatgpt_plan_type": "plus",
            },
        }
        segment = base64.urlsafe_b64encode(
            json.dumps(payload).encode()).decode().rstrip("=")
        tokens = {
            "access_token": "at", "refresh_token": "rt",
            "id_token": f"header.{segment}.sig", "expires_in": 3600,
        }
        fields = oauth.build_cpa_fields(tokens)
        self.assertEqual(fields["account_id"], "acct-123")
        self.assertEqual(fields["email"], "user@example.com")
        self.assertEqual(fields["plan_type"], "plus")
        self.assertEqual(fields["type"], "codex")
        self.assertGreater(fields["expires_at"], int(time.time() * 1000))

    def test_build_cpa_fields_requires_account_id(self):
        with self.assertRaises(oauth.OAuthError):
            oauth.build_cpa_fields({"access_token": "at", "refresh_token": "rt"})

    def test_exchange_code_error(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                body = json.dumps({"error": "invalid_grant"}).encode()
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with mock.patch.object(oauth, "TOKEN_URL",
                                   f"http://127.0.0.1:{server.server_address[1]}/oauth/token"):
                with self.assertRaises(oauth.OAuthError) as ctx:
                    oauth.exchange_code("code", "verifier")
                self.assertIn("400", str(ctx.exception))
        finally:
            server.shutdown()
            server.server_close()

    def test_run_flow_binds_callback_before_opening_browser(self):
        events = []

        class FakeServer:
            def __init__(self, expected_state=""):
                events.append("bind")
                self.expected_state = expected_state
                self.code = "ok-code"
                self.error = None

            def handle_request(self):
                pass

            def server_close(self):
                events.append("close")

        def fake_open(_url):
            events.append("open")
            return False  # 觸發失敗以驗證已繫結的 server 會被確實關閉

        with mock.patch.object(oauth, "_CallbackServer", FakeServer), \
             mock.patch.object(oauth.webbrowser, "open", fake_open):
            with self.assertRaises(oauth.OAuthError):
                oauth.run_flow(hub_client=None)
        self.assertEqual(events, ["bind", "open", "close"])


class TestLocalCache(unittest.TestCase):
    def setUp(self):
        self._tmp = os.path.join(
            os.path.dirname(os.path.abspath(__file__)),
            f"_tmp_cache_{os.getpid()}_{id(self)}.json",
        )
        self._patch = mock.patch("cache.cache_path", return_value=self._tmp)
        self._patch.start()

    def tearDown(self):
        self._patch.stop()
        for p in (self._tmp, self._tmp + ".tmp"):
            if os.path.exists(p):
                os.remove(p)

    def _sample_rows(self):
        return [
            {
                "id": "acc-b",
                "email": "b@example.com",
                "account_id": "accid-b",
                "plan_type": "team",
                "id_token": "id-b",
                "access_token": "tok-b",
                "refresh_token": "secret-refresh-b",
                "expires_at": FUTURE_MS,
                "proxy_disabled": False,
                "fail_count": 0,
                "last_used_at": 100,
                "usage": usage_payload(25),
                "updated_at": 999999,
            },
            {
                "id": "acc-a",
                "email": "a@example.com",
                "account_id": "accid-a",
                "plan_type": "plus",
                "id_token": "id-a",
                "access_token": "tok-a",
                "refresh_token": "secret-refresh-a",
                "expires_at": FUTURE_MS,
                "proxy_disabled": False,
                "fail_count": 0,
                "last_used_at": 50,
                "usage": usage_payload(10),
                "updated_at": 888888,
            },
        ]

    def test_cache_path_alongside_config(self):
        self._patch.stop()
        try:
            self.assertEqual(
                os.path.dirname(cache.cache_path()),
                os.path.dirname(config.config_path()),
            )
            self.assertEqual(os.path.basename(cache.cache_path()), "cache.json")
        finally:
            self._patch.start()

    def test_save_if_changed_diff_and_excludes_refresh_token(self):
        rows = self._sample_rows()
        wrote = cache.save_if_changed("https://hub.example.com/", rows, "gpt-6-luna", 3)
        self.assertTrue(wrote)
        self.assertTrue(os.path.isfile(self._tmp))

        with open(self._tmp, "r", encoding="utf-8") as fh:
            raw_text = fh.read()
        self.assertNotIn("refresh_token", raw_text)
        self.assertNotIn("secret-refresh-", raw_text)

        # 順序顛倒、尾斜線不同、或無關雲端欄位不同 → 視為內容一致，不重寫檔案
        reordered = list(reversed(rows))
        reordered[0] = {**reordered[0], "updated_at": 123456789}
        with mock.patch("cache.os.replace") as replace_mock:
            wrote_again = cache.save_if_changed("https://hub.example.com", reordered, "gpt-6-luna", 3)
        self.assertFalse(wrote_again)
        replace_mock.assert_not_called()

        # 實質變更（token 變動）→ 原子覆蓋寫入
        changed = [dict(r) for r in rows]
        changed[0]["access_token"] = "tok-b-v2"
        self.assertTrue(cache.save_if_changed("https://hub.example.com", changed, "gpt-6-luna", 3))
        loaded = cache.load("https://hub.example.com")
        by_id = {a["id"]: a for a in loaded["accounts"]}
        self.assertEqual(by_id["acc-b"]["access_token"], "tok-b-v2")

    def test_load_hub_url_isolation_and_corrupt_tolerance(self):
        cache.save_if_changed("https://hub-one.example.com", self._sample_rows(), "gpt-6-luna", 4)
        loaded = cache.load("https://hub-one.example.com/")
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded["fail_threshold"], 4)
        self.assertEqual(loaded["test_model"], "gpt-6-luna")
        self.assertEqual(len(loaded["accounts"]), 2)

        # 換站台不誤用舊快取
        self.assertIsNone(cache.load("https://hub-two.example.com"))
        self.assertIsNone(cache.load(""))

        # 檔案損壞或型別異常（例如 bool 充當 fail_threshold）時靜默回傳 None
        with open(self._tmp, "w", encoding="utf-8") as fh:
            fh.write("{corrupt json")
        self.assertIsNone(cache.load("https://hub-one.example.com"))

        with open(self._tmp, "w", encoding="utf-8") as fh:
            json.dump({
                "hub_url": "https://hub-one.example.com",
                "test_model": "gpt-6-luna",
                "fail_threshold": True,
                "accounts": [],
            }, fh)
        self.assertIsNone(cache.load("https://hub-one.example.com"))

    def test_update_account_creds_persists_without_refresh_token(self):
        hub_url = "https://hub.example.com"
        cache.save_if_changed(hub_url, self._sample_rows(), "gpt-6-luna", 3)

        manager = AccountManager(
            3,
            on_creds_updated=lambda aid, creds: cache.update_account_creds(hub_url, aid, creds),
        )
        manager.reset_from_sync(cache.load(hub_url)["accounts"])
        new_exp = FUTURE_MS + 7200_000
        manager.apply_creds("acc-a", {
            "access_token": "tok-a-fresh",
            "refresh_token": "should-never-be-cached",
            "expires_at": new_exp,
        })

        loaded = cache.load(hub_url)
        by_id = {a["id"]: a for a in loaded["accounts"]}
        self.assertEqual(by_id["acc-a"]["access_token"], "tok-a-fresh")
        self.assertEqual(by_id["acc-a"]["expires_at"], new_exp)
        with open(self._tmp, "r", encoding="utf-8") as fh:
            self.assertNotIn("should-never-be-cached", fh.read())

        # 重複套用相同憑證不重寫磁碟
        self.assertFalse(cache.update_account_creds(hub_url, "acc-a", {
            "access_token": "tok-a-fresh",
            "expires_at": new_exp,
        }))

    def test_offline_proxy_forwards_using_local_cache(self):
        """KEY DOVE 無法連線時，以本機快取載入的新鮮 token 仍可正常轉發。"""
        up = MockUpstream()
        up.allow("tok-cached", email="cached@example.com", account_id="accid-c")
        orig = (upstream._conn_factory, upstream.RESPONSES_HOST)
        upstream._conn_factory = HTTPConnection
        upstream.RESPONSES_HOST = f"127.0.0.1:{up.port}"
        server = None
        try:
            hub_url = "http://127.0.0.1:1"  # 不可連線的 KEY DOVE
            cache.save_if_changed(
                hub_url,
                [{
                    "id": "acc-c",
                    "email": "cached@example.com",
                    "account_id": "accid-c",
                    "access_token": "tok-cached",
                    "expires_at": FUTURE_MS,
                    "usage": usage_payload(15),
                }],
                "gpt-6-luna",
                3,
            )
            cached = cache.load(hub_url)
            client = hub_mod.HubClient(hub_url, "pw")
            reporter = hub_mod.Reporter(client)
            manager = AccountManager(hub_client=client)
            manager.reset_from_sync(cached["accounts"], fail_threshold=cached["fail_threshold"])
            ctx = proxy.ProxyContext(manager, reporter, 0, models=[cached["test_model"]])
            server = proxy.make_server(ctx)
            port = server.server_address[1]
            threading.Thread(
                target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
            ).start()

            conn = HTTPConnection("127.0.0.1", port, timeout=10)
            body = json.dumps({
                "model": "gpt-6-luna",
                "instructions": "Be concise.",
                "input": [{"type": "message", "role": "user",
                           "content": [{"type": "input_text", "text": "hi"}]}],
                "stream": False,
            }).encode()
            conn.request("POST", "/v1/responses", body=body, headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
            })
            res = conn.getresponse()
            data = res.read()
            conn.close()
            self.assertEqual(res.status, 200)
            self.assertEqual(json.loads(data)["status"], "completed")
        finally:
            (upstream._conn_factory, upstream.RESPONSES_HOST) = orig
            if server is not None:
                server.shutdown()
                server.server_close()
            up.stop()


if __name__ == "__main__":
    unittest.main()
