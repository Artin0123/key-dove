"""Codex 巡檢指令碼（codex_check.py）離線迴歸測試。

只測純函式：usage 解析、保活資格判定、SSE 終止事件分類與 Discord 訊息組裝，
不觸碰真實帳號或網路。執行：python -m unittest tests/test_codex_check.py
"""

import importlib.util
import os
import sys
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_codex_check():
    spec = importlib.util.spec_from_file_location(
        "codex_check", os.path.join(ROOT, "codex_check.py")
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules["codex_check"] = module
    spec.loader.exec_module(module)
    return module


cc = load_codex_check()


class CodexCheckRegressionTests(unittest.TestCase):
    def test_parse_usage_flattens_rate_limit_windows_and_additional_limits(self):
        payload = {
            "plan_type": "plus",
            "rate_limit": {
                "primary_window": {
                    "used_percent": 12.5,
                    "limit_window_seconds": 18000,
                    "reset_at": 1765018000,
                    "reset_after_seconds": 18000,
                },
                "secondary_window": {
                    "used_percent": 35,
                    "limit_window_seconds": 604800,
                    "reset_at": 1765518000,
                },
            },
            "additional_rate_limits": [
                {
                    "limit_name": "weekly",
                    "rate_limit": {
                        "primary_window": {"used_percent": 0},
                    },
                }
            ],
        }
        usage = cc.parse_usage(payload)
        self.assertEqual(usage["planType"], "plus")
        self.assertEqual(
            [w["name"] for w in usage["windows"]],
            ["primary", "secondary", "weekly.primary"],
        )
        self.assertEqual(usage["windows"][0]["usedPercent"], 12.5)
        self.assertEqual(usage["windows"][1]["resetAfterSeconds"], None)
        self.assertTrue(usage["fetchedAt"] > 0)

    def test_keepalive_eligible_window_only_when_not_started_counting(self):
        usage = {
            "fetchedAt": 1000,
            "windows": [
                # 已開始倒數（剩不到視窗長度）：不送
                {
                    "name": "primary",
                    "usedPercent": 0,
                    "windowSeconds": 18000,
                    "resetAfterSeconds": 100,
                },
                # 尚未開始倒數：送
                {
                    "name": "secondary",
                    "usedPercent": 100,
                    "windowSeconds": 604800,
                    "resetAfterSeconds": 604800,
                },
            ],
        }
        eligible = cc.keepalive_eligible_window(usage)
        self.assertIsNotNone(eligible)
        self.assertEqual(eligible["name"], "secondary")

        # 全部已開始倒數 → 不送
        usage["windows"][1]["resetAfterSeconds"] = 100
        self.assertIsNone(cc.keepalive_eligible_window(usage))

    def test_classify_event_terminals(self):
        self.assertEqual(
            cc.classify_event({"type": "response.completed", "response": {"status": "completed"}}),
            (None, None),
        )
        kind, message = cc.classify_event(
            {"type": "response.failed", "response": {"error": {"message": "boom"}}}
        )
        self.assertEqual(kind, "response.failed")
        self.assertIn("boom", message)
        kind, message = cc.classify_event({"type": "error", "message": "quota"})
        self.assertEqual(kind, "error")
        self.assertIn("quota", message)
        self.assertIsNone(cc.classify_event({"type": "response.output_text.delta"}))

    def test_main_skips_kv_mode_uses_sync_test_model_and_reports_writeback_failure(self):
        with mock.patch.object(
            cc,
            "hub_call",
            return_value={"error": "KV mode", "code": "CODEX_DISABLED"},
        ):
            self.assertEqual(cc.main(), 0)

        seen_models = []
        with (
            mock.patch.object(
                cc,
                "hub_call",
                side_effect=[
                    {
                        "ok": True,
                        "accounts": [{"id": "a", "account_id": "acct-a"}],
                        "test_model": "gpt-5.4-mini",
                    },
                    {"ok": True, "updated": 1},
                ],
            ),
            mock.patch.object(
                cc,
                "run_account",
                side_effect=lambda acc, model: (
                    seen_models.append(model),
                    {
                        "id": acc["id"],
                        "label": "a",
                        "status": "skipped",
                        "reason": "ok",
                        "status_update": {"usage_error": None},
                    },
                )[1],
            ),
        ):
            self.assertEqual(cc.main(), 0)
        self.assertEqual(seen_models, ["gpt-5.4-mini"])

        with (
            mock.patch.object(
                cc,
                "hub_call",
                side_effect=[
                    {"ok": True, "accounts": [{"id": "a", "account_id": ""}]},
                    RuntimeError("POST /api/codex/status failed"),
                ],
            ),
        ):
            self.assertEqual(cc.main(), 1)

    def test_run_account_keepalive_flow_refreshes_then_sends_keepalive_and_writes_last_run(self):
        account = {
            "id": "row-1",
            "account_id": "acct-1",
            "email": "a@example.com",
            "access_token": "",
            "refresh_token": "rt-old",
            "expires_at": 0,
            "usage": None,
        }
        refresh_calls = []
        keepalive_calls = []
        snapshots = [
            # 第一次查額度：視窗未開始倒數 → 符合送保活資格
            {
                "fetchedAt": 100,
                "planType": "plus",
                "windows": [
                    {
                        "name": "primary",
                        "usedPercent": 100,
                        "windowSeconds": 18000,
                        "resetAfterSeconds": 18000,
                    }
                ],
            },
            # 送保活後重查：視窗已開始倒數
            {
                "fetchedAt": 110,
                "planType": "plus",
                "windows": [
                    {
                        "name": "primary",
                        "usedPercent": 0,
                        "windowSeconds": 18000,
                        "resetAfterSeconds": 17990,
                    }
                ],
            },
        ]

        def fake_refresh(account_id, force=False):
            refresh_calls.append(force)
            return {
                "access_token": "at-new",
                "refresh_token": "rt-new",
                "id_token": "",
                "expires_at": int(time.time() * 1000) + 3_600_000,
            }

        with \
            mock.patch.object(cc, "refresh_via_hub", side_effect=fake_refresh), \
            mock.patch.object(
                cc, "fetch_usage", side_effect=lambda at, aid: snapshots[len(keepalive_calls)]
            ), \
            mock.patch.object(
                cc,
                "send_keepalive",
                side_effect=lambda at, aid, model: (
                    keepalive_calls.append((at, aid, model)),
                    (200, None),
                )[1],
            ), \
            mock.patch("time.sleep"):
            result = cc.run_account(account, "gpt-6-luna")

        self.assertEqual(cc.KEEPALIVE_PROMPT, "only reply 1.")
        self.assertEqual(result["status"], "sent")
        self.assertEqual(result["reason"], "視窗 primary")
        self.assertIsNone(result["upstream_error"])
        # token 過期 → 雲端集中更新一次，且保活使用新 access_token
        self.assertEqual(refresh_calls, [False])
        self.assertEqual(keepalive_calls, [("at-new", "acct-1", "gpt-6-luna")])
        # 寫回契約：usage + last_run + recover_if_ok=True
        self.assertEqual(result["status_update"]["usage"]["windows"][0]["usedPercent"], 0)
        self.assertEqual(result["status_update"]["usage_error"], None)
        self.assertIs(result["status_update"]["recover_if_ok"], True)
        self.assertEqual(result["status_update"]["last_run"]["mode"], "keepalive")
        self.assertEqual(result["status_update"]["last_run"]["status"], "sent")
        self.assertEqual(result["status_update"]["last_run"]["http_status"], 200)

    def test_run_account_skips_started_window_401_forces_refresh_and_checks_quota_recovery(self):
        account = {
            "id": "row-2",
            "account_id": "acct-2",
            "email": "b@example.com",
            "access_token": "at-stale",
            "refresh_token": "rt-old",
            "expires_at": int(time.time() * 1000) + 3_600_000,
            "usage": None,
        }
        refresh_calls = []
        usage_calls = []

        def fake_fetch(access_token, account_id):
            usage_calls.append(access_token)
            if len(usage_calls) == 1:
                # 401 → 強制雲端更新後重試
                raise cc.UpstreamError("usage_failed", "HTTP 401", 401)
            return {
                "fetchedAt": 200,
                "planType": "plus",
                "windows": [
                    {
                        "name": "primary",
                        "usedPercent": 100,
                        "windowSeconds": 18000,
                        "resetAfterSeconds": 100,
                    }
                ],
            }

        with \
            mock.patch.object(
                cc,
                "refresh_via_hub",
                side_effect=lambda aid, force=False: (
                    refresh_calls.append(force),
                    {
                        "access_token": "at-fresh",
                        "refresh_token": "rt-fresh",
                        "id_token": "",
                        "expires_at": int(time.time() * 1000) + 7_200_000,
                    },
                )[1],
            ), \
            mock.patch.object(cc, "fetch_usage", side_effect=fake_fetch), \
            mock.patch.object(cc, "send_keepalive") as keepalive_mock, \
            mock.patch("time.sleep"):
            result = cc.run_account(account, "gpt-6-luna")

        self.assertEqual(result["status"], "skipped")
        keepalive_mock.assert_not_called()
        # 額度已滿 100%：不自動恢復轉發態
        self.assertIs(result["status_update"]["recover_if_ok"], False)
        self.assertEqual(result["status_update"]["last_run"]["status"], "skipped")
        self.assertIsNone(result["status_update"]["last_run"]["http_status"])
        self.assertEqual(refresh_calls, [True])
        self.assertEqual(usage_calls, ["at-stale", "at-fresh"])

    def test_refresh_via_hub_classifies_http_401_refresh_invalid(self):
        import io
        from urllib.error import HTTPError

        err_body = io.BytesIO(
            b'{"error":"refresh_invalid: token refresh failed","code":"REFRESH_INVALID"}'
        )
        http_err = HTTPError(
            "https://example.test/api/codex/accounts/row-1/refresh",
            401,
            "Unauthorized",
            hdrs=None,
            fp=err_body,
        )
        with (
            mock.patch.object(cc, "BASE", "https://example.test"),
            mock.patch.object(cc, "PASSWORD", "secret"),
            mock.patch.object(cc, "urlopen", side_effect=http_err),
        ):
            with self.assertRaises(cc.UpstreamError) as ctx:
                cc.refresh_via_hub("row-1")
        self.assertEqual(ctx.exception.kind, "refresh_invalid")
        self.assertEqual(ctx.exception.status, 401)
        self.assertIn("refresh_invalid", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
