"""端對端驗證用：起一個含 2 個假帳號的 mock KEY DOVE，把 URL 寫進 codex-proxy/e2e-ports.json 後常駐。

僅供人工驗證 codex-proxy.exe 用（於 api-test 根目錄執行 `python tests/e2e_codex_hub.py`），
結束時直接砍掉行程。
"""

import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))  # tests/
ROOT = os.path.dirname(HERE)  # api-test/
sys.path.insert(0, HERE)

from mock_hub import MockHub

FUTURE_MS = int(time.time() * 1000) + 3600_000


def usage(primary, secondary):
    return {
        "fetchedAt": 1765000000, "planType": "plus",
        "windows": [
            {"name": "primary", "usedPercent": primary, "windowSeconds": 18000,
             "resetAt": 1765018000, "resetAfterSeconds": 18000},
            {"name": "secondary", "usedPercent": secondary, "windowSeconds": 604800,
             "resetAt": 1765600000, "resetAfterSeconds": 604800},
        ],
    }


def main():
    hub = MockHub(proxy_password="e2e-pass")
    hub.add_account("acc-a", "a@example.com", "accid-a", "tok-a",
                    expires_at=FUTURE_MS, usage=usage(12, 35))
    hub.add_account("acc-b", "b@example.com", "accid-b", "tok-b",
                    expires_at=FUTURE_MS, usage=usage(40, 10))
    ports = {"hub_url": hub.url}
    with open(os.path.join(ROOT, "codex-proxy", "e2e-ports.json"), "w", encoding="utf-8") as fh:
        json.dump(ports, fh)
    print(f"mock hub ready: {hub.url}", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        hub.stop()


if __name__ == "__main__":
    main()
