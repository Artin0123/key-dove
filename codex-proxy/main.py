"""codex-proxy 入口（由啟動器以 CreateNoWindow 無黑窗執行 main.py）。

啟動順序：
  1. 載入 config.json（首次執行自動以預設值建立）
  2. 建立 HubClient / Reporter / AccountManager（禁用事件 → 背景寫回 D1）
  3. 載入同資料夾 cache.json 本機快取（若有且 hub_url 相符，啟動即立即可用，不須等雲端同步）
  4. 背景執行緒啟動 ThreadingHTTPServer（127.0.0.1:<port>，繫結失敗回報 GUI）
  5. 開 Tkinter 視窗；關閉視窗即結束全部常駐執行緒
"""

import sys
import threading
import tkinter as tk

import cache
import config
import gui
import hub
import proxy
from accounts import AccountManager, now_ms

# 讓 main.py 以「所在資料夾」為 module path（直接執行／啟動器皆以絕對路徑呼叫）
if __package__ in (None, ""):
    sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))


def main() -> None:
    gui.apply_windows_dpi()
    gui.apply_app_id()
    config.ensure_exists()
    cfg = config.load()

    hub_client = hub.HubClient(cfg["hub_url"], cfg["proxy_password"])
    reporter = hub.Reporter(hub_client)
    manager = AccountManager(hub_client=hub_client)  # 門檻預設 3，由本機快取或首次同步覆寫
    ctx = proxy.ProxyContext(manager, reporter, cfg["port"])

    # 啟動即載入同站台的本機快取：尚未連上雲端或斷網時代理與介面皆可立即可用
    cached = cache.load(cfg["hub_url"])
    if cached is not None:
        manager.reset_from_sync(
            cached["accounts"],
            active_hint=cfg["active_account_id"],
            fail_threshold=cached["fail_threshold"],
        )
        if cached["test_model"]:
            ctx.models = [cached["test_model"]]

    def on_creds_updated(account_id: str, creds: dict) -> None:
        try:
            cache.update_account_creds(hub_client.base, account_id, creds)
        except OSError:
            pass

    manager.on_creds_updated = on_creds_updated

    root = tk.Tk()
    root.withdraw()  # 先建 App 再顯示，避免閃白窗
    app = gui.App(root, manager, hub_client, reporter, cfg["port"], proxy_ctx=ctx)

    def on_disable(account_id: str, fail_count: int, reason: str) -> None:
        reporter.submit_status({
            "id": account_id,
            "proxy_disabled": True,
            "fail_count": fail_count,
            "last_used_at": now_ms(),
            "usage_error": (reason or "proxy failure")[:500],
        })
        app.put("refresh")

    manager.on_disable = on_disable

    def run_proxy() -> None:
        try:
            server = proxy.make_server(ctx)
        except OSError as err:
            app.put("proxy_status", (False, f"127.0.0.1:{cfg['port']}（連接埠被佔用）"))
            return
        app.put("proxy_status", (True, None))
        server.serve_forever()

    threading.Thread(target=run_proxy, daemon=True, name="proxy").start()
    gui.apply_dark_titlebar(root)
    root.deiconify()
    def on_close() -> None:
        app.save_entries()
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    root.mainloop()


if __name__ == "__main__":
    main()
