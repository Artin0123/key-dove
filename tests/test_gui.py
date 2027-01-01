"""GUI 冒煙測試：不碰網路，只驗證視窗建構、表格更新與帳號切換路徑。"""

import os
import sys
import threading
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # api-test/
sys.path.insert(0, os.path.join(ROOT, "codex-proxy"))  # 本機代理模組

import tkinter as tk

import cache
import gui
import config
import hub as hub_mod
from accounts import AccountManager

FUTURE_MS = 1765000000000


def make_rows():
    return [
        {
            "id": "acc-a",
            "email": "a@example.com",
            "account_id": "accid-a",
            "access_token": "tok-a",
            "expires_at": FUTURE_MS,
            "usage": {
                "fetchedAt": 1,
                "planType": "plus",
                "windows": [
                    {"name": "primary", "usedPercent": 12},
                    {"name": "secondary", "usedPercent": 30},
                ],
            },
        },
        {
            "id": "acc-b",
            "email": "b@example.com",
            "account_id": "accid-b",
            "access_token": "tok-b",
            "expires_at": FUTURE_MS,
            "usage": None,
        },
    ]


class TestGuiSmoke(unittest.TestCase):
    def setUp(self):
        self.root = tk.Tk()
        self.root.withdraw()

    def tearDown(self):
        self.root.destroy()

    def make_app(self, manager=None):
        """五個測試共用的 App 建構（回傳 app 與 hub client）。"""
        manager = manager or AccountManager(3)
        client = hub_mod.HubClient("", "")
        reporter = hub_mod.Reporter(client)
        return gui.App(self.root, manager, client, reporter, 18787), client

    def test_construct_refresh_and_manual_switch(self):
        manager = AccountManager(3)
        manager.reset_from_sync(make_rows(), active_hint="acc-a")

        with mock.patch("config.set_active_account") as persist:
            app, _ = self.make_app(manager)
            min_w, min_h = self.root.minsize()
            self.assertGreaterEqual(min_w, self.root.winfo_reqwidth())
            self.assertGreaterEqual(min_h, self.root.winfo_reqheight())
            self.assertEqual(app.default_size, (min_w, min_h))

            # 表格更新：2 列，無多餘字首符號、顯示剩餘 % 與狀態文字
            app.put("refresh")
            app._poll_queue()
            children = app.tree.get_children()
            self.assertEqual(len(children), 2)
            values_a = app.tree.item("acc-a", "values")
            self.assertEqual(values_a[0], "a@example.com")
            self.assertEqual(values_a[1], "plus")
            self.assertEqual(values_a[2], "88%")  # 100 - 12
            self.assertEqual(values_a[3], "70%")  # 100 - 30
            self.assertEqual(values_a[4], "使用中")
            self.assertEqual(app.tree.item("acc-b", "values")[4], "待命")

            # 代理狀態就位，點擊「複製轉發地址」按鈕複製完整 API 端點網址
            app.put("proxy_status", (True, None))
            app._poll_queue()
            self.assertFalse(hasattr(app, "listen_label"))
            self.assertFalse(hasattr(app, "status_var"))
            app.btn_copy.invoke()
            self.assertEqual(
                self.root.clipboard_get(), "http://127.0.0.1:18787/v1/responses"
            )
            self.assertEqual(
                app.msg_var.get(), "已複製 http://127.0.0.1:18787/v1/responses"
            )
            self.assertEqual(app.msg_label.cget("fg"), gui.OK)

            # 手動切換：選 acc-b → 設為目前帳號、寫回 config
            app.tree.focus("acc-b")
            app.on_set_active()
            self.assertEqual(manager.active_id, "acc-b")
            persist.assert_called_once_with("acc-b")
            app.put("refresh")
            app._poll_queue()
            self.assertEqual(app.tree.item("acc-b", "values")[0], "b@example.com")
            self.assertEqual(app.tree.item("acc-b", "values")[4], "使用中")

            # 已停用帳號不可手動設為目前 → 狀態列提示，切換不生效
            with manager.lock:
                manager.accounts["acc-a"].proxy_disabled = True
            app.tree.focus("acc-a")
            app.on_set_active()
            self.assertEqual(manager.active_id, "acc-b")
            self.assertIn("已停用", app.msg_var.get())

    def test_port_conflict_status(self):
        app, _ = self.make_app()
        min_w, min_h = self.root.minsize()
        self.assertGreaterEqual(min_w, self.root.winfo_reqwidth())
        self.assertGreaterEqual(min_h, self.root.winfo_reqheight())
        self.assertEqual(app.default_size, (min_w, min_h))
        app.put("proxy_status", (False, "127.0.0.1:18787（連接埠被佔用）"))
        app._poll_queue()
        self.assertIn("被佔用", app.msg_var.get())
        self.assertEqual(app.msg_label.cget("fg"), gui.ERROR)

    def test_entries_apply_and_save(self):
        """連結／密碼／連接埠輸入框：已移除儲存按鈕；失焦或按 Enter 套用 hub client 並自動寫入 config.json；
        連接埠驗證與「下次啟動生效」提示；輸入框高度與表格列高一致。"""
        tmp = os.path.join(self.__class__.__name__ + "-gui-config.json")
        with mock.patch("config.config_path", return_value=tmp):
            try:
                app, client = self.make_app()
                self.assertFalse(hasattr(app, "btn_save"))
                self.assertFalse(hasattr(app, "on_save"))
                app.url_var.set("")
                app.pw_var.set("")

                # 未填齊 → 狀態列提示，不啟動同步
                self.assertFalse(app._apply_entries())
                self.assertEqual(app.msg_var.get(), "請先填入連結與代理轉發金鑰")

                # 填入後 → 立即套用到 hub client 並自動寫入 config.json
                app.url_var.set("https://hub.example.com/")
                app.pw_var.set("pw")
                self.assertTrue(app._apply_entries())
                self.assertEqual(client.base, "https://hub.example.com")
                self.assertEqual(client.proxy_password, "pw")
                self.assertTrue(os.path.exists(tmp))
                cfg = config.load()
                self.assertEqual(cfg["hub_url"], "https://hub.example.com")
                self.assertEqual(cfg["proxy_password"], "pw")
                self.assertEqual(cfg["port"], 18787)

                # 改連接埠並觸發儲存 → 自動存檔成功，並提示下次啟動才生效（本機伺服器已綁 18787）
                app.port_var.set("9000")
                app.save_entries("port")
                self.assertEqual(app.msg_var.get(), "已儲存設定，連接埠於下次啟動生效")
                self.assertEqual(config.load()["port"], 9000)

                # 無效非空連接埠 → 狀態列紅字提示，不覆蓋 config.json
                app.port_var.set("abc")
                app.save_entries("port")
                self.assertEqual(app.msg_var.get(), "連接埠需為 1–65535 的數字")
                self.assertEqual(app.msg_label.cget("fg"), gui.ERROR)
                self.assertEqual(config.load()["port"], 9000)

                # 清空連接埠準備重打 → 不留錯誤紅字，也不覆蓋 config.json
                app.port_var.set("")
                app.save_entries("port")
                self.assertEqual(app.msg_var.get(), "")
                self.assertEqual(config.load()["port"], 9000)

                # 輸入框高度 = 表格列高（需求高 + 2×ipady，誤差 ≤ 1px）
                row_px = round(30 * app._scale)
                for ent in app.entries:
                    h = ent.winfo_reqheight() + 2 * ent.grid_info()["ipady"]
                    self.assertLessEqual(abs(h - row_px), 1)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)

    def test_status_messages_replaced_popups(self):
        """狀態列取代彈窗：錯誤紅色、成功綠色、提示淺色，跨執行緒事件也走狀態列。"""
        app, _ = self.make_app()

        app.put("error", "同步雲端失敗：密碼錯誤")
        app._poll_queue()
        self.assertEqual(app.msg_var.get(), "同步雲端失敗：密碼錯誤")
        self.assertEqual(app.msg_label.cget("fg"), gui.ERROR)
        self.assertFalse(app.busy)

        app.put("info", "同步完成")
        app._poll_queue()
        self.assertEqual(app.msg_var.get(), "同步完成")
        self.assertEqual(app.msg_label.cget("fg"), gui.FG)

        # 未選列時設為目前帳號 → 狀態列提示
        app.on_set_active()
        self.assertEqual(app.msg_var.get(), "請先在清單中點選一個帳號")

        # 連結未填時開啟 KEY DOVE → 不開瀏覽器，狀態列提示
        app.url_var.set("")
        with mock.patch("webbrowser.open") as open_hub:
            app.on_open_hub()
        open_hub.assert_not_called()
        self.assertEqual(app.msg_var.get(), "請先填入 KEY DOVE 連結")

    def test_oauth_click_again_cancels(self):
        """OAuth 等待中：按鈕變為「取消 OAuth」且可按，點選即設定取消；同步中則維持「OAuth 登入」且停用。"""
        app, _ = self.make_app()

        # 同步忙碌中：OAuth 按鈕維持原文字並停用（無取消對象）
        app._set_busy(True)
        self.assertEqual(app.btn_sync.cget("state"), "disabled")
        self.assertEqual(app.btn_oauth.cget("text"), "OAuth 登入")
        self.assertEqual(app.btn_oauth.cget("state"), "disabled")
        app.on_oauth()  # 停用中觸發也不應有任何效果
        self.assertIsNone(app._oauth_cancel)
        app._set_busy(False)

        # OAuth 等待中：按鈕變為「取消 OAuth」且可按，點選即取消
        app._oauth_cancel = threading.Event()
        app._set_busy(True)
        self.assertEqual(app.btn_oauth.cget("text"), "取消 OAuth")
        self.assertEqual(app.btn_oauth.cget("state"), "normal")
        self.assertFalse(hasattr(app, "btn_save"))
        app.on_oauth()
        self.assertTrue(app._oauth_cancel.is_set())

        # 流程結束（info/error 佇列處理）→ 回復原文字並解鎖
        app._oauth_cancel = None
        app._set_busy(False)
        self.assertEqual(app.btn_oauth.cget("text"), "OAuth 登入")
        self.assertEqual(app.btn_oauth.cget("state"), "normal")

    def test_long_email_fits_columns_and_hscroll_logic(self):
        """超長 Email 撐寬 email 欄 + 水平捲軸決策——全程不顯示視窗。
        顯示分支用純邏輯與直接驅動回呼驗證（不依賴實際渲染/DPI）。"""
        long_email = "very.long.account.name.for.testing.overflow.and.ellipsis@enterprise-subdomain.example.com"
        rows = make_rows() + [
            {
                "id": "acc-long",
                "email": long_email,
                "account_id": "accid-long",
                "access_token": "tok-long",
                "expires_at": FUTURE_MS,
                "usage": {
                    "fetchedAt": 1,
                    "planType": "team",
                    "windows": [
                        {"name": "primary", "usedPercent": 45},
                        {"name": "secondary", "usedPercent": 80},
                    ],
                },
            },
        ]
        manager = AccountManager(3)
        manager.reset_from_sync(rows, active_hint="acc-a")
        app, _ = self.make_app(manager)
        app.put("refresh")
        app._poll_queue()

        self.assertEqual(len(app.tree.get_children()), 3)
        values_long = app.tree.item("acc-long", "values")
        self.assertEqual(values_long[0], long_email)
        self.assertEqual(values_long[1], "team")
        self.assertEqual(values_long[2], "55%")
        self.assertEqual(values_long[3], "20%")
        self.assertEqual(values_long[4], "待命")
        self.assertTrue(app.tree.column("email", "stretch"))
        for col in ("plan", "primary", "secondary", "status"):
            self.assertFalse(app.tree.column(col, "stretch"))

        # 超長 Email 撐大 email minwidth（font.measure 不需映射視窗）
        email_w = app.tree.column("email", "minwidth")
        self.assertGreater(email_w, round(gui.BASE_COL_WIDTHS["email"] * app._scale))

        # 產品保證（算術而非渲染）：預設視窗寬度下全部欄位必然超出 → 捲軸會出現
        needed_w = sum(app.tree.column(c, "minwidth") for c in gui.COLUMNS)
        self.assertGreater(needed_w, app.default_size[0])

        # 捲軸決策（純邏輯）
        sv = gui.hscroll_visible
        self.assertTrue(sv("0.1", "0.9"))  # 兩邊都超出 → 顯示
        self.assertTrue(sv("0.2", "1.0"))  # 已捲動 → 顯示
        self.assertFalse(sv("0.0", "1.0"))  # 沒超出 → 隱藏
        self.assertFalse(sv(None, None))  # 壞輸入 → 隱藏

        # 整合：直接驅動回呼驗開關（不需映射視窗、不營 update）
        self.assertFalse(app._hscroll_visible)
        app._on_xscroll("0.1", "0.9")
        self.assertTrue(app._hscroll_visible)
        self.assertEqual(app.hscroll.winfo_manager(), "grid")
        app._on_xscroll("0.0", "1.0")
        self.assertFalse(app._hscroll_visible)
        self.assertEqual(app.hscroll.winfo_manager(), "")

        # 垂直捲軸：固定可視 5 列，與水平同一決策開關
        self.assertEqual(int(app.tree.cget("height")), 5)
        self.assertFalse(app._vscroll_visible)
        app._on_yscroll("0.2", "0.8")
        self.assertTrue(app._vscroll_visible)
        self.assertEqual(app.vscroll.winfo_manager(), "grid")
        app._on_yscroll("0.0", "1.0")
        self.assertFalse(app._vscroll_visible)
        self.assertEqual(app.vscroll.winfo_manager(), "")

    def test_sync_writes_cache_and_fallback_on_failure(self):
        """啟動預載快取立即渲染表格；雲端同步失敗保留快取並提示；成功時不同才寫入快取。"""
        tmp_cache = os.path.join(self.__class__.__name__ + "-gui-cache.json")
        tmp_cfg = os.path.join(self.__class__.__name__ + "-gui-cfg.json")
        with mock.patch("cache.cache_path", return_value=tmp_cache), \
             mock.patch("config.config_path", return_value=tmp_cfg), \
             mock.patch.object(gui.App, "_usage_worker"):
            try:
                rows = make_rows()
                rows[0]["refresh_token"] = "secret-rt"
                manager = AccountManager(3)
                manager.reset_from_sync(rows, active_hint="acc-a")

                app, client = self.make_app(manager)
                client.base = "https://hub.example.com"
                client.proxy_password = "pw"

                # 建構時即渲染既有（快取預載的）帳號，不須等雲端同步
                self.assertEqual(len(app.tree.get_children()), 2)

                # 雲端連不上 → 保留本地快取帳號，狀態列提示使用本地快取
                with mock.patch.object(client, "sync", side_effect=hub_mod.HubError("network", "offline")):
                    app._sync_worker()
                app._poll_queue()
                self.assertEqual(len(manager.snapshot()), 2)
                self.assertIn("使用本地快取", app.msg_var.get())
                self.assertEqual(app.msg_label.cget("fg"), gui.ERROR)

                # 雲端同步成功 → 寫入快取（不含 refresh_token）、同步補寫 active_account_id 並顯示同步完成
                with mock.patch.object(client, "sync", return_value=(rows, "gpt-6-luna", 3)):
                    app._sync_worker()
                app._poll_queue()
                self.assertEqual(app.msg_var.get(), "同步完成")
                self.assertEqual(config.load()["active_account_id"], "acc-a")
                self.assertTrue(os.path.isfile(tmp_cache))
                with open(tmp_cache, "r", encoding="utf-8") as fh:
                    self.assertNotIn("secret-rt", fh.read())

                # 再次同步相同內容 → 不重寫 cache.json
                with mock.patch.object(client, "sync", return_value=(rows, "gpt-6-luna", 3)), \
                     mock.patch("cache.os.replace") as replace_mock:
                    app._sync_worker()
                app._poll_queue()
                replace_mock.assert_not_called()

                # 同步途中 hub_url 被修改 → 不得把舊站台資料寫成新站台快取
                def sync_and_switch():
                    client.base = "https://hub-other.example.com"
                    return rows, "gpt-6-luna", 3

                with mock.patch.object(client, "sync", side_effect=sync_and_switch), \
                     mock.patch("cache.os.replace") as replace_mock:
                    app._sync_worker()
                app._poll_queue()
                replace_mock.assert_not_called()
                self.assertIsNone(cache.load("https://hub-other.example.com"))
            finally:
                for p in (tmp_cache, tmp_cache + ".tmp", tmp_cfg, tmp_cfg + ".tmp"):
                    if os.path.exists(p):
                        os.remove(p)


if __name__ == "__main__":
    unittest.main()
