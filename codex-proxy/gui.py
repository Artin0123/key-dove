"""Tkinter 深色平面視窗（660x420 起跳，依 DPI 縮放）：帳號表格 + 底部按鈕列（右下角顯示監聽位址）。

嚴格禁止加戲（規劃書第 6.3 節）：沒有 Log 檢視區、設定彈窗、系統托盤、暗亮切換或額外分頁。
跨執行緒一律透過 queue + root.after() 更新 UI。
"""

from concurrent.futures import ThreadPoolExecutor
import ctypes
import ctypes.wintypes
import os
import queue
import threading
import tkinter as tk
from tkinter import font as tkfont, messagebox, ttk
import webbrowser

import config
import oauth
import upstream

BG = "#0f172a"
CARD = "#1e293b"
CARD_ALT = "#172033"
BORDER = "#334155"
FG = "#e2e8f0"
MUTED = "#94a3b8"
ACCENT = "#38bdf8"
SELECTED = "#334155"
FONT_FAMILY = "Microsoft YaHei"
FONT_SIZE = 11

COLUMNS = ("email", "plan", "primary", "secondary", "status")
HEADINGS = ("Email", "等級", "主要", "次要", "狀態")
BASE_COL_WIDTHS = {
    "email": 270,
    "plan": 70,
    "primary": 75,
    "secondary": 75,
    "status": 95,
}


def apply_windows_dpi() -> None:
    """高 DPI：優先 Per-Monitor V2，退化到系統 DPI Aware。"""
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def apply_dark_titlebar(root: tk.Tk) -> None:
    """原生深色標題列（Win10/11 DWMWA_USE_IMMERSIVE_DARK_MODE；Win11 順帶對齊視窗底色）。"""
    try:
        root.update_idletasks()
        hwnd = ctypes.wintypes.HWND(int(root.frame(), 0))
        dwm = ctypes.windll.dwmapi.DwmSetWindowAttribute
        value = ctypes.c_int(1)
        if dwm(hwnd, 20, ctypes.byref(value), ctypes.sizeof(value)) != 0:
            dwm(hwnd, 19, ctypes.byref(value), ctypes.sizeof(value))
        # Win11 (22000+) 對齊 BG (#0f172a → BGR 0x002a170f) 與 FG (#e2e8f0 → 0x00f0e8e2)；Win10 安全忽略
        caption_bg = ctypes.c_int(0x002A170F)
        caption_fg = ctypes.c_int(0x00F0E8E2)
        dwm(hwnd, 35, ctypes.byref(caption_bg), ctypes.sizeof(caption_bg))
        dwm(hwnd, 36, ctypes.byref(caption_fg), ctypes.sizeof(caption_fg))
    except Exception:
        pass


def apply_window_icon(root: tk.Tk) -> None:
    """設定視窗與工作列圖示（同資料夾的 codex-proxy.ico）。"""
    ico = os.path.join(os.path.dirname(os.path.abspath(__file__)), "codex-proxy.ico")
    if os.path.isfile(ico):
        try:
            root.iconbitmap(default=ico)
        except Exception:
            pass


def _dpi_scale() -> float:
    """系統 DPI 縮放倍率（96 DPI = 1.0），非 Windows 或失敗時退回 1.0。"""
    try:
        dpi = ctypes.windll.user32.GetDpiForSystem()
        return max(1.0, dpi / 96.0)
    except Exception:
        return 1.0


def _scale_tk(root: tk.Tk) -> float:
    scale = _dpi_scale()
    try:
        dpi = ctypes.windll.user32.GetDpiForSystem()
        root.tk.call("tk", "scaling", dpi / 72.0)
    except Exception:
        pass
    return scale


def hscroll_visible(first, last) -> bool:
    """水平捲軸顯示決策（純邏輯，供測試直接驗證）：
    內容寬度超出可視範圍（已捲動或右侧還有未顯示部分）才顯示；壞輸入視為不需要。"""
    try:
        f, l = float(first), float(last)
    except (TypeError, ValueError):
        return False
    return f > 0.0 or l < 1.0


class App:
    def __init__(
        self,
        root: tk.Tk,
        manager,
        hub_client,
        reporter,
        proxy_port: int,
        proxy_ctx=None,
    ):
        self.root = root
        self.manager = manager
        self.hub = hub_client
        self.reporter = reporter
        self.port = proxy_port
        self.proxy_ctx = proxy_ctx
        self.busy = False
        self.proxy_ok: bool | None = None
        self._usage_gen = 0
        self.ui_queue: queue.Queue = queue.Queue()

        root.title("codex-proxy")
        root.configure(bg=BG)
        apply_window_icon(root)
        apply_dark_titlebar(root)
        scale = _scale_tk(root)
        self._scale = scale
        pad_x = round(14 * scale)

        # ── 第 1 塊：帳號表格 ───────────────────────────────────────────
        style = ttk.Style()
        style.theme_use("clam")
        style.configure(
            "Treeview",
            background=CARD,
            fieldbackground=CARD,
            foreground=FG,
            rowheight=round(30 * scale),
            borderwidth=0,
            font=(FONT_FAMILY, FONT_SIZE),
        )
        style.layout("Treeview", [("Treeview.treearea", {"sticky": "nswe"})])
        style.configure(
            "Treeview.Heading",
            background="#0b1220",
            foreground=MUTED,
            borderwidth=0,
            relief="flat",
            font=(FONT_FAMILY, FONT_SIZE, "bold"),
        )
        style.map(
            "Treeview",
            background=[("selected", SELECTED)],
            foreground=[("selected", FG)],
        )
        style.map("Treeview.Heading", background=[("active", "#0b1220")])
        style.configure(
            "Dark.Horizontal.TScrollbar",
            background=CARD,
            troughcolor="#0b1220",
            bordercolor=BORDER,
            arrowcolor=MUTED,
            relief="flat",
            borderwidth=0,
        )
        style.map(
            "Dark.Horizontal.TScrollbar",
            background=[("active", SELECTED), ("pressed", BORDER)],
        )

        self._cell_font = tkfont.Font(root=root, family=FONT_FAMILY, size=FONT_SIZE)
        self._head_font = tkfont.Font(
            root=root, family=FONT_FAMILY, size=FONT_SIZE, weight="bold"
        )

        mid = tk.Frame(root, bg=BORDER, padx=1, pady=1)
        mid.pack(
            fill="both",
            expand=True,
            padx=pad_x,
            pady=(round(12 * scale), round(6 * scale)),
        )
        mid.grid_rowconfigure(0, weight=1)
        mid.grid_columnconfigure(0, weight=1)
        self.hscroll = ttk.Scrollbar(
            mid, orient="horizontal", style="Dark.Horizontal.TScrollbar"
        )
        self._hscroll_visible = False
        self.tree = ttk.Treeview(
            mid,
            columns=COLUMNS,
            show="headings",
            selectmode="browse",
            xscrollcommand=self._on_xscroll,
        )
        self.hscroll.configure(command=self.tree.xview)
        self.tree.tag_configure("odd", background=CARD_ALT)
        self.tree.tag_configure("even", background=CARD)
        self.tree.bind("<Double-1>", lambda _e: self.on_set_active())
        for col, heading in zip(COLUMNS, HEADINGS):
            anchor = "w" if col == "email" else "center"
            self.tree.heading(col, text=heading, anchor=anchor)
            w = round(BASE_COL_WIDTHS[col] * scale)
            self.tree.column(
                col, width=w, minwidth=w, anchor=anchor, stretch=(col == "email")
            )
        self.tree.grid(row=0, column=0, sticky="nsew")

        # ── 第 2 塊：按鈕列 + 右下角監聽位址 ────────────────────────────
        self.status_var = tk.StringVar(value=f"127.0.0.1:{self.port}")
        btns = tk.Frame(root, bg=BG)
        btns.pack(fill="x", padx=pad_x, pady=(round(4 * scale), round(12 * scale)))
        self.btn_sync = self._button(btns, "同步雲端", self.on_sync)
        self.btn_oauth = self._button(btns, "OAuth 登入", self.on_oauth)
        self.btn_set = self._button(btns, "設為目前帳號", self.on_set_active)
        self.btn_open = self._button(btns, "開啟 key-dove", self.on_open_hub)
        tk.Label(
            btns,
            textvariable=self.status_var,
            bg=BG,
            fg=MUTED,
            font=(FONT_FAMILY, FONT_SIZE),
            anchor="e",
        ).pack(side="right", padx=(round(8 * scale), 0))

        root.update_idletasks()
        win_w = max(round(660 * scale), root.winfo_reqwidth())
        win_h = max(round(420 * scale), root.winfo_reqheight())
        pos_x = max(0, (root.winfo_screenwidth() - win_w) // 2)
        pos_y = max(0, (root.winfo_screenheight() - win_h) // 2)
        self.default_size = (win_w, win_h)
        root.geometry(f"{win_w}x{win_h}+{pos_x}+{pos_y}")
        root.minsize(win_w, win_h)

        root.after(100, self._poll_queue)
        root.after(200, self.on_sync)

    def _button(self, parent, text, command):
        s = self._scale
        btn = tk.Button(
            parent,
            text=text,
            command=command,
            bg=CARD,
            fg=FG,
            activebackground=SELECTED,
            activeforeground=FG,
            bd=0,
            highlightthickness=0,
            padx=round(14 * s),
            pady=round(6 * s),
            cursor="hand2",
            font=(FONT_FAMILY, FONT_SIZE),
        )
        btn.pack(side="left", padx=(0, round(8 * s)))
        return btn

    # ── 跨執行緒 UI 更新 ─────────────────────────────────────────────────

    def put(self, kind: str, payload=None) -> None:
        self.ui_queue.put((kind, payload))

    def _poll_queue(self) -> None:
        try:
            while True:
                kind, payload = self.ui_queue.get_nowait()
                if kind == "refresh":
                    self._refresh_table()
                elif kind == "proxy_status":
                    self.proxy_ok, message = payload
                    self._refresh_status(message=message)
                elif kind == "models" and self.proxy_ctx is not None:
                    self.proxy_ctx.models = [payload]
                elif kind == "error":
                    self._set_busy(False)
                    messagebox.showerror("codex-proxy", payload)
                elif kind == "info":
                    self._set_busy(False)
                    messagebox.showinfo("codex-proxy", payload)
                elif kind == "busy":
                    self._set_busy(payload)
        except queue.Empty:
            pass
        self.root.after(100, self._poll_queue)

    def _set_busy(self, busy: bool) -> None:
        self.busy = busy
        state = "disabled" if busy else "normal"
        self.btn_sync.configure(state=state)
        self.btn_oauth.configure(state=state)

    # ── 畫面更新 ────────────────────────────────────────────────────────

    def _refresh_status(self, message: str | None = None) -> None:
        if message is not None:
            self.status_var.set(message)
            return
        suffix = "" if self.proxy_ok is not False else "（連接埠被佔用）"
        self.status_var.set(f"127.0.0.1:{self.port}{suffix}")

    def _on_xscroll(self, first: str, last: str) -> None:
        self.hscroll.set(first, last)
        if hscroll_visible(first, last):
            if not self._hscroll_visible:
                self.hscroll.grid(row=1, column=0, sticky="ew")
                self._hscroll_visible = True
        elif self._hscroll_visible:
            self.hscroll.grid_remove()
            self._hscroll_visible = False

    def _fit_columns(self, rows: list) -> None:
        pad = round(20 * self._scale)
        for idx, (col, heading) in enumerate(zip(COLUMNS, HEADINGS)):
            min_w = max(
                round(BASE_COL_WIDTHS[col] * self._scale),
                self._head_font.measure(heading) + pad,
            )
            for row in rows:
                if col == "email":
                    val = row["email"]
                elif col == "plan":
                    val = row["plan_type"] or "—"
                else:
                    val = row[col]
                w = self._cell_font.measure(str(val)) + pad
                if w > min_w:
                    min_w = w
            self.tree.column(col, width=min_w, minwidth=min_w, stretch=(col == "email"))

    def _refresh_table(self) -> None:
        selected = self.tree.focus()
        self.tree.delete(*self.tree.get_children())
        rows = self.manager.snapshot()
        for idx, row in enumerate(rows):
            self.tree.insert(
                "",
                "end",
                iid=row["id"],
                tags=("odd" if idx % 2 else "even",),
                values=(
                    row["email"],
                    row["plan_type"] or "—",
                    row["primary"],
                    row["secondary"],
                    row["status"],
                ),
            )
        self._fit_columns(rows)
        if selected and self.tree.exists(selected):
            self.tree.selection_set(selected)
            self.tree.focus(selected)
        self._refresh_status()

    # ── 按鈕行為（背景執行緒做網路，UI 只收結果）────────────────────────

    def _reload_hub_config(self) -> bool:
        """從 config.json 重新載入 hub_url / password；未填寫時自動建檔並提示。"""
        path = config.ensure_exists()
        cfg = config.load()
        self.hub.base = cfg["hub_url"]
        self.hub.password = cfg["password"]
        if not self.hub.ready:
            messagebox.showinfo(
                "codex-proxy",
                "請先用記事本開啟以下設定檔：\n"
                f"{path}\n\n"
                "填入這兩項後存檔：\n"
                '• "hub_url"：你的 key-dove 網址（例如 "https://your-key-dove.pages.dev"）\n'
                '• "password"：key-dove 的 ADMIN_PASSWORD\n\n'
                "存檔後直接點選「同步雲端」即可。",
            )
            return False
        return True

    def on_sync(self) -> None:
        if self.busy:
            return
        if not self._reload_hub_config():
            self._refresh_status()
            return
        self._set_busy(True)
        threading.Thread(target=self._sync_worker, daemon=True).start()

    def _sync_worker(self) -> None:
        try:
            accounts, model = self.hub.sync()
        except Exception as err:
            self.put("error", f"同步雲端失敗：{err}")
            return
        with self.manager.lock:
            previous = self.manager.active_id
        self.manager.reset_from_sync(
            accounts, active_hint=previous or config.load()["active_account_id"]
        )
        with self.manager.lock:
            if self.manager.active_id and self.manager.active_id != previous:
                config.set_active_account(self.manager.active_id)
        if model:
            self.put("models", model)
        self.put("refresh")
        self.put("busy", False)
        self._usage_gen += 1
        gen = self._usage_gen
        threading.Thread(target=self._usage_worker, args=(gen,), daemon=True).start()

    def _fetch_one_usage(self, acct, gen: int) -> None:
        if gen != self._usage_gen:
            return
        try:
            usage = upstream.fetch_usage(acct.access_token, acct.account_id)
        except RuntimeError as err:
            if " 401" in str(err) or str(err).startswith("401"):
                try:
                    self.manager.ensure_fresh(acct, force=True)
                    usage = upstream.fetch_usage(acct.access_token, acct.account_id)
                except Exception:
                    return
            else:
                return
        except Exception:
            return
        if gen != self._usage_gen:
            return
        self.manager.set_local_usage(acct.id, usage)
        self.put("refresh")

    def _usage_worker(self, gen: int = 0) -> None:
        """小併發直連 wham/usage 更新本機即時額度（401 先經雲端強制更新重試一次）。"""
        try:
            targets = self.manager.usage_targets()
        except Exception:
            targets = []
        if not targets:
            return
        with ThreadPoolExecutor(max_workers=min(2, len(targets))) as pool:
            futures = [
                pool.submit(self._fetch_one_usage, acct, gen) for acct in targets
            ]
            for fut in futures:
                try:
                    fut.result()
                except Exception:
                    pass

    def on_oauth(self) -> None:
        if self.busy:
            return
        if not self._reload_hub_config():
            return
        self._set_busy(True)
        threading.Thread(target=self._oauth_worker, daemon=True).start()

    def _oauth_worker(self) -> None:
        try:
            fields = oauth.run_flow(self.hub)
        except oauth.OAuthError as err:
            self.put("error", f"OAuth 登入失敗：{err}")
            return
        except Exception as err:
            self.put("error", f"OAuth 登入失敗：{err}")
            return
        self.put(
            "info",
            f"已上傳帳號 {fields.get('email') or fields.get('account_id')}，正在同步雲端。",
        )
        self._sync_worker()

    def on_set_active(self) -> None:
        selected = self.tree.focus()
        if not selected:
            messagebox.showinfo("codex-proxy", "請先在清單中點選一個帳號。")
            return
        with self.manager.lock:
            acct = self.manager.accounts.get(selected)
            if acct is None:
                return
            disabled = bool(acct.proxy_disabled)
        if disabled:
            messagebox.showinfo(
                "codex-proxy",
                "該帳號已被停用，請等待每日巡檢自動恢復，或到 key-dove「代理轉發」手動恢復。",
            )
            return
        if self.manager.set_active_manual(selected):
            config.set_active_account(selected)
            self._refresh_table()

    def on_open_hub(self) -> None:
        path = config.ensure_exists()
        cfg = config.load()
        if not cfg["hub_url"]:
            messagebox.showinfo(
                "codex-proxy",
                '請先用記事本開啟以下設定檔並填入 "hub_url"：\n'
                f"{path}\n\n"
                '例如："hub_url": "https://your-key-dove.pages.dev"',
            )
            return
        webbrowser.open(cfg["hub_url"])
