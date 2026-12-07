"""極簡設定：config.json 僅存規劃書第 6.2 節固定的 5 個鍵，不多不少。

{
  "hub_url": "https://your-key-dove.pages.dev",
  "password": "",
  "port": 8787,
  "fail_threshold": 3,
  "active_account_id": ""
}
"""

import json
import os

CONFIG_KEYS = ("hub_url", "password", "port", "fail_threshold", "active_account_id")

DEFAULTS = {
    "hub_url": "",
    "password": "",
    "port": 8787,
    "fail_threshold": 3,
    "active_account_id": "",
}


def config_path() -> str:
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")


def ensure_exists() -> str:
    """若 config.json 尚不存在，以預設值建立並回傳檔案路徑。"""
    path = config_path()
    if not os.path.exists(path):
        save(dict(DEFAULTS))
    return path


def load() -> dict:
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
    cfg["password"] = str(cfg["password"] or "")
    try:
        port = int(cfg["port"])
    except (TypeError, ValueError):
        port = DEFAULTS["port"]
    cfg["port"] = port if 1 <= port <= 65535 else DEFAULTS["port"]
    try:
        threshold = int(cfg["fail_threshold"])
    except (TypeError, ValueError):
        threshold = DEFAULTS["fail_threshold"]
    cfg["fail_threshold"] = threshold if threshold >= 1 else DEFAULTS["fail_threshold"]
    cfg["active_account_id"] = str(cfg["active_account_id"] or "")
    return cfg


def save(cfg: dict) -> None:
    out = {key: cfg.get(key, DEFAULTS[key]) for key in CONFIG_KEYS}
    tmp = config_path() + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, config_path())


def set_active_account(account_id: str) -> None:
    """僅更新 active_account_id 一個鍵，其餘欄位原樣保留。"""
    cfg = load()
    cfg["active_account_id"] = account_id
    save(cfg)
