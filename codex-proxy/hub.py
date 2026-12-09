"""KEY DOVE 面板 API 客戶端與背景上報器。

端點契約對齊 src/codex-handlers.ts 實作（docs/codex-integration-plan.md 第 3.3 / 6.2 節）：
  GET  /api/codex/sync                      → 啟用帳號 + test_model
  POST /api/codex/accounts/:id/refresh       → 雲端集中更新（20 秒原子租約）
  POST /api/codex/status                    → 低頻狀態回寫（僅異常事件）
  POST /api/codex/logs                      → 每次轉發後的原始 payload 上報
  POST /api/codex/accounts/oauth            → OAuth 登入後上傳憑證

驗證一律使用 Authorization: Bearer <代理轉發金鑰>（requireCodexD1 已支援，與 /proxy/* 同一把）。
"""

import json
import queue
import threading
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from constants import CODEX_USER_AGENT, HUB_TIMEOUT_S, INVALID_GRANT_PATTERN


class HubError(Exception):
    """kind: refresh_invalid（憑證失效，需禁用換號）/ network（連不上或面板錯誤）。"""

    def __init__(self, kind: str, message: str, status: int | None = None):
        super().__init__(message)
        self.kind = kind
        self.status = status


class HubClient:
    def __init__(self, base_url: str, proxy_password: str):
        self.base = (base_url or "").rstrip("/")
        self.proxy_password = proxy_password or ""

    @property
    def ready(self) -> bool:
        return bool(self.base and self.proxy_password)

    def call(self, method: str, path: str, body=None) -> dict:
        """成功回傳解析後的 JSON；失敗拋 HubError（面板錯誤內文會帶 error/code）。"""
        if not self.ready:
            raise HubError("network", "請先在 config.json 填入 hub_url 與 proxy_password")
        data = json.dumps(body).encode() if body is not None else None
        req = Request(
            self.base + path,
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {self.proxy_password}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": CODEX_USER_AGENT,
            },
        )
        try:
            with urlopen(req, timeout=HUB_TIMEOUT_S) as res:
                text = res.read().decode("utf-8", "replace")
        except HTTPError as err:
            try:
                raw = err.read().decode("utf-8", "replace")
            finally:
                err.close()
            message, code = raw, ""
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    message = str(parsed.get("error") or raw)
                    code = str(parsed.get("code") or "")
            except ValueError:
                pass
            if code == "REFRESH_INVALID" or "refresh_invalid" in message:
                raise HubError("refresh_invalid", message, err.code) from err
            raise HubError("network", f"HTTP {err.code} {message[:300]}", err.code) from err
        except (URLError, OSError) as err:
            raise HubError("network", f"連線 KEY DOVE 失敗：{err}") from err
        if not text:
            return {}
        try:
            parsed = json.loads(text)
        except ValueError as err:
            raise HubError("network", "KEY DOVE 回應不是 JSON") from err
        return parsed if isinstance(parsed, dict) else {}

    # ── 各端點語意化封裝 ────────────────────────────────────────────────────

    def sync(self):
        """回傳 (accounts, test_model, fail_threshold)；帳號含明文 token，僅留本機記憶體。
        fail_threshold 來自面板「失敗禁用門檻」設定（與 API Key 代理共用）；
        面板與本機代理同倉同版，缺欄直接讓同步失敗，不做回退。"""
        res = self.call("GET", "/api/codex/sync")
        if not res.get("ok"):
            raise HubError("network", str(res.get("error") or "sync failed"))
        accounts = res.get("accounts") or []
        model = res.get("test_model")
        model = model.strip() if isinstance(model, str) and model.strip() else ""
        return accounts, model, int(res["fail_threshold"])

    def refresh(self, account_id: str, force: bool = False) -> dict:
        """雲端集中更新；refresh 失效會拋 HubError(kind="refresh_invalid")。"""
        res = self.call(
            "POST",
            f"/api/codex/accounts/{account_id}/refresh",
            {"force": force},
        )
        if not res.get("ok"):
            raise HubError(
                "refresh_invalid" if "refresh_invalid" in str(res.get("error")) else "network",
                str(res.get("error") or "refresh failed"),
            )
        return res.get("account") or {}

    def post_status(self, updates: list) -> None:
        res = self.call("POST", "/api/codex/status", {"updates": updates})
        if not res.get("ok"):
            raise HubError("network", str(res.get("error") or "status writeback failed"))

    def post_logs(self, entry: dict) -> None:
        res = self.call("POST", "/api/codex/logs", entry)
        if not res.get("ok"):
            raise HubError("network", str(res.get("error") or "log upload failed"))

    def post_oauth(self, fields: dict) -> str:
        """上傳 OAuth 憑證；回傳帳號 id。"""
        res = self.call("POST", "/api/codex/accounts/oauth", fields)
        if not res.get("ok"):
            raise HubError("network", str(res.get("error") or "oauth upload failed"))
        return str(res.get("id") or "")


class Reporter:
    """背景 fire-and-forget 上報：低頻狀態回寫與每次轉發的請求日誌。

    單一 worker 執行緒依序消化佇列；任何失敗只透過 on_error 回報，不重試、不阻塞轉發。
    """

    def __init__(self, client: HubClient, on_error=None):
        self.client = client
        self.on_error = on_error
        self._queue: queue.Queue = queue.Queue()
        self._worker = threading.Thread(target=self._run, daemon=True, name="reporter")
        self._worker.start()

    def submit_status(self, update: dict) -> None:
        self._queue.put(("status", [update]))

    def submit_log(self, entry: dict) -> None:
        self._queue.put(("log", entry))

    def _run(self) -> None:
        while True:
            kind, payload = self._queue.get()
            try:
                if kind == "status":
                    self.client.post_status(payload)
                else:
                    self.client.post_logs(payload)
            except HubError as err:
                if self.on_error:
                    try:
                        self.on_error(f"寫回 KEY DOVE 失敗：{err}")
                    except Exception:
                        pass
            except Exception:
                pass
