# codex-proxy 本機多帳號合併代理

位於 `api-test/codex-proxy/`（本儲存庫子資料夾；測試併入 `api-test/tests/`）。

`KEY DOVE`（Cloudflare Pages + D1）為唯一帳號與 Token 帳本；本工具是零依賴的 Windows 本機代理，
把多個 Codex 帳號合併成一支 **OpenAI Responses API** 供外部 AI 客戶端使用。完整設計見
`api-test/docs/codex-integration-plan.md` 第 4 節。

- 純 Python 標準庫（Tkinter / ThreadingHTTPServer / urllib / http.client），免虛擬環境、免 pip，支援高 DPI 與 Windows 原生深色標題列
- 雙擊 `codex-proxy.exe`（4.5 KB csc.exe 啟動器）約 0.12 秒無黑窗開啟，可直接右鍵釘選到開始
- 僅監聽 `127.0.0.1`，客戶端 API Key 欄位隨意填

## 首次設定

直接在視窗的「KEY DOVE 連結」「代理轉發金鑰」「本地連接埠」輸入框分別填入 KEY DOVE 網址、KEY DOVE「設定」裡的「代理轉發金鑰」（與 `/proxy/*` 同一把，不得與 `ADMIN_PASSWORD` 相同）與本機監聽連接埠：**離開輸入框、按 Enter、執行同步／登入或關窗時自動套用並寫入同資料夾的 `config.json`**（首次執行自動建立，其餘鍵原樣保留，下次開啟視窗自動帶入；**連接埠需為 `1–65535` 的數字，改動於下次啟動才生效**，無效非空值會在狀態列紅字提示且不覆蓋設定檔）。`config.json` 其餘鍵只能手改：

| 鍵                  | 說明                                       |
| ------------------- | ------------------------------------------ |
| `active_account_id` | 上次使用的帳號（由程式自動維護，無須手改） |

失敗禁用門檻**不存於本檔**：由 KEY DOVE「設定」的「失敗禁用門檻」統一管理（與 API Key 代理共用同一設定），每次同步雲端（含啟動時的自動同步）隨帳號一併帶入即時套用，不需重啓；面板與本機代理同倉同版，回應缺欄直接視為同步失敗，不回退預設。

同步雲端成功後，帳號清單、`test_model` 與 `fail_threshold` 會一併快取於同資料夾的 `cache.json`（與 `codex-proxy.exe`、`config.json` 同路徑，**不儲存 `refresh_token`**，比對內容有差異才原子覆蓋）。下次開啟時會先載入同站台（`hub_url` 相符）的本地快取讓介面與代理立即可用，背景再向雲端同步；若雲端暫時連不上，仍可沿用快取內尚未過期的 `access_token` 繼續轉發。重複執行 `install.ps1` 更新時，既有 `config.json` 與 `cache.json` 皆不會被覆蓋。

## 日常使用

1. 首次使用，二選一：
   - **一鍵安裝**（免 clone）：在任何資料夾執行 `irm https://raw.githubusercontent.com/Artin0123/key-dove/master/codex-proxy/install.ps1 | iex`，會於執行路徑產生 `codex-proxy\`（下載全部檔案、用 Windows 內建 .NET `csc.exe` 編譯 `svg2ico.cs` 從 `codex-proxy.svg` 生成 `codex-proxy.ico`、再編譯出 `codex-proxy.exe`，不開啟視窗）；重複執行即為更新，既有 `config.json` 不覆蓋（安裝需 Windows 10 1803+ 內建 `tar.exe` 與 `.NET Framework csc.exe`，執行程式需 PATH 中的 Python）。
   - 或於本資料夾執行 `.\install.ps1`（不下載，只從 `codex-proxy.svg` 產生 `codex-proxy.ico` 並編譯出 `codex-proxy.exe`；`.ico` 與 `.exe` 皆為建置產物不入庫）。
2. 雙擊 `codex-proxy.exe`（或開始畫面點選）。用完直接關視窗即可，不必常駐。
3. 視窗由上而下為：帳號表格（Email／等級／主要／次要為**剩餘額度 %**／狀態）→ KEY DOVE 連結／代理轉發金鑰／本地連接埠輸入框 → 按鈕列 → 狀態列。**所有提示與錯誤訊息都顯示在狀態列（錯誤紅字、成功綠字），不使用任何彈窗**：
   - **同步雲端**：重新拉取帳號清單後立即解鎖介面，並在背景以 2 併發直連查詢最新即時額度
   - **OAuth 登入**：先繫結 `127.0.0.1:1455` 再開啟瀏覽器一鍵登入（自動換 token、上傳 KEY DOVE 並同步清單與額度，全程免複製貼上）；等待期間按鈕變為「**取消 OAuth**」，點選即取消（逾時為 5 分鐘，取消後連接埠立即釋放可馬上重試）
   - **設為目前帳號**：把選中的列設為主力帳號（已停用帳號不可選）
   - **開啟 KEY DOVE**：開啟輸入框所填的面板網頁
   - **複製轉發地址**：複製 `http://127.0.0.1:<port>/v1/responses` 到剪貼簿
4. 外部客戶端指向 `http://127.0.0.1:18787/v1/responses`（同時支援 `Content-Length` 與 `Transfer-Encoding: chunked`；`GET /v1/models` 優先向 chatgpt.com 取得即時模型清單並快取 5 分鐘，離線時退回 `test_model`）。
   `stream: true` 逐塊透通 SSE；`stream: false` 由代理收完後回傳完整 `response` 物件。每次轉發會在背景上報 `account_id`、客戶端 `User-Agent` 與原始 payload 至 KEY DOVE（寫入「請求紀錄」，並以 60 秒節流更新「代理轉發」的「最近使用」）。

帳號固定用同一支（Sticky）：`429` 額度用盡或憑證失效時自動停用並切換到剩餘額度最高的下一支；
其他錯誤連續達面板「失敗禁用門檻」（與 API Key 代理共用，同步雲端時自動帶入即時生效）才停用。停用狀態由每日 GHA 巡檢成功後自動恢復，
或到 KEY DOVE「代理轉發 → codex」手動恢復。刪除／啟停／匯入匯出帳號一律在 KEY DOVE 網頁操作。

## 維護

```bat
:: 跑測試（於 api-test 根目錄；本機 mock KEY DOVE 與 mock 上游，永不碰真實帳號）
python -m unittest tests/test_proxy.py tests/test_gui.py

:: 重新編譯啟動器與圖示（改了 launcher.cs 或 codex-proxy.svg 後，於本資料夾執行；不下載）
.\install.ps1

:: 人工端對端驗證 exe（於 api-test 根目錄；起 mock KEY DOVE 並把 URL 寫進 codex-proxy/e2e-ports.json，Ctrl+C 結束）
python tests/e2e_codex_hub.py
```

模組分工：`constants.py`（上游常數）→ `config.py`（config.json）→ `cache.py`（cache.json 本機冷啟動快取）→ `hub.py`（面板 API 客戶端＋背景上報）
→ `accounts.py`（執行緒安全 Sticky 帳號狀態機）→ `upstream.py`（chatgpt.com 直連／SSE 解析）
→ `proxy.py`（/v1/responses 透通＋故障轉移）→ `oauth.py`（PKCE 一鍵登入）→ `gui.py`＋`main.py`（Tkinter 視窗）。
改完存檔立即生效，無須打包。
