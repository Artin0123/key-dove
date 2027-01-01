"""極簡設定：config.json 僅存規劃書第 6.2 節固定的 4 個鍵，不多不少。

{
  "hub_url": "https://your-key-dove.pages.dev",
  "proxy_password": "",
  "port": 18787,
  "active_account_id": ""
}

proxy_password 為 KEY DOVE「設定 → 代理轉發金鑰」（與 /proxy/* 同一把，不得與 ADMIN_PASSWORD 相同）；
失敗禁用門檻由面板統一管理，經 GET /api/codex/sync 帶給本機即時套用，不存於本檔。
"""

import json
import os
import threading

_LOCK = threading.RLock()

CONFIG_KEYS = ("hub_url", "proxy_password", "port", "active_account_id")

DEFAULTS = {
    "hub_url": "",
    "proxy_password": "",
    "port": 18787,
    "active_account_id": "",
}


def config_path() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    app_dir = os.path.dirname(here) if os.path.isfile(here) else here
    return os.path.join(app_dir, "config.json")


def ensure_exists() -> str:
    """若 config.json 尚不存在，以預設值建立並回傳檔案路徑。"""
    path = config_path()
    if not os.path.exists(path):
        save(dict(DEFAULTS))
    return path


def load() -> dict:
    with _LOCK:
        cfg = dict(DEFAULTS)
        path = config_path()
        if os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                if isinstance(data, dict):
                    for key in CONFIG_KEYS:
                        if key in data:
                            cfg[key] = data[key]
            except (OSError, ValueError):
                pass  # 損壞的設定檔以預設值重來，由呼叫端提示使用者
        cfg["hub_url"] = str(cfg["hub_url"] or "").strip().rstrip("/")
        cfg["proxy_password"] = str(cfg["proxy_password"] or "")
        try:
            port = int(cfg["port"])
        except (TypeError, ValueError):
            port = DEFAULTS["port"]
        cfg["port"] = port if 1 <= port <= 65535 else DEFAULTS["port"]
        cfg["active_account_id"] = str(cfg["active_account_id"] or "")
        return cfg


def save(cfg: dict) -> None:
    with _LOCK:
        out = {key: cfg.get(key, DEFAULTS[key]) for key in CONFIG_KEYS}
        tmp = config_path() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(out, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp, config_path())


def save_entries(hub_url: str, proxy_password: str, port: int | None) -> bool:
    """僅更新輸入框對應欄位（port 為 None 時保留原值）；有變更才寫檔，回傳是否寫入。"""
    with _LOCK:
        cfg = load()
        new_port = cfg["port"] if port is None else port
        if (
            cfg["hub_url"] == hub_url
            and cfg["proxy_password"] == proxy_password
            and cfg["port"] == new_port
        ):
            return False
        cfg.update({"hub_url": hub_url, "proxy_password": proxy_password, "port": new_port})
        save(cfg)
        return True


def set_active_account(account_id: str) -> None:
    """僅更新 active_account_id 一個鍵，其餘欄位原樣保留。"""
    with _LOCK:
        cfg = load()
        cfg["active_account_id"] = account_id
        save(cfg)
