"""Codex 巡检脚本（codex_check.py）离线回归测试。

只测纯函数：usage 解析、hi 资格判定、SSE 终止事件分类与 Discord 消息组装，
不触碰真实帐号或网络。运行：python -m unittest tests/test_codex_check.py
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

    def test_hi_eligible_window_only_when_not_started_counting(self):
        usage = {
            "fetchedAt": 1000,
            "windows": [
                # 已开始倒数（剩不到窗口长度）：不送
                {
                    "name": "primary",
                    "usedPercent": 0,
                    "windowSeconds": 18000,
                    "resetAfterSeconds": 100,
                },
                # 尚未开始倒数：送
                {
                    "name": "secondary",
                    "usedPercent": 100,
                    "windowSeconds": 604800,
                    "resetAfterSeconds": 604800,
                },
            ],
        }
        eligible = cc.hi_eligible_window(usage)
        self.assertIsNotNone(eligible)
        self.assertEqual(eligible["name"], "secondary")

        # 全部已开始倒数 → 不送
        usage["windows"][1]["resetAfterSeconds"] = 100
        self.assertIsNone(cc.hi_eligible_window(usage))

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

    def test_build_discord_messages_batches_embeds_and_marks_anomalies(self):
        results = [
            {
                "id": "a",
                "label": "a@example.com",
                "status": "sent",
                "reason": "窗口 primary",
                "usage": {
                    "fetchedAt": 1765000000,
                    "windows": [
                        {
                            "name": "primary",
                            "usedPercent": 12.5,
                            "windowSeconds": 18000,
                            "resetAt": 1765018000,
                            "resetAfterSeconds": None,
                        }
                    ],
                },
                "anomalies": [],
            },
            {
                "id": "b",
                "label": "b@example.com",
                "status": "failed",
                "reason": "usage fetch failed",
                "usage": None,
                "anomalies": ["usage fetch failed"],
            },
        ]
        messages = cc.build_discord_messages(results, run_url="https://run")
        self.assertEqual(len(messages), 1)
        self.assertIn("**Codex Check** 已送 1、略过 0、失败 1", messages[0]["content"])
        self.assertIn("https://run", messages[0]["content"])
        # 异常帐号排在最前并带 ⚠️
        self.assertTrue(messages[0]["embeds"][0]["title"].startswith("⚠️"))
        self.assertIn("剩 **87.5%**", messages[0]["embeds"][1]["description"])

    def test_run_account_hi_flow_refreshes_then_sends_hi_and_writes_last_run(self):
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
        hi_calls = []
        snapshots = [
            # 第一次查额度：窗口未开始倒数 → 符合送 hi 资格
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
            # 送 hi 后重查：窗口已开始倒数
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
                cc, "fetch_usage", side_effect=lambda at, aid: snapshots[len(hi_calls)]
            ), \
            mock.patch.object(
                cc,
                "send_hi",
                side_effect=lambda at, aid, model: (
                    hi_calls.append((at, aid, model)),
                    (200, None),
                )[1],
            ), \
            mock.patch("time.sleep"):
            result = cc.run_account(account, "hi", "gpt-6-luna")

        self.assertEqual(result["status"], "sent")
        self.assertEqual(result["reason"], "窗口 primary")
        self.assertIsNone(result["upstream_error"])
        # token 过期 → 云端集中刷新一次，且 hi 使用新 access_token
        self.assertEqual(refresh_calls, [False])
        self.assertEqual(hi_calls, [("at-new", "acct-1", "gpt-6-luna")])
        # 写回契约：usage + last_run（仅送 hi 模式记录）
        self.assertEqual(result["status_update"]["usage"]["windows"][0]["usedPercent"], 0)
        self.assertEqual(result["status_update"]["usage_error"], None)
        self.assertEqual(result["status_update"]["last_run"]["mode"], "hi")
        self.assertEqual(result["status_update"]["last_run"]["status"], "sent")

    def test_run_account_usage_mode_skips_hi_and_401_forces_refresh(self):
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
                # 401 → 强制云端刷新后重试
                raise cc.UpstreamError("usage_failed", "HTTP 401", 401)
            return {
                "fetchedAt": 200,
                "planType": "plus",
                "windows": [
                    {
                        "name": "primary",
                        "usedPercent": 50,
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
            mock.patch.object(cc, "send_hi") as hi_mock, \
            mock.patch("time.sleep"):
            result = cc.run_account(account, "usage", "gpt-6-luna")

        self.assertEqual(result["status"], "refreshed")
        self.assertEqual(result["reason"], "已查询额度")
        hi_mock.assert_not_called()
        # 仅查额度模式不写 last_run
        self.assertNotIn("last_run", result["status_update"])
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
