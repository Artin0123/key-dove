# Codex 帳號整合與本地多帳號代理規劃書

> 日期：2026-12-06  
> 狀態：階段一（雲端 `key-hub`＋GHA 巡檢）已完成；階段二（本地代理）待實作  
> 參考來源：[`Artin0123/gpt-checker`](https://github.com/Artin0123/gpt-checker) 既有實作與 `docs/pitfalls.md` 實測紀錄

---

## 1. 背景與核心目標

目前 `gpt-checker` 獨立負責 ChatGPT / Codex 帳號管理、每日 GitHub Actions 巡檢額度與送 `hi` 保活，而 `key-hub` 負責通用 API Key 測試、輪詢代理與請求日誌。本次規劃希望達成兩件事：

1. **雲端整併進 `key-hub`**：將 `gpt-checker` 的帳號管理與每日巡檢整合進 `key-hub`（透過標題列切換 `API Key` / `Codex 账号` 共用「来源管理」「测试结果」與「应用设定」），改存進現有的 **Cloudflare D1**（取代 KV），統一入口、密碼與日誌檢視介面。
2. **本地多帳號合併代理**：新增一支輕量本地 `.exe` 工具，以雲端 `key-hub` 為唯一帳號與 Token 帳本，對外提供單一 OpenAI **Responses API** 端點（`http://127.0.0.1:<port>/v1/responses`），將多個 Codex 帳號合併成一支 API 使用。

---

## 2. 為什麼採「雲端帳本 ＋ 本地直連代理」雙層架構？

根據 `gpt-checker/docs/pitfalls.md` 實測結果：

- **硬性網路限制**：Cloudflare Workers / Pages（包含本機 `workerd` 與 Browser Rendering）連線 `https://chatgpt.com/backend-api/codex/responses` 與 `/backend-api/wham/usage` 一律回傳 **403「Unable to load site」**，僅 `auth.openai.com` 可由 Edge 直連。
- **延遲與常駐取捨**：若架在海外 PaaS（如 Railway）會額外增加轉發延遲；若純放本地又不想 24 小時常駐背景程式，久沒開還會導致帳號過期。

因此最優分工為：

```mermaid
flowchart LR
    GHA["GitHub Actions<br/>每天定時保活＋查額度＋送 hi"] <--> Cloud["key-hub（Cloudflare Pages + D1）<br/>唯一 Token 帳本＋額度面板＋請求日誌"]
    Cloud <-->|"啟動拉取最新 token/額度<br/>過期統一請雲端 refresh<br/>停用狀態低頻寫回＋背景上報日誌"| Local["本地輕量代理（零依賴 Python Tkinter + 4.5 KB csc.exe 啟動器）<br/>http://127.0.0.1:8787/v1/responses"]
    Client["外部 AI 客戶端 / 腳本"] --> Local
    Local -->|"固定用同一帳號<br/>沒額度或達失敗門檻才換下一個"| OAI["chatgpt.com<br/>/backend-api/codex/responses"]
```

- **雲端負責 24 小時保活與資料真相**：GHA 每天刷新額度與保活，本地就算一個月沒開，一啟動就能拿到最新有效 Token，無須手動下載匯入或重登。
- **本地負責零延遲直連轉發與 OAuth**：要使用 Codex API 時才啟動，用完隨時關閉；並利用本機監聽 `http://localhost:1455/auth/callback` 實現一鍵 OAuth 登入免貼網址。

---

## 3. 雲端 `key-hub` 整合設計

### 3.1 儲存後端限定：僅 D1 模式顯示與啟用

與現有 `key-hub` 的 Proxy 代理與請求日誌一致，**Codex 帳號功能嚴格限定在 `STORAGE_BACKEND=d1` 時才顯示分頁與開放 API**，不為 KV 維護降級相容層。

從 KV 改用 D1 的實質收益：
1. **雲端集中 Refresh ＋ D1 短暫互斥鎖**：OpenAI 的 `refresh_token` 每次輪替舊值即作廢（重用會觸發 `refresh_token_reused`）。由於 `auth.openai.com` 可由 Cloudflare Edge 直連，將 refresh 統一收斂在 `key-hub` 執行，並搭配 D1 的 `refreshing_until` 原子租約互斥，徹底避免 GHA 與本地同時打 OpenAI 換 token，也消除「本地換完 token 卻在寫回前斷網遺失」的空窗。
2. **解除寫入額度瓶頸**：從 KV 免費版每日 1,000 次寫入，提升至 D1 免費版每日 100,000 列寫入，不再需要為省寫入次數維護複雜防抖與手動索引。
3. **資料結構更乾淨**：免維護 `index:accounts`、`enabled` 等假索引，也無 `KV list()` 延遲問題。

### 3.2 D1 資料表草案

獨立新增資料表，不更動既有的 `key_state` 與 `proxy_logs` 結構（對齊現有 `src/storage.ts` 實作）：

```sql
CREATE TABLE IF NOT EXISTS codex_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL DEFAULT '',
  plan_type TEXT NOT NULL DEFAULT '',
  id_token TEXT NOT NULL DEFAULT '',
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  refreshing_until INTEGER NOT NULL DEFAULT 0,
  usage_json TEXT,
  usage_error TEXT,
  last_run_json TEXT,
  updated_at INTEGER NOT NULL
);
```

- **時間戳單位統一為毫秒（ms，`Date.now()`）**：`expires_at`、`refreshing_until`、`updated_at` 與 `proxy_logs.ts` 一律使用 Unix 毫秒時間戳（對齊現有 `key_state` 與 `proxy_logs`）。
- `id_token` 與 `plan_type` 一併保存，確保匯出 CPA JSON 時欄位完整無缺。
- 統一採單一 `enabled` 狀態（不拆分成啟用／代理兩種狀態）：啟用即同時參與每日 GHA 巡檢與本地代理；若本地代理遇 `429` 或連續失敗達門檻，則直接寫回 `enabled = 0` 自動停用並切換下一支帳號，需回到面板手動重新啟用。
- `codex_config`（僅存 `{ manual_mode }`）存於現有 `store` 表的單一 key（`codex_config`）；`Discord Webhook` 與 `GitHub Actions URL` 直接由主設定 `settings` 管理，`GET /api/codex/sync` 時一併帶上 `discord_webhook_url`。
- 本地代理上報的轉發紀錄直接複用現有的 `proxy_logs` 表：
  - `alias = "codex"`
  - `provider_type = "codex"`
  - `api_key` 存放帳號 Email / 標籤（直接沿用 `src/proxy-logs.ts` 的 `serializeProxyLogSummary()` 與 `maskKey()`，列表頁自動脫敏、詳情頁顯示完整帳號，不改動現有表結構）
  - 如此可直接沿用 `key-hub` 現有的「請求日誌」分頁檢視、篩選與展開詳情。

### 3.3 後端模組隔離與 API 規劃

所有 Codex 邏輯獨立放置於 `src/codex.ts`、`src/codex-handlers.ts`，不與現有 `src/proxy.ts`、`src/settings.ts` 混寫。  
驗證層直接沿用既有 `src/auth.ts` 的 `requireAuth()`（已統一支援面板 `Cookie` 與 `Authorization: Bearer <ADMIN_PASSWORD>`），不另建雙套驗證邏輯；所有端點皆為 D1 限定。

#### 面板管理端點
- `GET /api/codex/accounts`：列出帳號（不含明文 token）與最新額度／啟用／巡檢狀態。
- `POST /api/codex/accounts/enabled`：批次啟用 / 停用。
- `POST /api/codex/accounts/delete`：批次刪除。
- `POST /api/codex/import`：匯入 CPA JSON 格式（與匯出格式對稱）。
- `GET /api/codex/export`：全部匯出為 CPA 格式 JSON。
- `GET / PUT /api/codex/config`：讀取與更新 Codex 手動巡檢模式等設定（Discord Webhook 與 GitHub Actions URL 直接共用 `key-hub` 主設定）。
- *註：雲端不另做貼 callback 網址的備援 OAuth 流程；新帳號統一由本地一鍵 OAuth 上傳或雲端 CPA JSON 匯入寫入 D1，面板照常完整顯示與管理所有帳號。*

#### GHA 與本地代理共用端點
- `GET /api/codex/sync`：回傳所有啟用帳號（含 token 與最新 `usage` 額度）＋必要設定（供 GHA 與本地啟動同步共用）。
- `POST /api/codex/accounts/:id/refresh`：雲端集中刷新端點。先檢查 D1 中該帳號是否已被其他端換新（若仍有效直接回傳最新憑證）；若確實過期則以 `refreshing_until` 原子租約互斥，由 Worker 直連 `auth.openai.com/oauth/token` 換新並寫回 D1 後回傳。
- `POST /api/codex/accounts/oauth`：供本地代理完成 `localhost:1455` OAuth 後，直接上傳新增或更新該帳號憑證。
- `POST /api/codex/status`：支援整批或單筆／部分欄位更新，供 GHA 巡檢完寫回 `usage_json`、`usage_error`、`last_run_json`，以及供本地代理於低頻事件（遇 429 或連續失敗達門檻）背景寫回 `enabled = false` 與錯誤摘要。
- `POST /api/codex/logs`：供本地代理背景上報原始請求與回應 payload，直接寫入 `proxy_logs` 表。

### 3.4 前端與 GitHub Actions

- **前端整合**：不另開第 6 個導覽分頁，而是在標題列「设定」左側放置 `API Key` / `Codex 账号` 全局切換器（僅 `storageBackend === "d1"` 時顯示）；切到 Codex 模式時「失效密钥」與「轮询转发」不可點擊，並由「来源管理」顯示帳號卡片、`Codex` 手動模式整合進既有「应用设定」、「测试结果」顯示帳號巡檢表格，全部沿用 `key-hub` 既有設計風格與 CSP 規範。
- **GitHub Actions**：新增獨立 workflow `.github/workflows/codex-check.yml`（每日定時 `0 0 * * *` UTC ＋手動 `workflow_dispatch`，設定 `concurrency` 避免並行 refresh），與現有測試 API Key 的 `main.yml` 各自獨立。

---

## 4. 本地多帳號合併代理設計

### 4.1 技術選型與實測依據

為兼顧「單一獨立視窗直接操作（不用每次多開瀏覽器分頁）」、「可直接右鍵釘選到開始」、「極速開啟」與「好維護不重複造輪子」，已於本機實測各方案的**已提交記憶體（Commit）**與**熱啟動時間**：

| 方案                                                   | 進程總數 | 總「已提交（Commit）」 | 熱啟動速度  | 備註                                                             |
| ------------------------------------------------------ | -------- | ---------------------- | ----------- | ---------------------------------------------------------------- |
| C# `csc.exe` WinForms                                  | 1        | ~24.5 MB               | ~37 ms      | 最快最輕，但 `.NET 4.x` 寫 JSON / SSE 串流樣板碼較多             |
| **Python `Tkinter` + 4.5 KB `csc.exe` 啟動器（採用）** | **1**    | **~25～40 MB**         | **~117 ms** | **免 PyInstaller、免開瀏覽器分頁、可直接右鍵釘選到開始、零黑窗** |

**決議採用：零依賴 Python 標準庫＋`GUI (Tkinter / ttk)`（深色平面風＋高 DPI＋原生深色標題列）＋ 4.5 KB `csc.exe` 隱形啟動器。**
- **零虛擬環境／零第三方套件實測確認**：已於本機系統 Python 3.15 直接以標準庫 `urllib.request` 實測呼叫 `https://chatgpt.com/backend-api/wham/usage` 與 `/backend-api/codex/responses`，均正常穿透 Cloudflare 並直達 ChatGPT 後端 API（回傳標準 JSON `401 Unauthorized`，無 `cf-mitigated` 挑戰），搭配 `http.client.HTTPResponse` 即可逐行／逐塊透傳 SSE，完全免建 venv、免 `pip install`。
- 雙擊／開始畫面點選 `codex-proxy.exe`（15 行 C# 啟動器）即在 **~0.12 秒**內無黑窗啟動 Python 入口檔，啟動器隨即退出（0 MB 額外常駐）；
- 本機代理以標準庫 `ThreadingHTTPServer` 跑在背景執行緒，並直接在同一個 Tkinter 視窗裡以深色 `ttk.Treeview` 顯示帳號額度與切換主力（跨執行緒透過 `queue.Queue` ＋ `root.after(...)` 安全更新 UI）；
- 程式結構拆分為數個乾淨的小型 `.py` 模組（如 `proxy.py`、`oauth.py`、`gui.py`、`main.pyw`），省去 PyInstaller 打包流程，改完存檔立刻生效。

### 4.2 功能邊界（嚴格防膨脹）

#### 本地端只做 5 件事
1. **極簡設定（`config.json`）**：記錄 `key-hub` 網址、密碼、本機監聽 port（預設 `8787`）、失敗禁用門檻，以及上次使用的帳號 ID（`active_account_id`）。
2. **本地 Responses API 轉發（`/v1/responses` ＋ 靜態 `/v1/models`）**：
   - 轉發至 `https://chatgpt.com/backend-api/codex/responses`，自動補齊 `Authorization`、`ChatGPT-Account-Id`、`Originator`、`User-Agent`、`Version`、`session-id` 與 `store: false`、`instructions` 預設值。
   - 額外提供輕量靜態 `GET /v1/models` 回應，確保各類 AI 客戶端連線驗證不會報錯；僅監聽 `127.0.0.1:<port>` 並檢查 `Host` 標頭（免設本機驗證金鑰，客戶端金鑰隨意填即可）。
   - `stream: true`：直接逐塊透傳 SSE 事件。
   - `stream: false`：向上游強制帶 `stream: true`，收完 SSE 後抽出 `response.completed` 裡的完整 `response` 物件以 JSON 回傳。
3. **帳號選擇、故障轉移與低頻狀態回寫（單一 Sticky 模式）**：
   - 與通用 API Key 的輪詢不同，Codex 採**固定鎖定單一帳號用到沒額度才換下一個**（不分自動／手動兩種模式）；帳號切換與刷新流程皆以 `threading.Lock` 保護，避免多條併發請求同時觸發重複切換或誤計失敗次數。
   - 啟動時優先沿用 `config.json` 記錄的 `active_account_id`（若仍在雲端清單中且未停用）；若無設定檔、未記錄或該帳號已不可用，則自動挑選剩餘額度最高的可用帳號。於視窗清單點選其他帳號即可即時切換並寫回 `active_account_id`。
   - 平常正常轉發不寫 D1；僅在**低頻異常事件**（遇 `429`／額度用盡，或連續失敗達門檻）時，先立刻更新本機狀態並切換下一支剩餘額度最高的可用帳號，同時背景異步呼叫 `POST /api/codex/status` 將 `enabled: false` 同步回 D1，之後於 `key-hub` 面板手動重新啟用即可。
4. **Token 啟動同步與集中式刷新**：
   - 啟動時呼叫 `GET /api/codex/sync` 取得最新帳號、token 與額度。
   - 若 token 即將過期或上游回 `401`：於本機帳號鎖內直接呼叫 `key-hub` 的 `POST /api/codex/accounts/:id/refresh` 取得新憑證（不於本地直接向 OpenAI 換 token），徹底避免與 GHA 併發衝突或寫回遺失。
5. **本機 OAuth 一鍵登入 ＋ 原始 Payload 背景日誌上報**：
   - 點擊「OAuth 登入」時，臨時監聽 `http://127.0.0.1:1455/auth/callback` 並開啟瀏覽器登入頁；自動接收 `code`、完成 PKCE 換 token 後直接呼叫 `POST /api/codex/accounts/oauth` 上傳雲端，全程免複製貼上。
   - 每次轉發完成後，背景異步（fire-and-forget）呼叫 `POST /api/codex/logs` 上報原始 `req_body` 與 `res_body` 至 `key-hub`（串流回應取 `response.completed` 完整 `response` 物件或錯誤 payload），方便於「請求日誌」分頁檢視本地客戶端看不到的原始請求／回應細節。

#### 堅決不做在本地的功能（全部留在 `key-hub` 網頁）
- 帳號刪除、批次啟用/停用、CPA JSON 匯入/匯出
- 歷史請求日誌查詢、篩選與詳情檢視（統一回 `key-hub` 的請求日誌分頁看）
- Discord Webhook 設定與 GHA 巡檢排程控制

---

## 5. 建議推進順序

1. **階段一：雲端 `key-hub` 整合（已完成）**
   - 新增 D1 `codex_accounts` 表（含 `enabled`、`refreshing_until`）與 `src/codex*.ts` 後端 API（含雲端集中 refresh、部分狀態回寫、CPA JSON 匯入/全部匯出與日誌上報；省略雲端貼網址 OAuth）。
   - 於標題列整合 `API Key` / `Codex 账号` 切換器並實作 `CodexTab.tsx`（D1 限定）與 `.github/workflows/codex-check.yml`。
   - 從舊 `gpt-checker` 匯出帳號 CPA JSON 匯入至 `key-hub`，驗證每日巡檢與 Discord 通知正常後即可停用舊站。
2. **階段二：本地零依賴 Python 代理工具**
   - 建立獨立輕量多模組專案（純標準庫 `Tkinter / ttk` ＋ `ThreadingHTTPServer` ＋ `urllib/http.client` ＋ 4.5 KB `csc.exe` 隱形啟動器），對接 `key-hub` 的 `/api/codex/*` 端點。
   - 實作背景執行緒 `/v1/responses` 透傳（含靜態 `/v1/models`）、執行緒安全的 Sticky 額度切換與低頻狀態回寫、雲端集中 token refresh、`localhost:1455` 一鍵 OAuth、以及跨執行緒安全的同視窗帳號額度表格與操作鈕。
   - 編譯 4.5 KB 啟動器 `.exe`（可直接右鍵釘選到開始，免 PyInstaller、免虛擬環境），完成端對端實測。

---

## 6. 實作契約與 Agent 交辦規範（嚴格遵守，禁止自行腦補）

> 本節為交辦實作時的硬性規格。任何未列出的欄位、按鈕、套件或頁面一律不得自行新增。

### 6.1 OpenAI / Codex 上游常數（直接對齊 `Artin0123/gpt-checker/src/lib/openai.ts`、`oauth.ts`、`hi.ts`）

```text
CLIENT_ID        = "app_EMoamEEZ73f0CkXaXp7hrann"
AUTH_URL         = "https://auth.openai.com/oauth/authorize"
TOKEN_URL        = "https://auth.openai.com/oauth/token"
REDIRECT_URI     = "http://localhost:1455/auth/callback"
OAUTH_SCOPE      = "openid email profile offline_access"
REFRESH_SCOPE    = "openid profile email"
USAGE_URL        = "https://chatgpt.com/backend-api/wham/usage"
RESPONSES_URL    = "https://chatgpt.com/backend-api/codex/responses"
CODEX_VERSION    = "0.155.1"
CODEX_USER_AGENT = "codex_cli_rs/0.155.1"
CODEX_ORIGINATOR = "codex_cli_rs"
DEFAULT_HI_MODEL = "gpt-6-luna"
```

- **OAuth 授權網址額外固定參數**：`response_type=code`、`code_challenge_method=S256`、`prompt=login`、`id_token_add_organizations=true`、`codex_cli_simplified_flow=true`。
- **Token 交換與刷新**：均以 `application/x-www-form-urlencoded` POST 至 `TOKEN_URL`；refresh 失敗若回 `400`/`401` 且內文符合 `/refresh_token_reused|invalid_grant|refresh_token_expired|refresh_token_invalidated/i`，視為憑證失效（`refresh_invalid`）。
- **轉發至 `RESPONSES_URL` 必帶標頭**：`Authorization: Bearer <access_token>`、`ChatGPT-Account-Id: <account_id>`、`Content-Type: application/json`、`Accept: text/event-stream`、`User-Agent: codex_cli_rs/0.155.1`、`Originator: codex_cli_rs`、`Version: 0.155.1`、`session-id: <uuid>`；請求 body 缺少時補預設 `store: false`、`instructions: ""`。

### 6.2 CPA JSON 與關鍵 API JSON 契約

- **CPA JSON 單筆結構**（匯入支援單筆物件或物件陣列；匯出回傳單筆或陣列，欄位對齊 `gpt-checker/src/lib/export.ts`）：
  ```json
  {
    "id_token": "...",
    "access_token": "...",
    "refresh_token": "...",
    "account_id": "...",
    "last_refresh": "2026-12-06T00:00:00.000Z",
    "email": "user@example.com",
    "type": "codex",
    "expired": "2026-12-16T00:00:00.000Z",
    "plan_type": "plus"
  }
  ```
- **`usage_json` 結構**（對齊 `gpt-checker/src/lib/usage.ts`）：
  `{ "fetchedAt": 1765000000, "planType": "plus", "windows": [{ "name": "primary", "usedPercent": 12, "windowSeconds": 18000, "resetAt": 1765018000, "resetAfterSeconds": 18000 }] }`
- **各端點統一回傳 `{ "ok": true, ... }`，錯誤統一回傳 `{ "error": "..." }`**（對齊現有 `key-hub`）：
  - `GET /api/codex/accounts` → `{ ok: true, accounts: [{ id, email, account_id, plan_type, expires_at, enabled, usage, usage_error, last_run, updated_at }] }`（不含任何明文 token）。
  - `POST /api/codex/accounts/enabled` → Body：`{ ids: string[], enabled: boolean }`。
  - `POST /api/codex/accounts/delete` → Body：`{ ids: string[] }`。
  - `POST /api/codex/import` → Body：裸陣列 `CpaItem[]`、`{ accounts: CpaItem[] }` 或單筆 `CpaItem`，以 `account_id`（無則 `email`）去重 upsert。
  - `GET /api/codex/sync` → `{ ok: true, accounts: [{ id, email, account_id, plan_type, id_token, access_token, refresh_token, expires_at, enabled, usage, updated_at }], config: { ... } }`（僅回傳 `enabled = 1` 帳號）。
  - `POST /api/codex/accounts/:id/refresh` → Body：`{ force?: boolean }`。若 D1 裡 `expires_at - Date.now() >= 5 * 60 * 1000` 且非 `force`，直接回傳現有憑證；否則以 `UPDATE codex_accounts SET refreshing_until = ? WHERE id = ? AND refreshing_until < ?` 搶 20 秒租約（搶不到則短暫輪詢重讀後回傳最新值）。回傳 `{ ok: true, account: { id, access_token, refresh_token, id_token, expires_at, email, plan_type } }`。
  - `POST /api/codex/accounts/oauth` → Body：單筆 CPA 欄位物件（含 `access_token`、`refresh_token`、`id_token`、`account_id`、`email`、`plan_type`、`expires_at`），依 `account_id` upsert。
  - `POST /api/codex/status` → Body：`{ updates: [{ id, usage?: object|null, usage_error?: string|null, last_run?: object|null, enabled?: boolean }] }`（只更新有傳入的欄位，GHA 批次與本地單筆共用）。
  - `POST /api/codex/logs` → Body：`{ ts, method, path, model?, stream?, status, ttfb_ms?, duration_ms?, account_label, error?, req_body?, res_body? }`，寫入 `proxy_logs`（`alias="codex"`, `provider_type="codex"`, `api_key=account_label`），並套用現有 `sanitizeLogBody()` 與 `PROXY_LOGS_CAP` 清理。
- **本地 `config.json` 固定鍵名**：
  ```json
  {
    "hub_url": "https://your-key-hub.pages.dev",
    "password": "",
    "port": 8787,
    "fail_threshold": 3,
    "active_account_id": ""
  }
  ```

### 6.3 UI 最小元件清單（禁止自行加戲）

#### 雲端 `frontend/components/CodexTab.tsx`（整合於「来源管理」與「测试结果」）
- 必須直接複用現有 `public/style*.css` class、`CopyButton.tsx` 與 `toast.ts`；**嚴禁新增前端依賴套件、嚴禁撰寫違反 CSP 的 inline `<script>` / `style` 屬性**。
- **来源管理 → Codex 账号**：沿用 `.provider-grid` / `.provider-card` 卡片佈局（卡片內僅留「删除」鈕，不顯示 `account_id`）；右上角按鈕由左到右為 `全部导出`、`启用选中`、`停用选中`、`导入账号`（提示 `CPA 格式 (.json)`，與 `新增来源` 同寬）。
- **测试结果 → Codex 账号**：固定 6 欄表格 — `Email`、`额度`（`主要`/`次要` 進度條＋剩餘 %）、`重置时间`（精確時間＋括號內 `--text-muted` 相對時間 `(剩 N 分/时/天)`，無條件進位）、`上次更新`、`状态码`、`错误讯息`（單行截斷＋最右側複製按鈕）。
- **设定**：直接整合於既有 `SettingsDialog.tsx`（共用 Discord Webhook 與 GitHub Actions URL，僅於 D1 模式多一欄 `Codex 手动巡检模式`）。

#### 本地 Tkinter 視窗（獨立資料夾，例如與 `api-test` 同層的 `codex-proxy/`，不混入 `api-test` 根目錄）
- 視窗預設 `560×380`、深色平面風（底色對齊 `key-hub` 深色主題 `#0f172a` / `#1e293b`、淺色文字 `#e2e8f0`、原生深色標題列、高 DPI）。
- 視窗僅包含以下 3 塊（**禁止新增 Log 檢視區、設定編輯彈窗、系統托盤、暗亮切換或額外分頁**）：
  ```text
  +----------------------------------------------------------+
  | ● 127.0.0.1:8787   目前帳號：user@example.com (plus)     |
  +----------------------------------------------------------+
  | Email              | 主要    | 次要    | 狀態            |
  | ------------------ | ------- | ------- | --------------- |
  | ▶ a@example.com    |  88%    |  65%    | 使用中          |
  |   b@example.com    | 100%    | 100%    | 待命            |
  |   c@example.com    |   0%    |  10%    | 已停用          |
  +----------------------------------------------------------+
  | [同步雲端]  [OAuth 登入]  [設為目前帳號]  [開啟 key-hub] |
  +----------------------------------------------------------+
  ```

### 6.4 嚴格禁止事項（Do NOT）

1. **禁止更動既有核心**：不得修改現有 `src/proxy.ts`、`src/auth.ts` 驗證行為、`key_state` 與 `proxy_logs` 資料表結構；不得建立 `wrangler.toml`（遵守 `AGENTS.md`）。
2. **禁止補做已明文砍掉的功能**：不得實作雲端貼網址 OAuth、不得支援 CPA JSON 以外的匯入格式、不得新增 `cooldown_until` 自動冷卻恢復、不得新增本機代理驗證金鑰。
3. **禁止引入額外依賴**：本地 Python 代理嚴禁使用任何第三方套件、不得建立虛擬環境（venv）或 `requirements.txt`；所有功能僅使用 Python 標準庫。
4. **禁止跨階段混做**：階段一（雲端 `key-hub`）與階段二（本地 Python 代理）各自獨立交付與驗證；階段一完成並通過既有測試後，再以實際 API 實作為準推進階段二。
