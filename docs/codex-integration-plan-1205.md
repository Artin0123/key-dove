# Codex 帳號整合與本地多帳號代理規劃書

> 日期：2026-12-06  
> 狀態：階段一（雲端 `key-dove`＋合併 GHA 巡檢）與階段二（本地代理）皆已完成；後續調整直接改以實際 API 實作為準
> 參考來源：[`Artin0123/gpt-checker`](https://github.com/Artin0123/gpt-checker) 既有實作與 `docs/pitfalls.md` 實測紀錄

---

## 1. 背景與核心目標

目前 `gpt-checker` 獨立負責 ChatGPT / Codex 帳號管理、每日 GitHub Actions 巡檢額度與送 `"only reply 1."` 極簡保活訊息（舊稱「送 hi」，命名已全面更名 keepalive），而 `key-dove` 負責通用 API Key 測試、輪詢代理與請求日誌。本次規劃希望達成兩件事：

1. **雲端整併進 `key-dove`**：將 `gpt-checker` 的帳號管理與每日巡檢整合進 `key-dove`（透過標題列切換 `API Key` / `Codex 账号` 共用「来源管理」「测试结果」「代理转发」與「应用设定」），改存進現有的 **Cloudflare D1**（取代 KV），統一入口、密碼與日誌檢視介面。
2. **本地多帳號合併代理**：新增一支輕量本地 `.exe` 工具，以雲端 `key-dove` 為唯一帳號與 Token 帳本，對外提供單一 OpenAI **Responses API** 端點（`http://127.0.0.1:<port>/v1/responses`），將多個 Codex 帳號合併成一支 API 使用。

---

## 2. 為什麼採「雲端帳本 ＋ 本地直連代理」雙層架構？

根據 `gpt-checker/docs/pitfalls.md` 實測結果：

- **硬性網路限制**：Cloudflare Workers / Pages（包含本機 `workerd` 與 Browser Rendering）連線 `https://chatgpt.com/backend-api/codex/responses` 與 `/backend-api/wham/usage` 一律回傳 **403「Unable to load site」**，僅 `auth.openai.com` 可由 Edge 直連。
- **延遲與常駐取捨**：若架在海外 PaaS（如 Railway）會額外增加轉發延遲；若純放本地又不想 24 小時常駐背景程式，久沒開還會導致帳號過期。

因此最優分工為：

```mermaid
flowchart LR
    GHA["GitHub Actions<br/>每天定時保活＋查額度＋送極簡保活"] <--> Cloud["key-dove（Cloudflare Pages + D1）<br/>唯一 Token 帳本＋額度面板＋请求记录"]
    Cloud <-->|"啟動拉取最新 token/額度<br/>過期統一請雲端 refresh<br/>停用狀態低頻寫回＋背景上報日誌"| Local["本地輕量代理（零依賴 Python Tkinter + 4.5 KB csc.exe 啟動器）<br/>http://127.0.0.1:8787/v1/responses"]
    Client["外部 AI 客戶端 / 腳本"] --> Local
    Local -->|"固定用同一帳號<br/>沒額度或達失敗門檻才換下一個"| OAI["chatgpt.com<br/>/backend-api/codex/responses"]
```

- **雲端負責 24 小時保活與資料真相**：GHA 每天刷新額度與保活，本地就算一個月沒開，一啟動就能拿到最新有效 Token，無須手動下載匯入或重登。
- **本地負責零延遲直連轉發與 OAuth**：要使用 Codex API 時才啟動，用完隨時關閉；並利用本機監聽 `http://localhost:1455/auth/callback` 實現一鍵 OAuth 登入免貼網址。

---

## 3. 雲端 `key-dove` 整合設計

### 3.1 儲存後端限定：僅 D1 模式顯示與啟用

與現有 `key-dove` 的 Proxy 代理與請求日誌一致，**Codex 帳號功能嚴格限定在 `STORAGE_BACKEND=d1` 時才顯示分頁與開放 API**，不為 KV 維護降級相容層。

從 KV 改用 D1 的實質收益：
1. **雲端集中 Refresh ＋ D1 短暫互斥鎖**：OpenAI 的 `refresh_token` 每次輪替舊值即作廢（重用會觸發 `refresh_token_reused`）。由於 `auth.openai.com` 可由 Cloudflare Edge 直連，將 refresh 統一收斂在 `key-dove` 執行，並搭配 D1 的 `refreshing_until` 原子租約互斥，徹底避免 GHA 與本地同時打 OpenAI 換 token，也消除「本地換完 token 卻在寫回前斷網遺失」的空窗。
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
  proxy_disabled INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  refreshing_until INTEGER NOT NULL DEFAULT 0,
  usage_json TEXT,
  usage_error TEXT,
  last_run_json TEXT,
  updated_at INTEGER NOT NULL
);
```

- **時間戳單位統一為毫秒（ms，`Date.now()`）**：`expires_at`、`last_used_at`、`refreshing_until`、`updated_at` 與 `proxy_logs.ts` 一律使用 Unix 毫秒時間戳（對齊現有 `key_state` 與 `proxy_logs`）。
- `id_token` 與 `plan_type` 一併保存，確保匯出 CPA JSON 時欄位完整無缺。
- **兩層獨立狀態（對齊現有 API Key「来源管理」與「代理转发 `key_state`」模型）**：
  - `enabled`（来源管理總開關）：決定帳號是否納入每日 GHA 巡檢與「代理转发」池子；僅由使用者在「来源管理」手動啟停（匯入／OAuth 重登預設為 `1`），巡檢與轉發均不改寫 `enabled`。
  - `proxy_disabled` ＋ `fail_count` ＋ `last_used_at`（代理转发運行態）：本地代理遇 `429`（額度用盡，單次即觸發）、連續失敗達門檻或 `refresh_token` 失效時，背景寫回 `proxy_disabled = 1` 並切換下一支可用帳號；**GHA 每日巡檢成功時自動將 `proxy_disabled = 0, fail_count = 0` 復原，巡檢失敗則不禁用、不加失敗次數**（與 API Key 的 `recoverKeysFromResults` 完全一致）；亦可於「代理转发」手動單卡禁用／恢復或一鍵恢復全部。
- **系統保留別名**：一般 API Key 供應商的 `alias` 禁止使用 `"codex"`（前後端同步校驗阻擋），避免與 `proxy_logs` 及「代理转发」中的 `codex` 供應商衝突。
- `Discord Webhook` 與 `GitHub Actions URL` 直接由主設定 `settings` 管理，由單一 `.github/workflows/main.yml` 統一發送「测试完成／测试失败或被取消」極簡通知（不另建 `codex_config`，也不於 `codex_check.py` 重複發送通知）。
- 本地代理上報的轉發紀錄直接複用現有的 `proxy_logs` 表：
  - `alias = "codex"`
  - `provider_type = "codex"`
  - `api_key` 存放帳號 Email / 標籤（Codex 日誌在列表頁與詳情頁皆直接顯示完整帳號、隱藏複製鈕，詳情頁欄位標籤顯示「账号」、請求格式顯示 `POST /v1/responses`、請求上游固定解析為 `https://chatgpt.com/backend-api/codex/responses`、來源 IP 僅取真實請求 IP，不改動現有表結構）
  - 如此可直接沿用 `key-dove` 現有的「请求记录」分頁檢視、篩選與展開詳情（供應商篩選清單中 `codex` 固定排於「全部」正下方並直接顯示為 `codex`，詳情頁「供应商 / 格式」亦僅顯示 `codex`，不帶冗餘 `(codex)`）。

### 3.3 後端模組隔離與 API 規劃

所有 Codex 邏輯獨立放置於 `src/codex.ts`、`src/codex-handlers.ts`，不與現有 `src/proxy.ts`、`src/settings.ts` 混寫。  
驗證層直接沿用既有 `src/auth.ts` 的 `requireAuth()`（已統一支援面板 `Cookie` 與 `Authorization: Bearer <ADMIN_PASSWORD>`），不另建雙套驗證邏輯；所有端點皆為 D1 限定。

#### 面板管理端點
- `GET /api/codex/accounts`：列出帳號（不含明文 token）與最新額度／啟用／轉發禁用／失敗次數／巡檢狀態。
- `POST /api/codex/accounts/enabled`：批次啟用 / 停用（操作来源管理 `enabled`）。
- `POST /api/codex/accounts/delete`：批次刪除。
- `POST /api/codex/proxy/disable`：於「代理转发」手動禁用單支帳號（設 `proxy_disabled = 1`，保留 `fail_count`）。
- `POST /api/codex/proxy/recover`：於「代理转发」手動恢復單支帳號或恢復全部已禁用帳號（設 `proxy_disabled = 0, fail_count = 0`）。
- `POST /api/codex/import`：匯入 CPA JSON 格式（與匯出格式對稱）。
- `GET /api/codex/export`：全部匯出為 CPA 格式 JSON。
- 另於 `POST /api/settings` 校驗禁止一般 API Key 供應商將 `alias` 設為 `"codex"`；Discord Webhook 與 GitHub Actions URL 直接共用 `key-dove` 主設定，無須獨立 `/api/codex/config`。
- *註：雲端不另做貼 callback 網址的備援 OAuth 流程；新帳號統一由本地一鍵 OAuth 上傳或雲端 CPA JSON 匯入寫入 D1，面板照常完整顯示與管理所有帳號。*

#### GHA 與本地代理共用端點
- `GET /api/codex/sync`：回傳所有 `enabled = 1` 帳號（含 token、`proxy_disabled`、`fail_count`、`last_used_at` 與最新 `usage` 額度）與 `test_model`（每日巡檢模型 ID），供 GHA 與本地啟動同步共用。
- `POST /api/codex/accounts/:id/refresh`：雲端集中刷新端點。先檢查 D1 中該帳號是否已被其他端換新（若仍有效直接回傳最新憑證）；若確實過期則以 `refreshing_until` 原子租約互斥，由 Worker 直連 `auth.openai.com/oauth/token` 換新並寫回 D1 後回傳。
- `POST /api/codex/accounts/oauth`：供本地代理完成 `localhost:1455` OAuth 後，直接上傳新增或更新該帳號憑證（重登時一併重置 `enabled = 1, proxy_disabled = 0, fail_count = 0`）。
- `POST /api/codex/status`：支援整批或單筆／部分欄位更新，供 GHA 巡檢完寫回 `usage_json`、`usage_error`、`last_run_json`（巡檢成功且有可用額度時自動將 `proxy_disabled = 0, fail_count = 0` 復原；巡檢失敗不禁用），以及供本地代理於低頻異常事件（遇單次 `429`、連續失敗達門檻或憑證失效）背景寫回 `proxy_disabled = true`、`fail_count`、`last_used_at` 與錯誤摘要。
- `POST /api/codex/logs`：供本地代理背景上報原始請求與回應 payload（並順帶傳入 `account_id` 與客戶端 `user_agent`），直接寫入 `proxy_logs` 表，並對齊 API Key 的 **60 秒節流**機制於同一筆 `db.batch()` 更新 `codex_accounts.last_used_at` 與推進共用 `state_seq`。

### 3.4 前端與 GitHub Actions

- **前端整合**：不另開第 6 個導覽分頁，而是在標題列「设定」左側放置 `API Key` / `Codex 账号` 全局切換器（僅 `storageBackend === "d1"` 時顯示）：於「来源管理」「测试结果」正常切換（切到 Codex 模式時「失效密钥」分頁不可點擊）；於跨模式共用的「代理转发」「请求记录」切換器兩邊均不選且禁用不可點；於僅屬 API Key 的「失效密钥」切換器固定呈現變灰的 `API Key` 且不可切換。「代理转发」只要来源管理中至少有 1 支 `enabled = 1` 的 Codex 帳號，供應商下拉即出現 `codex` 並固定排在第一位，選中時以 `本地端口` 取代 `测试模型`、顯示 `http://127.0.0.1:<port>/v1/responses`、隱藏雲端測試鈕與卡片複製鈕。另於「应用设定」將原「最多重试次数」更名為「`API Key 最多重试次数`」，區隔其僅適用於 API Key 輪詢重試。全部沿用 `key-dove` 既有設計風格與 CSP 規範。
- **GitHub Actions**：合併進單一 workflow `.github/workflows/main.yml`（每日定時 `0 0 * * *` UTC ＋手動 `workflow_dispatch`，設 `concurrency` 避免並行 refresh），依序獨立執行 `codex_check.py`（查額度＋未倒數窗口送極簡保活訊息 `"only reply 1."`，KV 模式自動跳過）與 `async_test_keys.py`，全程涵蓋 `/api/run-status` 狀態，最後統一發送一則極簡 Discord 通知（`✅ 测试完成` / `❌ 测试失败或被取消`），避免同網址重複通知。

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
- 程式結構拆分為數個乾淨的小型 `.py` 模組（如 `proxy.py`、`oauth.py`、`gui.py`、`main.py`），省去 PyInstaller 打包流程，改完存檔立刻生效。

### 4.2 功能邊界（嚴格防膨脹）

#### 本地端只做 5 件事
1. **極簡設定（`config.json`）**：記錄 `key-dove` 網址、密碼、本機監聽 port（預設 `8787`）、失敗禁用門檻，以及上次使用的帳號 ID（`active_account_id`）。
2. **本地 Responses API 轉發（`/v1/responses` ＋ `/v1/models`）**：
   - 轉發至 `https://chatgpt.com/backend-api/codex/responses`，自動補齊 `Authorization`、`ChatGPT-Account-Id`、`Originator`、`User-Agent`、`Version`、`session-id` 與 `store: false`、`instructions` 預設值（支援 `Content-Length` 與 `Transfer-Encoding: chunked`）。
   - 提供 `GET /v1/models` 回應（優先向 `chatgpt.com/backend-api/codex/models` 取得即時模型清單並快取 5 分鐘，離線時退回 `test_model`），確保各類 AI 客戶端連線驗證不會報錯；僅監聽 `127.0.0.1:<port>` 並檢查 `Host` 標頭（免設本機驗證金鑰，客戶端金鑰隨意填即可）。
   - `stream: true`：直接逐塊透傳 SSE 事件。
   - `stream: false`：向上游強制帶 `stream: true`，收完 SSE 後抽出 `response.completed` 裡的完整 `response` 物件以 JSON 回傳。
3. **帳號選擇、故障轉移與低頻狀態回寫（單一 Sticky 模式）**：
   - 與通用 API Key 的輪詢不同（API Key 每次重試會依序打向不同把 Key），Codex 採**固定鎖定單一帳號用到沒額度才換下一個**（不分自動／手動兩種模式）；帳號切換與刷新流程皆以 `threading.Lock` 保護，避免多條併發請求同時觸發重複切換或誤計失敗次數。
   - 啟動時優先沿用 `config.json` 記錄的 `active_account_id`（若仍在雲端清單中且 `proxy_disabled = false`）；若無設定檔、未記錄或該帳號已不可用，則自動挑選剩餘額度最高的可用帳號。於視窗清單點選其他帳號即可即時切換並寫回 `active_account_id`。
   - 異常禁用與 `last_used_at` 寫回：遇 `429`／額度用盡**單次即觸發**；其他非 `429` 錯誤單次請求亦僅對同一帳號嘗試一次、累計跨請求連續失敗達 `fail_threshold` 或憑證失效時觸發（理由：與 API Key 輪詢重試每次換不同把 Key 不同，Sticky 模式下若單次請求對同帳號連續重試 3 次，一次無效就會瞬間湊滿失敗次數直接禁用，讓 `fail_threshold` 失去防短暫波動緩衝的意義），先立刻更新本機狀態並切換下一支剩餘額度最高的可用帳號，同時背景異步呼叫 `POST /api/codex/status` 將 `proxy_disabled: true` 與 `fail_count` 同步回 D1（**不動来源管理的 `enabled`**），後續可等每日 GHA 巡檢成功自動復原，或於「代理转发 → `codex`」手動恢復。正常轉發則於既有的 `POST /api/codex/logs` 順帶傳入 `account_id`，由雲端以 **60 秒節流**（與 API Key 共用同一套 `state_seq` 與寫入節流機制）在同一次 `db.batch()` 更新 `codex_accounts.last_used_at`，並讓「代理转发」每 5 秒輕量輪詢自動刷新。
4. **Token 啟動同步、集中式刷新與本地即時額度**：
   - 啟動時呼叫 `GET /api/codex/sync` 取得最新帳號、token、`proxy_disabled` 與額度；**網頁端維持低頻只看每日巡檢快照，不做即時餘額同步**；本地視窗則可直接直連 `wham/usage` 呈現即時餘額（資料留在本機記憶體更新 UI，不高頻回寫 D1）。
   - 若 token 即將過期或上游回 `401`：於本機帳號鎖內直接呼叫 `key-dove` 的 `POST /api/codex/accounts/:id/refresh` 取得新憑證（不於本地直接向 OpenAI 換 token），徹底避免與 GHA 併發衝突或寫回遺失。
5. **本機 OAuth 一鍵登入 ＋ 原始 Payload 背景日誌上報**：
   - 點擊「OAuth 登入」時，臨時監聽 `http://127.0.0.1:1455/auth/callback` 並開啟瀏覽器登入頁；自動接收 `code`、完成 PKCE 換 token 後直接呼叫 `POST /api/codex/accounts/oauth` 上傳雲端，全程免複製貼上。
   - 每次轉發完成後，背景異步（fire-and-forget）呼叫 `POST /api/codex/logs` 上報原始 `req_body` 與 `res_body` 至 `key-dove`（串流回應取 `response.completed` 完整 `response` 物件或錯誤 payload），方便於「请求记录」分頁檢視本地客戶端看不到的原始請求／回應細節。

#### 階段二實作補充（2026-12-06 交付時確立的具體語意）

- **跨帳號重試範圍**：`429` 與 `refresh_invalid` 觸發「禁用＋切換」後，當次請求會對新帳號重試（每支帳號單次請求最多嘗試一次，全部耗盡才回 `429`／`503`）；其他非 `429` 錯誤不跨帳號重試，僅累計 `fail_count`（單回應直接透傳上游狀態碼與內文），達門檻後影響的是「之後的請求」。
- **`401` 處理**：先經雲端強制刷新（`force: true`）後對同一帳號重試一次；刷新回 `REFRESH_INVALID` 視同憑證失效走「禁用＋切換」；`key-dove` 連不上屬基礎設施問題，回 `502` 給客戶端且不計帳號失敗次數。
- **`fail_count` 與 `last_used_at` 生命週期**：`fail_count` 於本機記憶體累計、成功一次即歸零，僅在禁用事件透過 `POST /api/codex/status` 寫回 D1；`last_used_at` 則隨每次 `POST /api/codex/logs` 帶上 `account_id` 由雲端即時更新記憶體並以 **60 秒節流**寫入 D1（與 API Key 一致），同時推進 `state_seq` 供「代理转发」每 5 秒輪詢同步。
- **非串流失敗事件**：`response.failed / incomplete / cancelled` 照實回傳整顆 `response` 物件（HTTP 200，`status` 欄位表達失敗）；`error` 事件回 `502`。串流模式一律透傳原始 SSE。
- **表格顯示**：「主要／次要」顯示剩餘額度 %（`100 - usedPercent`），優先採本機直連 `wham/usage` 的即時值，無資料時退回雲端快照，再無則顯示 `—`；無額度資料的帳號在自動挑選時視同 100% 剩餘。
- **`/v1/models`**：優先向 `chatgpt.com/backend-api/codex/models` 取得即時模型清單（依帳號快取 5 分鐘，保留 `list` 與 `hide` 可用模型），離線或未登入時僅回傳 `test_model` 供客戶端連線驗證。
- **早期拒絕回應**（`403` Host 檢查／`404`／`400`）一律 `Connection: close`，避免未消化的請求 body 被 keep-alive 誤解析。
- **模組分工**：`codex-proxy/` 內為 `constants.py` → `config.py` → `hub.py`（面板 API 客戶端＋背景上報器）→ `accounts.py`（Sticky 狀態機）→ `upstream.py`（直連／SSE）→ `proxy.py` → `oauth.py` → `gui.py`＋`main.py`；測試併入 `api-test/tests/`，以 `mock_hub.py`＋`mock_upstream.py` 端對端驗證（永不使用真實帳號）。

#### 堅決不做在本地的功能（全部留在 `key-dove` 網頁）
- 帳號刪除、批次啟用/停用、CPA JSON 匯入/匯出
- 歷史請求日誌查詢、篩選與詳情檢視（統一回 `key-dove` 的「请求记录」分頁看）
- Discord Webhook 設定與 GHA 巡檢排程控制

---

## 5. 建議推進順序

1. **階段一：雲端 `key-dove` 整合（已完成）**
   - 新增 D1 `codex_accounts` 表（含 `enabled`、`proxy_disabled`、`fail_count`、`last_used_at`、`refreshing_until`）與 `src/codex*.ts` 後端 API（含雲端集中 refresh、兩層狀態與巡檢成功自動復原、CPA JSON 匯入/全部匯出、日誌上報與保留別名 `"codex"` 防護；省略雲端貼網址 OAuth）。
   - 於標題列整合 `API Key` / `Codex 账号` 切換器，實作 `CodexTab.tsx`、將 `codex` 整合進「代理转发」（有啟用帳號才出現）、於「应用设定」將「最多重试次数」改為「`API Key 最多重试次数`」，並將 `codex_check.py` 合併進 `.github/workflows/main.yml` 統一執行與通知。
   - 從舊 `gpt-checker` 匯出帳號 CPA JSON 匯入至 `key-dove`，驗證每日巡檢與 Discord 通知正常後即可停用舊站。
2. **階段二：本地零依賴 Python 代理工具（已完成）**
   - 建立獨立輕量多模組專案（純標準庫 `Tkinter / ttk` ＋ `ThreadingHTTPServer` ＋ `urllib/http.client` ＋ 4.5 KB `csc.exe` 隱形啟動器），對接 `key-dove` 的 `/api/codex/*` 端點。（專案位於 `api-test/codex-proxy/` 子資料夾，測試併入 `api-test/tests/`）
   - 實作背景執行緒 `/v1/responses` 透傳（含 `/v1/models` 與 `chunked` 請求支援）、執行緒安全的 Sticky 額度切換與低頻狀態回寫、雲端集中 token refresh、`localhost:1455` 一鍵 OAuth（先綁埠再開瀏覽器）、以及跨執行緒安全的同視窗帳號額度表格與小併發即時額度刷新。
   - 編譯 4.5 KB 啟動器 `.exe`（可直接右鍵釘選到開始，免 PyInstaller、免虛擬環境），完成端對端實測（30 項單元與整合測試，全程對本機 mock key-dove 與 mock 上游，永不使用真實帳號）。

---

## 6. 實作契約與 Agent 交辦規範（嚴格遵守，禁止自行腦補）

> 本節為交辦實作時的硬性規格。任何未列出的欄位、按鈕、套件或頁面一律不得自行新增。

### 6.1 OpenAI / Codex 上游常數（對齊 `Artin0123/gpt-checker/src/lib/openai.ts`、`oauth.ts` 與保活流程；原 `hi.ts` 的保活訊息已由 `hi` 改為 `"only reply 1."`，命名同步更名 keepalive）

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
DEFAULT_KEEPALIVE_MODEL = "gpt-6-luna"
KEEPALIVE_PROMPT = "only reply 1."
```

- **OAuth 授權網址額外固定參數**：`response_type=code`、`code_challenge_method=S256`、`id_token_add_organizations=true`、`codex_cli_simplified_flow=true`、`state`（隨機 CSRF token 並於 callback 驗證）、`originator=codex_cli_rs`。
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
- **各端點統一回傳 `{ "ok": true, ... }`，錯誤統一回傳 `{ "error": "..." }`**（對齊現有 `key-dove`）：
  - `GET /api/codex/accounts` → `{ ok: true, accounts: [{ id, email, account_id, plan_type, expires_at, enabled, proxy_disabled, fail_count, last_used_at, usage, usage_error, last_run, updated_at }] }`（不含任何明文 token）。
  - `POST /api/codex/accounts/enabled` → Body：`{ ids: string[], enabled: boolean }`。
  - `POST /api/codex/accounts/delete` → Body：`{ ids: string[] }`。
  - `POST /api/codex/proxy/disable` → Body：`{ id: string }`（設 `proxy_disabled = 1`，保留 `fail_count`）。
  - `POST /api/codex/proxy/recover` → Body：`{ id: string }` 或 `{ all: true }`（設 `proxy_disabled = 0, fail_count = 0`）。
  - `POST /api/codex/import` → Body：裸陣列 `CpaItem[]`、`{ accounts: CpaItem[] }` 或單筆 `CpaItem`，以 `account_id`（無則 `email`）去重 upsert。
  - `GET /api/codex/sync` → `{ ok: true, accounts: [{ id, email, account_id, plan_type, id_token, access_token, refresh_token, expires_at, enabled, proxy_disabled, fail_count, last_used_at, usage, updated_at }], test_model: "gpt-6-luna" }`（僅回傳 `enabled = 1` 帳號，並帶出「来源管理」設定的每日巡檢模型 ID）。
  - `POST /api/codex/accounts/:id/refresh` → Body：`{ force?: boolean }`。若 D1 裡 `expires_at - Date.now() >= 5 * 60 * 1000` 且非 `force`，直接回傳現有憑證；否則以 `UPDATE codex_accounts SET refreshing_until = ? WHERE id = ? AND refreshing_until < ?` 搶 20 秒租約（搶不到則短暫輪詢重讀後回傳最新值）。回傳 `{ ok: true, account: { id, access_token, refresh_token, id_token, expires_at, email, plan_type } }`。
  - `POST /api/codex/accounts/oauth` → Body：單筆 CPA 欄位物件（含 `access_token`、`refresh_token`、`id_token`、`account_id`、`email`、`plan_type`、`expires_at`），依 `account_id` upsert（並重置 `enabled = 1, proxy_disabled = 0, fail_count = 0`）。
  - `POST /api/codex/status` → Body：`{ updates: [{ id, usage?: object|null, usage_error?: string|null, last_run?: object|null, proxy_disabled?: boolean, fail_count?: number, last_used_at?: number, recover_if_ok?: boolean }] }`（只更新有傳入的欄位；GHA 巡檢成功帶 `recover_if_ok: true` 時自動將 `proxy_disabled = 0, fail_count = 0` 復原，巡檢失敗不禁用；本地代理異常時回寫 `proxy_disabled: true` 與 `fail_count`）。
  - `POST /api/codex/logs` → Body：`{ ts?, method, path, model?, stream?, status, ttfb_ms?, duration_ms?, account_id?, account_label, user_agent?, error?, req_body?, res_body? }`，寫入 `proxy_logs`（`alias="codex"`, `provider_type="codex"`, `api_key=account_label`、真實來源 IP 取自請求標頭），套用現有 `sanitizeLogBody()` 與 `PROXY_LOGS_CAP` 清理；帶 `account_id` 時於同一次 `db.batch()` 以 60 秒節流更新 `codex_accounts.last_used_at` 並推進 `state_seq`。
- **本地 `config.json` 固定鍵名**：
  ```json
  {
    "hub_url": "https://your-key-dove.pages.dev",
    "password": "",
    "port": 8787,
    "fail_threshold": 3,
    "active_account_id": ""
  }
  ```

### 6.3 UI 最小元件清單（禁止自行加戲）

#### 雲端前端整合（`CodexTab.tsx`、`ProxyTab.tsx`、`LogsTab.tsx`、`SettingsDialog.tsx`、`EditorDialog.tsx`）
- 必須直接複用現有 `public/style*.css` class、`CopyButton.tsx` 與 `toast.ts`；**嚴禁新增前端依賴套件、嚴禁撰寫違反 CSP 的 inline `<script>` / `style` 屬性**。
- **来源管理 → Codex 账号**：右上角按鈕由左到右為 `启用选中`、`停用选中`、`导入账号`（提示 `CPA 格式 (.json)`，與 API Key 模式的 3 顆按鈕對稱）；標題下方新增工具列區塊，左側放置可編輯的 `测试模型` 文字框（預設 `gpt-6-luna`，供每日巡檢保活使用，失焦或按 Enter 自動儲存，不放提示卡），右側放置 `全部导出` 按鈕；下方沿用 `.provider-grid` / `.provider-card` 卡片佈局（卡片內僅留「删除」鈕，不顯示 `account_id`）。另於一般 API Key 來源編輯彈窗禁止將 `alias` 設為保留名 `"codex"`。
- **测试结果 → Codex 账号**：固定 6 欄表格 — `Email`、`额度`（`主要`/`次要` 進度條＋剩餘 %，顯示每日巡檢快照）、`重置时间`（精確時間＋括號內 `--text-muted` 相對時間 `(剩 N 分/时/天)`，無條件進位）、`上次更新`、`状态码`、`错误讯息`（單行截斷＋最右側複製按鈕）。
- **代理转发 → `codex`**：與「请求记录」一致跨模式共用供應商清單；只要来源管理中至少有 1 支 `enabled = 1` 的 Codex 帳號，供應商下拉即出現 `codex` 且**固定排在第一位**（切換頂部模式時不跳轉目前選中的供應商）；轉發地址顯示 `http://127.0.0.1:<port>/v1/responses`，並在原本「测试模型」的位置改放可編輯的 `本地端口`（預設 `8787`，失焦或按 Enter 自動儲存並即時連動轉發地址，不放提示卡）；隱藏雲端不可用的「测试有效密钥」「测试无效密钥」、單卡「测试」鈕與單卡複製按鈕；保留「有效／無效」數量摘要、「恢复所有账号」與單卡（顯示 Email、失敗次數、最近使用、已失效標籤及單卡「禁用／恢复」鈕，不塞即時額度）。
- **请求记录**：跨模式共用；若有啟用中的 Codex 帳號或 Codex 日誌，供應商篩選下拉中 `codex` 固定排於「全部」正下方並直接顯示為 `codex`。
- **设定**：直接整合於既有 `SettingsDialog.tsx`（共用 Discord Webhook 與 GitHub Actions URL；原「最多重试次数」更名為「`API Key 最多重试次数`」）。

#### 本地 Tkinter 視窗（`api-test/codex-proxy/` 子資料夾；測試併入 `api-test/tests/`）
- 視窗預設與最小尺寸皆為 `660×420`（依系統 DPI 自動等比縮放並確保按鈕不裁切）、深色平面風（底色對齊 `key-dove` 深色主題 `#0f172a` / `#1e293b`、淺色文字 `#e2e8f0`、原生深色標題列、高 DPI）。
- 視窗僅包含以下 2 塊（**禁止新增 Log 檢視區、設定編輯彈窗、系統托盤、暗亮切換或額外分頁**）：
  ```text
  +-------------------------------------------------------------------+
  | Email              | 等級   | 主要    | 次要    | 狀態            |
  | ------------------ | ------ | ------- | ------- | --------------- |
  | a@example.com      | plus   |  88%    |  65%    | 使用中          |
  | b@example.com      | free   | 100%    | 100%    | 待命            |
  | c@example.com      | plus   |   0%    |  10%    | 已停用          |
  +-------------------------------------------------------------------+
  | [同步雲端] [OAuth 登入] [設為目前帳號] [開啟 key-dove] 127.0.0.1:8787 |
  +-------------------------------------------------------------------+
  ```

### 6.4 嚴格禁止事項（Do NOT）

1. **禁止更動既有核心**：不得修改現有 `src/proxy.ts`、`src/auth.ts` 驗證行為、`key_state` 與 `proxy_logs` 資料表結構；不得建立 `wrangler.toml`（遵守 `AGENTS.md`）。
2. **禁止補做已明文砍掉的功能**：不得實作雲端貼網址 OAuth、不得支援 CPA JSON 以外的匯入格式、不得新增 `cooldown_until` 自動冷卻恢復、不得新增本機代理驗證金鑰。
3. **禁止引入額外依賴**：本地 Python 代理嚴禁使用任何第三方套件、不得建立虛擬環境（venv）或 `requirements.txt`；所有功能僅使用 Python 標準庫。
4. **禁止跨階段混做**：階段一（雲端 `key-dove`）與階段二（本地 Python 代理）各自獨立交付與驗證；階段一完成並通過既有測試後，再以實際 API 實作為準推進階段二。
