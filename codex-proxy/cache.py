"""本機冷啟動快取：cache.json 存於與 codex-proxy.exe / config.json 相同資料夾。

設計原則：
  - 雲端（KEY DOVE）仍為唯一真相來源；本檔僅作啟動即時載入與離線降級快取。
  - 刻意排除 refresh_token（token 更新統一由雲端集中執行，本機轉發與查額度僅需 access_token）。
  - 寫入前正規化並比對現有檔案內容，有差異才以 .tmp + os.replace 原子覆蓋。
  - 以 hub_url 區分站台，切換 KEY DOVE 網址時不誤用舊站台快取；檔案損壞或缺失時靜默忽略。
"""

import json
import os
import threading

_LOCK = threading.RLock()


def cache_path() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    app_dir = os.path.dirname(here) if os.path.isfile(here) else here
    return os.path.join(app_dir, "cache.json")


def _safe_int(val, default: int = 0) -> int:
    try:
        return int(val or 0)
    except (TypeError, ValueError):
        return default


def _normalize_hub(hub_url: str) -> str:
    return str(hub_url or "").strip().rstrip("/")


def _normalize_account(row) -> dict | None:
    if not isinstance(row, dict):
        return None
    acct_id = str(row.get("id") or "").strip()
    if not acct_id:
        return None
    usage = row.get("usage") if isinstance(row.get("usage"), dict) else None
    plan_type = str(row.get("plan_type") or "")
    if not plan_type and usage and isinstance(usage.get("planType"), str):
        plan_type = usage["planType"]
    return {
        "id": acct_id,
        "email": str(row.get("email") or ""),
        "account_id": str(row.get("account_id") or ""),
        "plan_type": plan_type,
        "id_token": str(row.get("id_token") or ""),
        "access_token": str(row.get("access_token") or ""),
        "expires_at": _safe_int(row.get("expires_at")),
        "proxy_disabled": bool(row.get("proxy_disabled")),
        "fail_count": _safe_int(row.get("fail_count")),
        "last_used_at": _safe_int(row.get("last_used_at")),
        "usage": usage,
    }


def _normalize_payload(hub_url: str, accounts: list, test_model: str, fail_threshold: int) -> dict:
    by_id: dict[str, dict] = {}
    for row in accounts or []:
        norm = _normalize_account(row)
        if norm is not None:
            by_id[norm["id"]] = norm
    return {
        "hub_url": _normalize_hub(hub_url),
        "test_model": str(test_model or "").strip(),
        "fail_threshold": max(1, int(fail_threshold)),
        "accounts": [by_id[k] for k in sorted(by_id)],
    }


def _serialize(payload: dict) -> str:
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, indent=2) + "\n"


def _write_atomic(path: str, text: str) -> None:
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except OSError:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise


def load(hub_url: str) -> dict | None:
    """載入與指定 hub_url 相符的本機快取；不存在、損壞或站台不符一律回傳 None。"""
    expected = _normalize_hub(hub_url)
    if not expected:
        return None
    with _LOCK:
        path = cache_path()
        if not os.path.isfile(path):
            return None
        try:
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict):
            return None
        if _normalize_hub(data.get("hub_url")) != expected:
            return None
        if not isinstance(data.get("accounts"), list):
            return None
        raw_threshold = data.get("fail_threshold")
        if isinstance(raw_threshold, bool):
            return None
        try:
            threshold = int(raw_threshold)
        except (TypeError, ValueError):
            return None
        return _normalize_payload(
            expected,
            data["accounts"],
            data.get("test_model") or "",
            threshold,
        )


def save_if_changed(hub_url: str, accounts: list, test_model: str, fail_threshold: int) -> bool:
    """正規化並與現有 cache.json 比對，不同才原子寫入；回傳是否實際寫檔。"""
    norm_hub = _normalize_hub(hub_url)
    if not norm_hub:
        return False
    with _LOCK:
        payload = _normalize_payload(norm_hub, accounts, test_model, fail_threshold)
        new_text = _serialize(payload)
        path = cache_path()
        if os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    if fh.read() == new_text:
                        return False
            except OSError:
                pass
        _write_atomic(path, new_text)
        return True


def update_account_creds(hub_url: str, account_id: str, creds: dict) -> bool:
    """雲端 refresh 換得新憑證時順手更新本機快取（不存 refresh_token）；有變更才寫檔。"""
    if not hub_url or not account_id or not isinstance(creds, dict):
        return False
    with _LOCK:
        data = load(hub_url)
        if data is None:
            return False
        target = next((a for a in data["accounts"] if a["id"] == account_id), None)
        if target is None:
            return False
        changed = False
        for field in ("access_token", "id_token", "email", "plan_type"):
            val = creds.get(field)
            if val:
                sval = str(val)
                if target[field] != sval:
                    target[field] = sval
                    changed = True
        if creds.get("expires_at"):
            exp = _safe_int(creds["expires_at"])
            if target["expires_at"] != exp:
                target["expires_at"] = exp
                changed = True
        if not changed:
            return False
        _write_atomic(cache_path(), _serialize(data))
        return True
