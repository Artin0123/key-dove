# codex-proxy 本機多帳號合併代理

位於 `api-test/codex-proxy/`（本儲存庫子資料夾；測試併入 `api-test/tests/`）。

`key-dove`（Cloudflare Pages + D1）為唯一帳號與 Token 帳本；本工具是零依賴的 Windows 本機代理，
把多個 Codex 帳號合併成一支 **OpenAI Responses API** 供外部 AI 客戶端使用。完整設計見
`api-test/docs/codex-integration-plan.md` 第 4 節。

- 純 Python 標準庫（Tkinter / ThreadingHTTPServer / urllib / http.client），免虛擬環境、免 pip，支援高 DPI 與 Windows 原生深色標題列
- 雙擊 `codex-proxy.exe`（4.5 KB csc.exe 啟動器）約 0.12 秒無黑窗開啟，可直接右鍵釘選到開始
- 僅監聽 `127.0.0.1`，客戶端 API Key 欄位隨意填

## 首次設定

用記事本開啟同資料夾的 `config.json`（首次執行會自動建立），填入前兩項：

```json
{
  "hub_url": "https://your-key-dove.pages.dev",
  "password": "你的 ADMIN_PASSWORD",
  "port": 8787,
  "fail_threshold": 3,
  "active_account_id": ""
}
```

| 鍵                  | 說明                                                       |
| ------------------- | ---------------------------------------------------------- |
| `hub_url`           | key-dove 網址（`https://` 開頭）                           |
| `password`          | key-dove 的 `ADMIN_PASSWORD`                               |
| `port`              | 本機監聽連接埠（預設 `8787`，須與面板「代理轉發 → codex」顯示的本機連接埠一致） |
| `fail_threshold`    | 非 429 錯誤連續失敗幾次後停用該帳號（429 一律單次即停用） |
| `active_account_id` | 上次使用的帳號（由程式自動維護，無須手改）               |

## 日常使用

1. 首次使用先在本資料夾執行 `build_launcher.cmd`（會自動從 `codex-proxy.svg` 產生 `codex-proxy.ico`，並用 Windows 內建 .NET `csc.exe` 編譯出 `codex-proxy.exe`；`.ico` 與 `.exe` 皆為建置產物不入庫）。
2. 雙擊 `codex-proxy.exe`（或開始畫面點選）。用完直接關視窗即可，不必常駐。
3. 視窗包含帳號表格（Email／等級／主要／次要為**剩餘額度 %**／狀態）與底部按鈕列（右下角顯示監聽位址 `127.0.0.1:<port>`）：
   - **同步雲端**：重新拉取帳號清單後立即解鎖介面，並在背景以 2 併發直連查詢最新即時額度
   - **OAuth 登入**：先繫結 `127.0.0.1:1455` 再開啟瀏覽器一鍵登入（自動換 token、上傳 key-dove 並同步清單與額度，全程免複製貼上）
   - **設為目前帳號**：把選中的列設為主力帳號（已停用帳號不可選）
   - **開啟 key-dove**：開啟面板網頁
4. 外部客戶端指向 `http://127.0.0.1:8787/v1/responses`（同時支援 `Content-Length` 與 `Transfer-Encoding: chunked`；`GET /v1/models` 優先向 chatgpt.com 取得即時模型清單並快取 5 分鐘，離線時退回 `test_model`）。
   `stream: true` 逐塊透通 SSE；`stream: false` 由代理收完後回傳完整 `response` 物件。每次轉發會在背景上報 `account_id`、客戶端 `User-Agent` 與原始 payload 至 key-dove（寫入「請求紀錄」，並以 60 秒節流更新「代理轉發」的「最近使用」）。

帳號固定用同一支（Sticky）：`429` 額度用盡或憑證失效時自動停用並切換到剩餘額度最高的下一支；
其他錯誤連續達 `fail_threshold` 才停用。停用狀態由每日 GHA 巡檢成功後自動恢復，
或到 key-dove「代理轉發 → codex」手動恢復。刪除／啟停／匯入匯出帳號一律在 key-dove 網頁操作。

## 維護

```bat
:: 跑測試（於 api-test 根目錄；本機 mock key-dove 與 mock 上游，永不碰真實帳號）
python -m unittest tests/test_proxy.py tests/test_gui.py

:: 重新編譯 4.5 KB 啟動器（改了 launcher.cs 後，於本資料夾執行）
build_launcher.cmd

:: 人工端對端驗證 exe（於 api-test 根目錄；起 mock key-dove 並把 URL 寫進 codex-proxy/e2e-ports.json，Ctrl+C 結束）
python tests/e2e_codex_hub.py
```

模組分工：`constants.py`（上游常數）→ `config.py`（config.json）→ `hub.py`（面板 API 客戶端＋背景上報）
→ `accounts.py`（執行緒安全 Sticky 帳號狀態機）→ `upstream.py`（chatgpt.com 直連／SSE 解析）
→ `proxy.py`（/v1/responses 透通＋故障轉移）→ `oauth.py`（PKCE 一鍵登入）→ `gui.py`＋`main.py`（Tkinter 視窗）。
改完存檔立即生效，無須打包。
