import asyncio
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def load_async_engine():
    """Import async_test_keys with a minimal aiohttp stub so unit tests stay offline."""
    if "async_test_keys" in sys.modules:
        return sys.modules["async_test_keys"]
    if "aiohttp" not in sys.modules:
        fake_aiohttp = types.ModuleType("aiohttp")

        class ClientTimeout:
            def __init__(self, total=None):
                self.total = total

        class ClientSession:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

        fake_aiohttp.ClientTimeout = ClientTimeout
        fake_aiohttp.ClientSession = ClientSession
        sys.modules["aiohttp"] = fake_aiohttp
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    import async_test_keys

    return async_test_keys


class _FakeResponse:
    def __init__(self, status, body):
        self.status = status
        self._body = body

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def text(self):
        return self._body


class AsyncEngineRegressionTests(unittest.TestCase):
    def test_http_200_non_json_body_surfaces_error_detail(self):
        engine = load_async_engine()

        class FakeSession:
            def post(self, *args, **kwargs):
                return _FakeResponse(200, "<html>challenge page</html>")

        result = asyncio.run(
            engine.test_single_request(
                FakeSession(),
                key="sk-test",
                model="gpt-4o",
                provider_type="openai",
                api_base="https://mock.example",
                test_path="/v1/chat/completions",
            )
        )
        success, status, err, *_ = result
        self.assertFalse(success)
        self.assertEqual(status, 200)
        self.assertEqual(err, "<html>challenge page</html>")
        self.assertEqual(
            engine.parse_error_body(err),
            {"raw": "<html>challenge page</html>"},
        )

    def test_checkpoint_resume_preserves_401_error_code_and_detail(self):
        engine = load_async_engine()
        with tempfile.TemporaryDirectory() as tmpdir:
            cwd = os.getcwd()
            os.chdir(tmpdir)
            try:
                ckpt_path = Path(tmpdir) / "checkpoint.json"
                out_path = Path(tmpdir) / "out.json"
                ckpt_data = {
                    "provider_type": "openai",
                    "api_base": "https://resume.example",
                    "total_tasks": 4,
                    "completed_tasks": 2,
                    "dead_keys": ["sk-dead-401"],
                    "results": {
                        "sk-dead-401": [
                            {
                                "model": "m1",
                                "success": False,
                                "status": 401,
                                "error": '{"error":{"message":"invalid key provided"}}',
                                "error_detail": {"message": "invalid key provided"},
                                "avg_total": None,
                                "has_thinking": False,
                                "has_content": False,
                                "answer_verified": False,
                                "sample_content": "",
                                "sample_thinking": "",
                            }
                        ],
                        "sk-good": [
                            {
                                "model": "m1",
                                "success": True,
                                "status": 200,
                                "error": "",
                                "error_detail": None,
                                "avg_total": 0.5,
                                "has_thinking": False,
                                "has_content": True,
                                "answer_verified": True,
                                "sample_content": "323",
                                "sample_thinking": "",
                            }
                        ],
                    },
                }
                ckpt_path.write_text(json.dumps(ckpt_data), encoding="utf-8")

                class FakeSession:
                    async def __aenter__(self):
                        return self

                    async def __aexit__(self, *args):
                        return False

                    def post(self, *args, **kwargs):
                        return _FakeResponse(
                            200,
                            json.dumps(
                                {"choices": [{"message": {"content": "323"}}]}
                            ),
                        )

                with (
                    mock.patch.object(engine, "CHECKPOINT_PATH", str(ckpt_path)),
                    mock.patch.object(engine, "OUTPUT_JSON_PATH", str(out_path)),
                    mock.patch.object(
                        engine.aiohttp, "ClientSession", return_value=FakeSession()
                    ),
                ):
                    asyncio.run(
                        engine.run_provider(
                            api_base="https://resume.example",
                            provider_type="openai",
                            keys=["sk-dead-401", "sk-good"],
                            models=["m1", "m2"],
                            test_path="/v1/chat/completions",
                        )
                    )

                report = json.loads(out_path.read_text(encoding="utf-8"))
                self.assertEqual(report["valid_keys"], ["sk-good"])
                self.assertNotIn("invalid_records", report)
                self.assertEqual(len(report["invalid_groups"]), 1)
                grp = report["invalid_groups"][0]
                self.assertEqual(grp["api_keys"], ["sk-dead-401"])
                self.assertEqual(grp["error_code"], 401)
                self.assertEqual(grp["error_reason"], "invalid key provided")
                self.assertEqual(
                    grp["error_detail"], {"message": "invalid key provided"}
                )
                self.assertFalse(ckpt_path.exists())
            finally:
                os.chdir(cwd)

    def test_provider_finish_keeps_checkpoint_belonging_to_other_provider(self):
        engine = load_async_engine()
        with tempfile.TemporaryDirectory() as tmpdir:
            ckpt_path = Path(tmpdir) / "checkpoint.json"
            out_path = Path(tmpdir) / "out.json"
            other_ckpt = {
                "provider_type": "anthropic",
                "api_base": "https://other.example",
                "total_tasks": 2,
                "completed_tasks": 1,
                "dead_keys": [],
                "results": {},
            }
            ckpt_path.write_text(json.dumps(other_ckpt), encoding="utf-8")

            class FakeSession:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return False

                def post(self, *args, **kwargs):
                    return _FakeResponse(
                        200, json.dumps({"choices": [{"message": {"content": "323"}}]})
                    )

            with (
                mock.patch.object(engine, "CHECKPOINT_PATH", str(ckpt_path)),
                mock.patch.object(engine, "OUTPUT_JSON_PATH", str(out_path)),
                mock.patch.object(
                    engine.aiohttp, "ClientSession", return_value=FakeSession()
                ),
            ):
                asyncio.run(
                    engine.run_provider(
                        api_base="https://first.example",
                        provider_type="openai",
                        keys=["sk-1", "sk-2"],
                        models=["m1"],
                        test_path="/v1/chat/completions",
                    )
                )

            self.assertTrue(ckpt_path.exists())
            saved = json.loads(ckpt_path.read_text(encoding="utf-8"))
            self.assertEqual(saved["api_base"], "https://other.example")

    def test_timeout_error_records_status_499_and_counts_timeout_stats(self):
        engine = load_async_engine()

        class TimeoutSession:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            def post(self, *args, **kwargs):
                raise asyncio.TimeoutError()

        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = Path(tmpdir) / "out.json"
            ckpt_path = Path(tmpdir) / "checkpoint.json"
            with (
                mock.patch.object(engine, "CHECKPOINT_PATH", str(ckpt_path)),
                mock.patch.object(engine, "OUTPUT_JSON_PATH", str(out_path)),
                mock.patch.object(
                    engine.aiohttp, "ClientSession", return_value=TimeoutSession()
                ),
            ):
                asyncio.run(
                    engine.run_provider(
                        api_base="https://timeout.example",
                        provider_type="openai",
                        keys=["sk-timeout-1", "sk-timeout-2"],
                        models=["m-timeout"],
                        test_path="/v1/chat/completions",
                    )
                )

            report = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertNotIn("invalid_records", report)
            self.assertEqual(len(report["invalid_groups"]), 1)
            grp = report["invalid_groups"][0]
            self.assertEqual(grp["error_code"], 499)
            self.assertEqual(set(grp["api_keys"]), {"sk-timeout-1", "sk-timeout-2"})
            self.assertEqual(
                report["model_performance"]["m-timeout"]["timeout_count"], 2
            )

    def test_data_envelope_and_list_content_responses_succeed(self):
        engine = load_async_engine()
        cases = [
            (
                "openai",
                json.dumps(
                    {
                        "data": {
                            "choices": [
                                {
                                    "finish_reason": "stop",
                                    "message": {"content": "17 * 19 = 323"},
                                }
                            ]
                        }
                    }
                ),
                "17 * 19 = 323",
                "",
            ),
            (
                "openai",
                json.dumps(
                    {
                        "choices": [
                            {
                                "message": {
                                    "content": [
                                        {"type": "text", "text": "Answer: "},
                                        {"type": "text", "text": "323"},
                                    ]
                                }
                            }
                        ]
                    }
                ),
                "Answer: 323",
                "",
            ),
            (
                "google",
                json.dumps(
                    {
                        "data": {
                            "candidates": [
                                {
                                    "content": {
                                        "parts": [
                                            {"text": "calc", "thought": True},
                                            {"text": "323"},
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                ),
                "323",
                "calc",
            ),
            (
                "anthropic",
                json.dumps(
                    {
                        "data": {
                            "content": [
                                {"type": "thinking", "thinking": "step"},
                                {"type": "text", "text": "323"},
                            ]
                        }
                    }
                ),
                "323",
                "step",
            ),
        ]

        for provider_type, body, expected_content, expected_thinking in cases:
            with self.subTest(provider_type=provider_type):
                class FakeSession:
                    def post(self, *args, **kwargs):
                        return _FakeResponse(200, body)

                (
                    success,
                    status,
                    err,
                    _total_t,
                    has_thinking,
                    has_content,
                    sample_content,
                    sample_thinking,
                ) = asyncio.run(
                    engine.test_single_request(
                        FakeSession(),
                        key="sk-envelope",
                        model="test-model",
                        provider_type=provider_type,
                        api_base="https://mock.example",
                        test_path="/v1/chat/completions",
                    )
                )
                self.assertTrue(success)
                self.assertEqual(status, 200)
                self.assertEqual(err, "")
                self.assertTrue(has_content)
                self.assertEqual(sample_content, expected_content)
                self.assertEqual(has_thinking, bool(expected_thinking))
                self.assertEqual(sample_thinking, expected_thinking)

        # Empty choices should fail cleanly without raising IndexError
        class EmptyChoicesSession:
            def post(self, *args, **kwargs):
                return _FakeResponse(200, json.dumps({"data": {"choices": []}}))

        success, status, err, *_ = asyncio.run(
            engine.test_single_request(
                EmptyChoicesSession(),
                key="sk-empty",
                model="test-model",
                provider_type="openai",
                api_base="https://mock.example",
                test_path="/v1/chat/completions",
            )
        )
        self.assertFalse(success)
        self.assertEqual(status, 200)
        self.assertIn("choices", err)

    def test_normalize_message_ignores_parens_and_digits_only(self):
        engine = load_async_engine()
        self.assertEqual(
            engine.normalize_message(
                "Insufficient Balance (request_id: 2a00d4f3-0b91-4c5f-a0f4-344a088e7551)"
            ),
            "insufficient balance",
        )
        self.assertEqual(
            engine.normalize_message(
                "Insufficient Balance (request_id: 9c54a0a9-2480-48b9-bd66-65dc3e2e1de4)"
            ),
            "insufficient balance",
        )
        self.assertEqual(
            engine.normalize_message("Error (outer (inner)) 42"),
            "error <n>",
        )
        self.assertEqual(
            engine.normalize_message("餘額不足（１２３）"),
            "餘額不足（１２３）",
        )
        self.assertEqual(engine.normalize_message("(invalid key)"), "(invalid key)")
        self.assertNotEqual(
            engine.normalize_message("(invalid key)"),
            engine.normalize_message("(rate limit)"),
        )
        self.assertEqual(
            engine.normalize_message("Invalid key sk-abcxyz"),
            "invalid key sk-abcxyz",
        )
        self.assertEqual(
            engine.normalize_message("Trace deadbeef"),
            "trace deadbeef",
        )

    def test_run_provider_groups_invalid_keys_and_preserves_distinct_causes(self):
        engine = load_async_engine()
        responses = {
            "sk-bal-1": (402, {"error": {"message": "test (123)"}}),
            "sk-bal-2": (402, {"error": {"message": "test (456)"}}),
            "sk-diff-msg": (402, {"error": {"message": "different cause"}}),
            "sk-diff-code": (401, {"error": {"message": "test (789)"}}),
        }

        class FakeSession:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            def post(self, _url, headers=None, **kwargs):
                auth = (headers or {}).get("Authorization", "")
                key = auth.removeprefix("Bearer ").strip()
                status, body = responses[key]
                return _FakeResponse(status, json.dumps(body))

        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = Path(tmpdir) / "out.json"
            ckpt_path = Path(tmpdir) / "checkpoint.json"
            with (
                mock.patch.object(engine, "CHECKPOINT_PATH", str(ckpt_path)),
                mock.patch.object(engine, "OUTPUT_JSON_PATH", str(out_path)),
                mock.patch.object(
                    engine.aiohttp, "ClientSession", return_value=FakeSession()
                ),
            ):
                asyncio.run(
                    engine.run_provider(
                        api_base="https://group.example",
                        provider_type="openai",
                        keys=["sk-bal-1", "sk-bal-2", "sk-diff-msg", "sk-diff-code"],
                        models=["m1"],
                        max_concurrency=1,
                        test_path="/v1/chat/completions",
                    )
                )

            report = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertNotIn("invalid_records", report)
            self.assertEqual(report["valid_keys"], [])
            groups = report["invalid_groups"]
            self.assertEqual(len(groups), 3)

            # Same code + same normalized message merges into one group keeping 1st reason only
            self.assertEqual(groups[0]["error_code"], 402)
            self.assertEqual(groups[0]["error_reason"], "test (123)")
            self.assertEqual(groups[0]["error_detail"], {"message": "test (123)"})
            self.assertEqual(groups[0]["api_keys"], ["sk-bal-1", "sk-bal-2"])

            # Distinct message under same code remains separate with its own reason & detail
            self.assertEqual(groups[1]["error_code"], 402)
            self.assertEqual(groups[1]["error_reason"], "different cause")
            self.assertEqual(groups[1]["error_detail"], {"message": "different cause"})
            self.assertEqual(groups[1]["api_keys"], ["sk-diff-msg"])

            # Same normalized message under different status code remains separate
            self.assertEqual(groups[2]["error_code"], 401)
            self.assertEqual(groups[2]["error_reason"], "test (789)")
            self.assertEqual(groups[2]["error_detail"], {"message": "test (789)"})
            self.assertEqual(groups[2]["api_keys"], ["sk-diff-code"])

    def test_parse_error_body_only_keeps_message_or_raw(self):
        engine = load_async_engine()
        # JSON with message and extra noise fields -> only message kept
        self.assertEqual(
            engine.parse_error_body(
                json.dumps(
                    {
                        "error": {
                            "message": "invalid key",
                            "type": "auth_error",
                            "code": "401",
                            "param": "api_key",
                            "status": 401,
                        }
                    }
                )
            ),
            {"message": "invalid key"},
        )
        # msg alias is normalized to message
        self.assertEqual(
            engine.parse_error_body(json.dumps({"msg": "quota exceeded", "code": 429})),
            {"message": "quota exceeded"},
        )
        # JSON without message/msg falls back to raw
        raw_body = json.dumps({"error": {"type": "auth_error", "code": "invalid_key"}})
        self.assertEqual(engine.parse_error_body(raw_body), {"raw": raw_body})
        # Empty body returns empty dict
        self.assertEqual(engine.parse_error_body(""), {})


if __name__ == "__main__":
    unittest.main()
