"""Tkinter 深色平面視窗（660x380 起跳，依 DPI 縮放）：帳號表格＋連結／代理轉發金鑰／連接埠輸入框＋按鈕列（右下角顯示監聽位址）＋底部狀態列。

嚴格禁止加戲（規劃書第 6.3 節）：沒有 Log 檢視區、系統托盤、暗亮切換或額外分頁；所有提示與錯誤一律顯示於狀態列，不使用任何彈窗。
跨執行緒一律透過 queue + root.after() 更新 UI。
"""

from concurrent.futures import ThreadPoolExecutor
import ctypes
import ctypes.wintypes
import os
import queue
import threading
import tkinter as tk
from tkinter import font as tkfont, ttk
import webbrowser

import cache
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
OK = "#4ade80"
ERROR = "#f87171"
FONT_FAMILY = "Microsoft YaHei"
FONT_SIZE = 11
PAD_X = 14  # 區塊左右留白（px，依 DPI 縮放）
BLOCK_GAP = 14  # 統一垂直間距：區塊之間、視窗上下緣、輸入框列之間（px，依 DPI 縮放）
GAP_H = 8  # 橫向間距：按鈕之間、標籤→輸入框、按鈕→監聽位址（px，依 DPI 縮放）

COLUMNS = ("email", "plan", "primary", "secondary", "status")
HEADINGS = ("Email", "等級", "主要", "次要", "狀態")
BASE_COL_WIDTHS = {
    "email": 270,
    "plan": 70,
    "primary": 105,
    "secondary": 105,
    "status": 95,
}

MESSAGE_COLORS = {"info": FG, "ok": OK, "error": ERROR}


def apply_windows_dpi() -> None:
    """高 DPI：優先 Per-Monitor V2，退化到系統 DPI Aware。"""
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def apply_app_id() -> None:
    """設定獨立的 AppUserModelID，避免與其他透過 python.exe 啟動的視窗合併工作列圖示。"""
    try:
        fn = ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID
        fn.argtypes = [ctypes.c_wchar_p]
        fn.restype = ctypes.c_long
        fn("Artin0123.key-dove.codex-proxy")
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
    """設定視窗與工作列圖示（優先同資料夾 .ico，部署版無 .ico 時直接讀取 .exe 內嵌圖示）。"""
    here = os.path.dirname(os.path.abspath(__file__))
    app_dir = os.path.dirname(here) if os.path.isfile(here) else here
    for name in ("codex-proxy.ico", "codex-proxy.exe"):
        path = os.path.join(app_dir, name)
        if os.path.isfile(path):
            try:
                root.iconbitmap(default=path)
            except Exception:
                pass
            return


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
    """捲軸顯示決策（水平／垂直共用，純邏輯供測試直接驗證）：
    內容超出可視範圍（已捲動或另一側還有未顯示部分）才顯示；壞輸入視為不需要。"""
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
        self._oauth_cancel: threading.Event | None = (
            None  # OAuth 等待中非 None；再按一次＝取消
        )
        self.proxy_ok: bool | None = None
        self._usage_gen = 0
        self.ui_queue: queue.Queue = queue.Queue()

        root.title("codex-proxy")
        root.configure(bg=BG)
        apply_window_icon(root)
        apply_dark_titlebar(root)
        scale = _scale_tk(root)
        self._scale = scale
        pad_x = round(PAD_X * scale)
        gap = round(BLOCK_GAP * scale)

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
        style.configure(
            "Dark.Vertical.TScrollbar",
            background=CARD,
            troughcolor="#0b1220",
            bordercolor=BORDER,
            arrowcolor=MUTED,
            relief="flat",
            borderwidth=0,
        )
        style.map(
            "Dark.Vertical.TScrollbar",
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
            pady=(gap, gap),
        )
        mid.grid_rowconfigure(0, weight=1)
        mid.grid_columnconfigure(0, weight=1)
        self.hscroll = ttk.Scrollbar(
            mid, orient="horizontal", style="Dark.Horizontal.TScrollbar"
        )
        self._hscroll_visible = False
        self.vscroll = ttk.Scrollbar(
            mid, orient="vertical", style="Dark.Vertical.TScrollbar"
        )
        self._vscroll_visible = False
        self.tree = ttk.Treeview(
            mid,
            columns=COLUMNS,
            show="headings",
            selectmode="browse",
            height=5,  # 固定可視 5 列；更多帳號靠垂直捲軸，視窗高度不隨帳號數膨脹
            xscrollcommand=self._on_xscroll,
            yscrollcommand=self._on_yscroll,
        )
        self.hscroll.configure(command=self.tree.xview)
        self.vscroll.configure(command=self.tree.yview)
        self.tree.tag_configure("odd", background=CARD_ALT)
        self.tree.tag_configure("even", background=CARD)
        self.tree.bind("<Button-1>", self._block_separator)
        self.tree.bind("<Motion>", self._block_separator)
        self.tree.bind("<Double-1>", self._on_double_click)
        for col, heading in zip(COLUMNS, HEADINGS):
            anchor = "w" if col == "email" else "center"
            self.tree.heading(col, text=heading, anchor=anchor)
            w = round(BASE_COL_WIDTHS[col] * scale)
            self.tree.column(
                col, width=w, minwidth=w, anchor=anchor, stretch=(col == "email")
            )
        self.tree.grid(row=0, column=0, sticky="nsew")

        # ── 第 2 塊：連結／密碼／連接埠輸入框（高度與表格每列一致）────
        cfg = config.load()
        self.url_var = tk.StringVar(value=cfg["hub_url"])
        self.pw_var = tk.StringVar(value=cfg["proxy_password"])
        self.port_var = tk.StringVar(value=str(cfg["port"]))
        form = tk.Frame(root, bg=BG)
        form.pack(fill="x", padx=pad_x, pady=(0, gap))
        form.grid_columnconfigure(1, weight=1)
        entry_opts = dict(
            bg=CARD,
            fg=FG,
            insertbackground=FG,
            selectbackground=SELECTED,
            selectforeground=FG,
            relief="flat",
            bd=0,
            highlightthickness=1,
            highlightbackground=BORDER,
            highlightcolor=ACCENT,
            font=(FONT_FAMILY, FONT_SIZE),
        )
        row_px = round(30 * scale)  # 與 Treeview 每列同高
        # 列間距只存在於列與列之間（首列不補上、末列不補下），
        # 區塊邊界才不會多出半個 row_pad 變成 gap + row_pad
        row_pad = round(BLOCK_GAP * scale / 2)
        fields = (
            ("KEY DOVE 連結", self.url_var, "url"),
            ("代理轉發金鑰", self.pw_var, "pw"),
            ("本地連接埠", self.port_var, "port"),
        )
        self.entries = []
        for row, (label, var, src) in enumerate(fields):
            pady = (
                0 if row == 0 else row_pad,
                0 if row == len(fields) - 1 else row_pad,
            )
            tk.Label(
                form, text=label, bg=BG, fg=MUTED, font=(FONT_FAMILY, FONT_SIZE)
            ).grid(row=row, column=0, sticky="w", pady=pady)
            entry = tk.Entry(form, textvariable=var, **entry_opts)
            entry.bind("<FocusOut>", lambda _e, s=src: self.save_entries(s))
            entry.bind("<Return>", lambda _e, s=src: self.save_entries(s))
            # ipady 補足到列高：需求高 + 2×ipady ≈ 表格列高（誤差 ≤ 1px）；
            # pady 也在輸入框身上，列高由輸入框撐住，間隙不被垂直置中吃掉
            entry.grid(
                row=row,
                column=1,
                sticky="ew",
                padx=(round(GAP_H * scale), 0),
                pady=pady,
                ipady=max(0, (row_px - entry.winfo_reqheight()) // 2),
            )
            self.entries.append(entry)

        # ── 第 3 塊：按鈕列 ────────────────────────────────────────────
        btns = tk.Frame(root, bg=BG)
        btns.pack(fill="x", padx=pad_x, pady=(0, gap))
        self.btn_sync = self._button(btns, "同步雲端", self.on_sync)
        self.btn_oauth = self._button(btns, "OAuth 登入", self.on_oauth)
        self.btn_set = self._button(btns, "設為目前帳號", self.on_set_active)
        self.btn_open = self._button(btns, "開啟 KEY DOVE", self.on_open_hub)
        self.btn_copy = self._button(btns, "複製轉發地址", self.on_copy_endpoint)

        # ── 第 4 塊：狀態列（所有提示與錯誤都在這裡，不用彈窗）─────────
        self.msg_var = tk.StringVar(value="")
        self.msg_label = tk.Label(
            root,
            textvariable=self.msg_var,
            bg=BG,
            fg=FG,
            font=(FONT_FAMILY, FONT_SIZE),
            anchor="w",
        )
        self.msg_label.pack(fill="x", padx=pad_x, pady=(0, gap))

        root.update_idletasks()
        win_w = max(round(660 * scale), root.winfo_reqwidth())
        win_h = max(round(380 * scale), root.winfo_reqheight())
        pos_x = max(0, (root.winfo_screenwidth() - win_w) // 2)
        pos_y = max(0, (root.winfo_screenheight() - win_h) // 2)
        self.default_size = (win_w, win_h)
        root.geometry(f"{win_w}x{win_h}+{pos_x}+{pos_y}")
        root.minsize(win_w, win_h)

        self._refresh_table()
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
        btn.pack(side="left", padx=(0, round(GAP_H * s)))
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
                    if not self.proxy_ok:
                        self._set_message(
                            message or f"127.0.0.1:{self.port}（連接埠被佔用）",
                            "error",
                        )
                elif kind == "models" and self.proxy_ctx is not None:
                    self.proxy_ctx.models = [payload]
                elif kind == "error":
                    self._set_busy(False)
                    self._set_message(payload, "error")
                elif kind == "info":
                    self._set_busy(False)
                    self._set_message(payload)
        except queue.Empty:
            pass
        self.root.after(100, self._poll_queue)

    def _set_busy(self, busy: bool) -> None:
        self.busy = busy
        state = "disabled" if busy else "normal"
        self.btn_sync.configure(state=state)
        # OAuth 等待期間按鈕變為「取消 OAuth」且保持可按；流程結束（info/error 處理時）回復原文字
        self.btn_oauth.configure(
            text=(
                "取消 OAuth"
                if busy and self._oauth_cancel is not None
                else "OAuth 登入"
            ),
            state="disabled" if busy and self._oauth_cancel is None else "normal",
        )

    def _set_message(self, text: str, kind: str = "info") -> None:
        """狀態列訊息：info 淺色／ok 綠色／error 紅色。"""
        self.msg_label.configure(fg=MESSAGE_COLORS.get(kind, FG))
        self.msg_var.set(text)

    # ── 畫面更新 ────────────────────────────────────────────────────────

    def _block_separator(self, event) -> str | None:
        """禁止拖動調整欄位寬度，且游標移到分隔線時不出現雙向箭頭。"""
        if self.tree.identify_region(event.x, event.y) == "separator":
            return "break"
        return None

    def _on_double_click(self, event) -> None:
        if self.tree.identify_region(event.x, event.y) == "cell":
            self.on_set_active()

    def _on_xscroll(self, first: str, last: str) -> None:
        self.hscroll.set(first, last)
        if hscroll_visible(first, last):
            if not self._hscroll_visible:
                self.hscroll.grid(row=1, column=0, columnspan=2, sticky="ew")
                self._hscroll_visible = True
        elif self._hscroll_visible:
            self.hscroll.grid_remove()
            self._hscroll_visible = False

    def _on_yscroll(self, first: str, last: str) -> None:
        self.vscroll.set(first, last)
        if hscroll_visible(first, last):  # 與水平捲軸同一決策
            if not self._vscroll_visible:
                self.vscroll.grid(row=0, column=1, sticky="ns")
                self._vscroll_visible = True
        elif self._vscroll_visible:
            self.vscroll.grid_remove()
            self._vscroll_visible = False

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

    # ── 按鈕行為（背景執行緒做網路，UI 只收結果）────────────────────────

    def _entry_values(self) -> tuple[str, str, int]:
        """輸入框現值：連結去空白與尾斜線、連接埠轉整數（無效回傳 0）。"""
        try:
            port = int(self.port_var.get().strip())
        except ValueError:
            port = 0
        url = self.url_var.get().strip().rstrip("/")
        return url, self.pw_var.get(), port

    def _apply_entries(self) -> bool:
        """以輸入框目前內容套用 hub client；未填齊時在狀態列提示。"""
        url, proxy_password, _ = self._entry_values()
        self.hub.base = url
        self.hub.proxy_password = proxy_password
        if not self.hub.ready:
            self._set_message("請先填入連結與代理轉發金鑰")
            return False
        self.save_entries()
        return True

    def _start_worker(self, message: str, worker) -> None:
        """同步／OAuth 共用啟動流程：鎖按鈕 → 狀態列提示 → 背景執行緒做網路。"""
        self._set_busy(True)
        self._set_message(message)
        threading.Thread(target=worker, daemon=True).start()

    def save_entries(self, source: str = "") -> None:
        """失焦／按 Enter／動作前／關窗時套用到 hub client，有變更才寫入 config.json；
        連接埠僅在 1–65535 時儲存，無效非空值於狀態列提示。"""
        url, proxy_password, port = self._entry_values()
        self.hub.base, self.hub.proxy_password = url, proxy_password
        port_raw = self.port_var.get().strip()
        port_valid = 1 <= port <= 65535
        changed = config.save_entries(url, proxy_password, port if port_valid else None)
        if source != "port" or self.busy:
            return
        if port_raw and not port_valid:
            self._set_message("連接埠需為 1–65535 的數字", "error")
        elif port_valid and port != self.port:
            if changed:
                self._set_message("已儲存設定，連接埠於下次啟動生效", "ok")
        elif self.msg_var.get() in (
            "連接埠需為 1–65535 的數字",
            "已儲存設定，連接埠於下次啟動生效",
        ):
            self._set_message("")

    def on_sync(self) -> None:
        if self.busy or not self._apply_entries():
            return
        self._start_worker("同步中…", self._sync_worker)

    def _sync_worker(self) -> None:
        sync_hub = self.hub.base
        try:
            accounts, model, threshold = self.hub.sync()
        except Exception as err:
            if self.manager.snapshot():
                self.put("error", f"同步雲端失敗（使用本地快取）：{err}")
            else:
                self.put("error", f"同步雲端失敗：{err}")
            return
        if self.hub.base == sync_hub:
            try:
                cache.save_if_changed(sync_hub, accounts, model, threshold)
            except OSError:
                pass
        saved_active = config.load()["active_account_id"]
        with self.manager.lock:
            previous = self.manager.active_id
        self.manager.reset_from_sync(
            accounts,
            active_hint=previous or saved_active,
            fail_threshold=threshold,  # 面板「失敗禁用門檻」隨帳號一併落地（含啟動時自動同步）
        )
        with self.manager.lock:
            if self.manager.active_id and self.manager.active_id != saved_active:
                config.set_active_account(self.manager.active_id)
        if model:
            self.put("models", model)
        self.put("refresh")
        self.put("info", "同步完成")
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
        targets = self.manager.usage_targets()
        if not targets:
            return
        with ThreadPoolExecutor(max_workers=min(2, len(targets))) as pool:
            for acct in targets:
                pool.submit(self._fetch_one_usage, acct, gen)

    def on_oauth(self) -> None:
        if self.busy:
            if (
                self._oauth_cancel is not None
            ):  # 等待回呼中 → 再按一次＝取消（≤1 秒生效）
                self._oauth_cancel.set()
            return
        if not self._apply_entries():
            return
        self._oauth_cancel = threading.Event()
        self._start_worker("OAuth 登入中…", self._oauth_worker)

    def _oauth_worker(self) -> None:
        try:
            fields = oauth.run_flow(self.hub, cancel=self._oauth_cancel)
        except oauth.OAuthCancelled:
            self.put("info", "已取消 OAuth 登入")
            return
        except Exception as err:
            self.put("error", f"OAuth 登入失敗：{err}")
            return
        finally:
            self._oauth_cancel = None
        self.put(
            "info",
            f"已上傳帳號 {fields.get('email') or fields.get('account_id')}，正在同步雲端",
        )
        self._sync_worker()

    def on_set_active(self) -> None:
        selected = self.tree.focus()
        if not selected:
            self._set_message("請先在清單中點選一個帳號")
            return
        with self.manager.lock:
            acct = self.manager.accounts.get(selected)
            if acct is None:
                return
            disabled = bool(acct.proxy_disabled)
        if disabled:
            self._set_message(
                "該帳號已停用，請等待每日巡檢自動恢復，或到 KEY DOVE 手動恢復",
                "error",
            )
            return
        if self.manager.set_active_manual(selected):
            config.set_active_account(selected)
            self._refresh_table()
            self._set_message("已設為目前帳號", "ok")

    def on_copy_endpoint(self) -> str:
        """複製完整 Responses API 端點網址到剪貼簿。"""
        url = f"http://127.0.0.1:{self.port}/v1/responses"
        self.root.clipboard_clear()
        self.root.clipboard_append(url)
        self.root.update_idletasks()
        self._set_message(f"已複製 {url}", "ok")
        return url

    def on_open_hub(self) -> None:
        url, _, _ = self._entry_values()
        if not url:
            self._set_message("請先填入 KEY DOVE 連結")
            return
        webbrowser.open(url)
