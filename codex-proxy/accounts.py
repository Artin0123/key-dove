"""執行緒安全的帳號狀態機：Sticky 單帳號鎖定、額度排序挑選與低頻禁用事件。

規劃書第 4.2 節：
  - 固定鎖定單一帳號用到沒額度才換下一個（不分自動／手動模式）；
  - 啟動優先沿用 config.active_account_id，失效則自動挑剩餘額度最高者；
  - 429／refresh_invalid 單次即禁用；其他錯誤累計連續失敗達 fail_threshold 才禁用；
  - 禁用事件透過 on_disable 回呼（由上層接 Reporter 背景寫回 D1，平常轉發不寫）。
"""

import threading
import time

from constants import REFRESH_MARGIN_MS


def now_ms() -> int:
    return int(time.time() * 1000)


class Account:
    """單一帳號的本機狀態（usage 為雲端快照、local_usage 為本機即時值；本機快取不存 refresh_token）。"""

    def __init__(self, row: dict):
        self.id = str(row.get("id") or "")
        self.email = str(row.get("email") or "")
        self.account_id = str(row.get("account_id") or "")
        self.plan_type = str(row.get("plan_type") or "")
        self.id_token = str(row.get("id_token") or "")
        self.access_token = str(row.get("access_token") or "")
        self.refresh_token = str(row.get("refresh_token") or "")
        self.expires_at = int(row.get("expires_at") or 0)
        self.proxy_disabled = bool(row.get("proxy_disabled"))
        self.fail_count = int(row.get("fail_count") or 0)
        self.last_used_at = int(row.get("last_used_at") or 0)
        self.usage = row.get("usage") if isinstance(row.get("usage"), dict) else None
        self.local_usage: dict | None = None
        if not self.plan_type and self.usage and isinstance(self.usage.get("planType"), str):
            self.plan_type = self.usage["planType"]

    @property
    def label(self) -> str:
        return self.email or self.account_id or self.id

    def apply_creds(self, creds: dict) -> None:
        """套用雲端更新回傳的新憑證（沒帶的欄位沿用舊值）。"""
        if creds.get("access_token"):
            self.access_token = str(creds["access_token"])
        if creds.get("refresh_token"):
            self.refresh_token = str(creds["refresh_token"])
        if creds.get("id_token"):
            self.id_token = str(creds["id_token"])
        if creds.get("expires_at"):
            self.expires_at = int(creds["expires_at"])
        if creds.get("email"):
            self.email = str(creds["email"])
        if creds.get("plan_type"):
            self.plan_type = str(creds["plan_type"])

    def token_fresh(self) -> bool:
        return bool(self.access_token) and self.expires_at - now_ms() >= REFRESH_MARGIN_MS

    def remaining_pct(self) -> float | None:
        """主要＋次要所有視窗中的最低剩餘 %（None = 無額度資料）。優先用本機即時值。"""
        usage = self.local_usage or self.usage
        if not usage:
            return None
        windows = usage.get("windows")
        if not isinstance(windows, list) or not windows:
            return None
        remaining = []
        for w in windows:
            used = w.get("usedPercent") if isinstance(w, dict) else None
            if isinstance(used, (int, float)):
                remaining.append(100.0 - float(used))
        return min(remaining) if remaining else None


class AccountManager:
    def __init__(self, fail_threshold: int = 3, hub_client=None, on_disable=None, on_creds_updated=None):
        """fail_threshold 預設 3；帳號同步（reset_from_sync）時由面板「失敗禁用門檻」隨帳號一併覆寫。"""
        self.fail_threshold = max(1, int(fail_threshold))
        self.hub = hub_client                      # 雲端集中更新用（None 時 ensure_fresh 直接跳過）
        self.on_disable = on_disable               # (account_id, fail_count, reason) → 背景寫回 D1
        self.on_creds_updated = on_creds_updated   # (account_id, creds) → 同步更新本機快取
        self.lock = threading.RLock()
        self.refresh_lock = threading.Lock()
        self.accounts: dict[str, Account] = {}
        self.order: list[str] = []     # 以 email 為序的穩定排列
        self.active_id = ""

    # ── 同步與挑選 ──────────────────────────────────────────────────────────

    def reset_from_sync(self, rows: list, active_hint: str = "", fail_threshold: int | None = None) -> None:
        """套用雲端同步結果：帳號清單與面板「失敗禁用門檻」同一把鎖內原子落地（含啟動時的自動同步）。"""
        with self.lock:
            if fail_threshold is not None:
                self.fail_threshold = max(1, int(fail_threshold))
            accounts: dict[str, Account] = {}
            order: list[str] = []
            for row in rows:
                acct = Account(row)
                if not acct.id:
                    continue
                accounts[acct.id] = acct
                order.append(acct.id)
            self.accounts = accounts
            self.order = sorted(order, key=lambda i: (accounts[i].email, i))
            hint = accounts.get(active_hint or "")
            if hint is not None and not hint.proxy_disabled:
                self.active_id = hint.id
            else:
                self.active_id = self._best_id(set()) or ""

    def _best_id(self, exclude: set) -> str:
        """挑可用帳號中剩餘額度最高者；無額度資料視為 100%，分數相同按穩定順序。"""
        best_id, best_key = "", None
        for idx, acct_id in enumerate(self.order):
            acct = self.accounts.get(acct_id)
            if acct is None or acct.proxy_disabled or acct_id in exclude:
                continue
            remaining = acct.remaining_pct()
            key = (-100.0 if remaining is None else -remaining, idx)
            if best_key is None or key < best_key:
                best_id, best_key = acct_id, key
        return best_id

    def begin_request(self, tried: set) -> Account | None:
        """取得本次請求用的帳號；active 不可用（已試過／已禁用）時自動換下一支。"""
        with self.lock:
            active = self.accounts.get(self.active_id)
            if active is not None and not active.proxy_disabled and active.id not in tried:
                return active
            nxt = self._best_id(tried)
            if nxt:
                self._set_active(nxt)
                return self.accounts[nxt]
            return None

    def _set_active(self, account_id: str) -> None:
        self.active_id = account_id

    def set_active_manual(self, account_id: str) -> bool:
        """設定目前鎖定的帳號（GUI 呼叫前會先攔截已停用帳號）。"""
        with self.lock:
            if account_id in self.accounts:
                self._set_active(account_id)
                return True
            return False

    def apply_creds(self, account_id: str, creds: dict) -> None:
        updated = False
        with self.lock:
            acct = self.accounts.get(account_id)
            if acct is not None:
                acct.apply_creds(creds)
                updated = True
        if updated and self.on_creds_updated:
            try:
                self.on_creds_updated(account_id, creds)
            except Exception:
                pass

    # ── Token 更新（雲端集中執行，refresh_lock 避免併發重複換）────────────

    def ensure_fresh(self, acct: Account, force: bool = False) -> None:
        if self.hub is None:
            return
        if not force and acct.token_fresh():
            return
        with self.refresh_lock:
            if not force and acct.token_fresh():
                return
            creds = self.hub.refresh(acct.id, force=force)
            self.apply_creds(acct.id, creds)

    # ── 失敗／成功回報（只在禁用事件寫回 D1，平常轉發不寫）─────────────────

    def report_failure(self, acct: Account, reason: str, immediate: bool = False) -> bool:
        """回報一次失敗；回傳是否觸發禁用（429／refresh_invalid 為 immediate）。

        觸發禁用時：本機即刻切換下一支可用帳號，並透過 on_disable 背景寫回
        proxy_disabled / fail_count / last_used_at / usage_error（不動 enabled）。
        """
        with self.lock:
            if immediate:
                acct.fail_count += 1
                disabled = True
            else:
                acct.fail_count += 1
                disabled = acct.fail_count >= self.fail_threshold
            fail_count = acct.fail_count
            acct.last_used_at = now_ms()
            if disabled:
                acct.proxy_disabled = True
                if self.active_id == acct.id:
                    self._set_active(self._best_id(set()) or "")
        if disabled and self.on_disable:
            try:
                self.on_disable(acct.id, fail_count, reason)
            except Exception:
                pass
        return disabled

    def report_success(self, acct: Account) -> None:
        with self.lock:
            acct.fail_count = 0
            acct.last_used_at = now_ms()

    # ── GUI 讀取 ────────────────────────────────────────────────────────────

    def usage_targets(self) -> list:
        """供額度查詢執行緒用的可直連帳號（有 token 且有 account_id）。"""
        with self.lock:
            return [a for a in self.accounts.values() if a.access_token and a.account_id]

    def set_local_usage(self, account_id: str, usage: dict) -> None:
        with self.lock:
            acct = self.accounts.get(account_id)
            if acct is not None:
                acct.local_usage = usage
                if isinstance(usage, dict) and isinstance(usage.get("planType"), str) and usage["planType"]:
                    acct.plan_type = usage["planType"]

    def snapshot(self) -> list:
        """回傳表格顯示用快照（含狀態字串），供 GUI 跨執行緒安全讀取。"""
        with self.lock:
            out = []
            for acct_id in self.order:
                acct = self.accounts[acct_id]
                if acct.proxy_disabled:
                    status = "已停用"
                elif acct_id == self.active_id:
                    status = "使用中"
                else:
                    status = "待命"
                out.append({
                    "id": acct_id,
                    "email": acct.email or acct.account_id or acct_id,
                    "plan_type": acct.plan_type,
                    "primary": self._window_pct(acct, "primary"),
                    "secondary": self._window_pct(acct, "secondary"),
                    "status": status,
                    "active": acct_id == self.active_id,
                })
            return out

    @staticmethod
    def _format_window_countdown(w: dict, fetched_at) -> str:
        """先加 60 秒再無條件捨去（d / h / m，前補等寬空白 U+2007）；無重置時間時回空字串。"""
        now_sec = time.time()
        target_sec = None
        reset_at = w.get("resetAt")
        reset_after = w.get("resetAfterSeconds")
        if isinstance(reset_at, (int, float)) and reset_at > 0:
            target_sec = float(reset_at)
        elif isinstance(reset_after, (int, float)):
            base = float(fetched_at) if isinstance(fetched_at, (int, float)) and fetched_at > 0 else now_sec
            target_sec = base + float(reset_after)
        if target_sec is None:
            return ""
        rem = target_sec - now_sec
        if rem <= 0:
            return ""
        adj = int(rem + 60)
        if adj >= 86400:
            n, unit = adj // 86400, "d"
        elif adj >= 3600:
            n, unit = adj // 3600, "h"
        else:
            n, unit = adj // 60, "m"
        return f"\u2007{n}{unit}" if n < 10 else f"{n}{unit}"

    @staticmethod
    def _window_pct(acct: Account, name: str) -> str:
        usage = acct.local_usage or acct.usage
        if not usage:
            return "—"
        fetched_at = usage.get("fetchedAt")
        for w in usage.get("windows") or []:
            if isinstance(w, dict) and w.get("name") == name:
                used = w.get("usedPercent")
                if isinstance(used, (int, float)):
                    pct = f"{max(0.0, 100.0 - float(used)):.0f}%"
                    cd = AccountManager._format_window_countdown(w, fetched_at)
                    return f"{pct} ({cd})" if cd else pct
        return "—"
