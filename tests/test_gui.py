"""GUI 冒煙測試：不碰網路，只驗證視窗建構、表格更新與帳號切換路徑。"""

import os
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # api-test/
sys.path.insert(0, os.path.join(ROOT, "codex-proxy"))                # 本機代理模組

import tkinter as tk

import gui
import hub as hub_mod
from accounts import AccountManager

FUTURE_MS = 1765000000000


def make_rows():
    return [
        {"id": "acc-a", "email": "a@example.com", "account_id": "accid-a",
         "access_token": "tok-a", "expires_at": FUTURE_MS,
         "usage": {"fetchedAt": 1, "planType": "plus", "windows": [
             {"name": "primary", "usedPercent": 12},
             {"name": "secondary", "usedPercent": 30},
         ]}},
        {"id": "acc-b", "email": "b@example.com", "account_id": "accid-b",
         "access_token": "tok-b", "expires_at": FUTURE_MS, "usage": None},
    ]


class TestGuiSmoke(unittest.TestCase):
    def setUp(self):
        self.root = tk.Tk()
        self.root.withdraw()

    def tearDown(self):
        self.root.destroy()

    def test_construct_refresh_and_manual_switch(self):
        manager = AccountManager(3)
        manager.reset_from_sync(make_rows(), active_hint="acc-a")
        client = hub_mod.HubClient("", "")
        reporter = hub_mod.Reporter(client)

        with mock.patch.object(gui.messagebox, "showerror"), \
             mock.patch.object(gui.messagebox, "showinfo"), \
             mock.patch("config.set_active_account") as persist:
            app = gui.App(self.root, manager, client, reporter, 8787)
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
            self.assertEqual(values_a[2], "88%")   # 100 - 12
            self.assertEqual(values_a[3], "70%")   # 100 - 30
            self.assertEqual(values_a[4], "使用中")
            self.assertEqual(app.tree.item("acc-b", "values")[4], "待命")

            # 代理狀態就位 → 右下角只顯示監聽位址
            app.put("proxy_status", (True, None))
            app._poll_queue()
            self.assertEqual(app.status_var.get(), "127.0.0.1:8787")

            # 手動切換：選 acc-b → 設為目前帳號、寫回 config
            app.tree.focus("acc-b")
            app.on_set_active()
            self.assertEqual(manager.active_id, "acc-b")
            persist.assert_called_once_with("acc-b")
            app.put("refresh")
            app._poll_queue()
            self.assertEqual(app.tree.item("acc-b", "values")[0], "b@example.com")
            self.assertEqual(app.tree.item("acc-b", "values")[4], "使用中")

            # 已停用帳號不可手動設為目前
            with manager.lock:
                manager.accounts["acc-a"].proxy_disabled = True
            app.tree.focus("acc-a")
            app.on_set_active()
            self.assertEqual(manager.active_id, "acc-b")

    def test_port_conflict_status(self):
        manager = AccountManager(3)
        client = hub_mod.HubClient("", "")
        reporter = hub_mod.Reporter(client)
        with mock.patch.object(gui.messagebox, "showerror"), \
             mock.patch.object(gui.messagebox, "showinfo"):
            app = gui.App(self.root, manager, client, reporter, 8787)
            min_w, min_h = self.root.minsize()
            self.assertGreaterEqual(min_w, self.root.winfo_reqwidth())
            self.assertGreaterEqual(min_h, self.root.winfo_reqheight())
            self.assertEqual(app.default_size, (min_w, min_h))
            app.put("proxy_status", (False, "127.0.0.1:8787（連接埠被佔用）"))
            app._poll_queue()
            self.assertIn("被佔用", app.status_var.get())

    def test_reload_hub_config_creates_file_and_updates_client(self):
        manager = AccountManager(3)
        client = hub_mod.HubClient("", "")
        reporter = hub_mod.Reporter(client)
        tmp = os.path.join(self.__class__.__name__ + "-gui-config.json")
        with mock.patch("config.config_path", return_value=tmp), \
             mock.patch.object(gui.messagebox, "showinfo") as info:
            try:
                app = gui.App(self.root, manager, client, reporter, 8787)
                # 首次尚未填寫 → 自動建檔並提示填寫路徑
                self.assertFalse(app._reload_hub_config())
                self.assertTrue(os.path.exists(tmp))
                info.assert_called_once()
                self.assertIn(tmp, info.call_args[0][1])

                # 寫入設定後再過載 → 立即生效免重開
                with open(tmp, "w", encoding="utf-8") as fh:
                    fh.write('{"hub_url": "https://hub.example.com/", "password": "pw"}')
                self.assertTrue(app._reload_hub_config())
                self.assertEqual(client.base, "https://hub.example.com")
                self.assertEqual(client.password, "pw")
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)

    def test_long_email_fits_columns_and_hscroll_logic(self):
        """超長 Email 撐寬 email 欄 + 水平捲軸決策——全程不顯示視窗。
        顯示分支用純邏輯與直接驅動回呼驗證（不依賴實際渲染/DPI）。"""
        long_email = "very.long.account.name.for.testing.overflow.and.ellipsis@enterprise-subdomain.example.com"
        rows = make_rows() + [
            {"id": "acc-long", "email": long_email, "account_id": "accid-long",
             "access_token": "tok-long", "expires_at": FUTURE_MS,
             "usage": {"fetchedAt": 1, "planType": "team", "windows": [
                 {"name": "primary", "usedPercent": 45},
                 {"name": "secondary", "usedPercent": 80},
             ]}},
        ]
        manager = AccountManager(3)
        manager.reset_from_sync(rows, active_hint="acc-a")
        client = hub_mod.HubClient("", "")
        reporter = hub_mod.Reporter(client)

        with mock.patch.object(gui.messagebox, "showerror"), \
             mock.patch.object(gui.messagebox, "showinfo"):
            app = gui.App(self.root, manager, client, reporter, 8787)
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
        self.assertTrue(sv("0.1", "0.9"))     # 兩邊都超出 → 顯示
        self.assertTrue(sv("0.2", "1.0"))    # 已捲動 → 顯示
        self.assertFalse(sv("0.0", "1.0"))    # 沒超出 → 隱藏
        self.assertFalse(sv(None, None))          # 壞輸入 → 隱藏

        # 整合：直接驅動回呼驗開關（不需映射視窗、不營 update）
        self.assertFalse(app._hscroll_visible)
        app._on_xscroll("0.1", "0.9")
        self.assertTrue(app._hscroll_visible)
        self.assertEqual(app.hscroll.winfo_manager(), "grid")
        app._on_xscroll("0.0", "1.0")
        self.assertFalse(app._hscroll_visible)
        self.assertEqual(app.hscroll.winfo_manager(), "")


if __name__ == "__main__":
    unittest.main()
