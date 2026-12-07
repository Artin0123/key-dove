# KEY DOVE

多 Provider、多 Key × 多 Model 併發測試與代理轉發工具。

Cloudflare Pages（管理介面、API 與轉發閘道）+ GitHub Actions（每日定時測試）+ `async_test_keys.py`（併發測試指令碼）。

完整專案架構與整體流程見 [docs/architecture.md](./docs/architecture.md)；設計決策、取捨與實作注意事項見 [docs/decision.md](./docs/decision.md)。

<img src="https://iili.io/oxGY3Gt.png" alt="key dove.pages.dev " border="0">

---

## 核心功能

- **多供應商管理**：支援 OpenAI / Gemini / Anthropic 架構端點，支援啟用 / 停用切換與批次勾選。
- **靈活測試路徑**：OpenAI / Anthropic 供應商可設定相對「測試路徑」（如 `/v1/chat/completions`、`/v1/messages`），Google 格式自動補全 `/v1beta/models/{model}:generateContent`，相容官方與各類相容中繼端點。
- **併發矩陣檢測**：獨立執行多 Key × 多 Model 測試，判定有效金鑰、失敗原因、模型健康度、效能指標與思考（Thinking）能力。
- **代理轉發與請求紀錄**：通過 `/proxy/{別名}/...` 直接向上游端點代理轉發，自動輪用金鑰、失敗換金鑰重試、連續失敗達上限自動禁用，並在背景以零首位元組阻塞方式紀錄完整請求／SSE 重組回應至「請求紀錄」分頁（需啟用 D1）。
- **定時巡檢與通知**：每日定時執行測試並將結果存至 Cloudflare KV 或 D1，完成後自動傳送 Discord 通知。

## 系統流程

```text
前端設定 providers（keys / models / api_base / alias）與「設定」（代理密碼 / 重試門檻 / 排程網址）
      ↓  POST /api/settings → KV 或 D1（D1 模式以 db.batch() 原子同步 key_state）
GitHub Actions 定時或手動觸發
      ├─ POST /api/run-status → 標記全域執行中（結束或 if: always() 清除，90 分鐘自動過期）
      ├─ GET  /api/settings   → 讀取所有啟用中 providers
      └─ async_test_keys.py 逐一非流式併發測試每個 provider
            └─ POST /api/results → 按 fingerprint 儲存報告並恢復有效金鑰
前端展示各 provider 測試結果（GET /api/results?fp=... ＋ GET /api/run-status）

呼叫方軟體
      ↓  POST /proxy/{別名}/v1/chat/completions
key-dove 從記憶體快照按游標輪選未禁用金鑰（秒級即時更新最近使用）
      ↓  直連供應商 api_base（非 2xx 換金鑰重試最多 3 次 ＋ 失敗計數／達上限禁用）
      └─ 背景批次寫入 key_state 與 proxy_logs（SSE 流自動重組正文／思考／工具呼叫）
```

## 目錄結構

```text
shared/
  types.ts              前後端共用 TypeScript 資料模型（ProviderConfig、AppSettings、DeadKeyRecord 等）
  utils.ts              前後端共用工具（maskKey、sha256Hex、providerFingerprint）
frontend/
  main.tsx              Preact 前端應用入口與狀態管理
  api.ts                型別化 API 客戶端（封裝 /api/* 呼叫）
  components/           Preact TSX 元件（Dialog 原生彈窗、Tooltip、ConfigTab、ProxyTab、LogsTab 等）
src/
  index.ts              Cloudflare Pages Worker 入口（Hono 路由、安全標頭、ASSETS 回退）
  auth.ts               Cookie / Bearer 認證與管理員驗證
  dead-keys.ts          失效金鑰唯讀檢視（由 results:{fp} 即時衍生）
  proxy.ts              直連輪詢轉發核心、重試與標頭處理
  proxy-handlers.ts     轉發管理端點（狀態查詢、測試探測、恢復、禁用、模型儲存）
  proxy-logs.ts         基於 eventsource-parser 之 SSE 重組與請求紀錄
  proxy-state.ts        記憶體快照生命週期、游標輪轉與防競態帳本
  results.ts            測試結果儲存與對帳
  run-status.ts         全域執行狀態追蹤
  schemas.ts            Zod 請求資料驗證綱要
  settings.ts           供應商與全域設定規格驗證
  settings-handlers.ts  設定儲存與原子批次更新
  storage.ts            D1 / KV 儲存層抽象（含 codex_accounts 表）
  codex.ts              Codex 上游常數、JWT claims、CPA JSON 與 token 更新純邏輯
  codex-handlers.ts     Codex 帳號管理 API（D1 限定：集中更新／狀態回寫／日誌上報）
  utils.ts              後端共用工具函式
public/
  _worker.js            Cloudflare Pages 邊緣閘道（由 esbuild 從 src/index.ts 打包產生，不入庫）
  dist/bundle.js        Preact 前端應用產物（由 esbuild 從 frontend/ 打包產生，不入庫）
  index.html            前端頁面入口
  404.html              未匹配靜態路徑錯誤頁
  style*.css            現代模組化樣式檔
scripts/
  build.mjs             統籌前後端 esbuild 建置任務
  build-worker.mjs      以 esbuild 打包 src/index.ts 至 public/_worker.js
  build-frontend.mjs    以 esbuild 打包 frontend/main.tsx 至 public/dist/bundle.js
  check-syntax.mjs      語法檢查指令碼
tests/                  全離線回歸測試套件（Node.js + Python，含 codex-proxy 的 mock 測試）
codex-proxy/           本機零依賴 Codex 多帳號合併代理（Tkinter 視窗 + /v1/responses 轉發，見其 README.md）
async_test_keys.py      每日批次並發檢測指令碼
codex_check.py          Codex 帳號每日巡檢指令碼（GHA 用，零第三方依賴）
.github/workflows/      GitHub Actions 定時工作流（main.yml 統一執行 Codex 巡檢與 API Key 測試並傳送通知）
docs/                   規範快照、擴充計畫與架構決策紀錄（ADR）
```

> **修改程式碼與建置**：
> - Worker 後端：編輯 `src/*.ts`。
> - 前端介面：編輯 `frontend/*.tsx` 或 `public/` 樣式。
> - 建置產物：執行 `npm run build`（呼叫 `scripts/build.mjs`，由 `esbuild` 於毫秒內產生 `public/_worker.js` 與 `public/dist/bundle.js`）。
> - 型別檢驗：執行 `npm run check`（`tsc --noEmit` 搭配建置檢查）。
> - 完整測試：執行 `npm test`（111 項單元與整合測試；另有 `python -m unittest discover -s tests -p "test_*.py"` 驗證 51 項 Python 測試——涵蓋 API Key 並發引擎、Codex 巡檢指令碼與本機代理，全部離線 mock，不碰真實帳號）。

## 快速開始

### 1. 部署 Cloudflare Pages

1. 將儲存庫連線至 Cloudflare Pages：**Build command 填 `npm run build`**，建置輸出目錄填 `public`（Pages 會先 `npm install` 再執行 `scripts/build.mjs`，以 `esbuild` 打包 `src/index.ts` 與 `frontend/main.tsx` 產生部署用的 `public/_worker.js` 與 `public/dist/bundle.js`）。
2. Dashboard → Environment Variables → 新增 `ADMIN_PASSWORD`。
3. Dashboard → Functions → 繫結儲存後端（二選一）：
   - **D1 模式（預設，支援代理轉發）**：D1 database bindings → 繫結名稱填 `DB`（`STORAGE_BACKEND` 留空或設為 `d1`）。
   - **KV 模式（僅每日測試，隱藏代理轉發）**：KV namespace bindings → 繫結名稱填 `KV_STORE`，並設定環境變數 `STORAGE_BACKEND=kv`。

### 1.1 儲存後端說明（D1 / KV）

`STORAGE_BACKEND` 可設為 `d1`（預設）或 `kv`；填寫其他值或未繫結對應的 `DB` / `KV_STORE` 時，`/api/*` 請求會直接回傳 500 提示錯誤原因。

若需備份、還原或跨帳號／跨平台搬移資料，可直接使用本專案 `devDependencies` 已附帶的 `wrangler`（執行 `npm install` 後即可使用，首次需 `npx wrangler login` 或設定 `CLOUDFLARE_API_TOKEN`）：

- **D1 備份與還原／跨平台搬移**：可在 Cloudflare Dashboard 使用 **Time Travel** 回溯時間點，或通過 CLI 匯出與還原（匯出為標準 SQLite `.sql`，亦可直接 `sqlite3 local.db < backup.sql` 匯入其他 SQLite 平台；若包含 `_cf_KV` 等系統表，在外部平台執行前刪去相關語句、保留 `store`、`key_state`、`proxy_logs` 與 `codex_accounts` 即可）：
  ```bash
  # 匯出
  npx wrangler d1 export <DB名稱> --remote --output=backup.sql
  # 匯入／還原
  npx wrangler d1 execute <目標DB名稱> --remote --file=backup.sql
  ```
- **KV 檢視、單筆匯出與批次匯入**：Dashboard 支援單筆檢視與修改；Wrangler 無單行整庫匯出指令，匯出需先列出鍵名再逐筆讀取，整包匯入則使用 `bulk put`：
  ```bash
  # 列出鍵名與單筆匯出
  npx wrangler kv key list --namespace-id=<KV_ID> --remote
  npx wrangler kv key get "<KEY>" --namespace-id=<KV_ID> --remote --text
  # 整包批次匯入（JSON 陣列格式：[{"key":"...","value":"..."}]）
  npx wrangler kv bulk put kv-backup.json --namespace-id=<KV_ID> --remote
  ```

### 1.2 代理轉發與請求紀錄

轉發功能由 Worker **直接向各供應商 `api_base` 發起連線**（無需設定 Cloudflare AI Gateway），外部呼叫參數全部在網頁右上角「設定」中儲存，無需額外設定 Cloudflare 環境變數：

| 網頁「設定」欄位       | 用途                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| `代理轉發金鑰`         | 外部客戶端呼叫 `/proxy/{別名}` 的認證金鑰；須與 `ADMIN_PASSWORD` 不同 |
| `失敗禁用門檻`         | 連續失敗幾次後禁用金鑰，預設為 3                                      |
| `API Key 最多重試次數` | API Key 失敗後最多換幾把金鑰重試（上限 3），預設為 3                  |

> 上游首位元組回應逾時固定為系統常數 **60 秒**。

使用步驟：

1. **設定供應商與轉發別名**：在「來源管理」編輯供應商，填入 `https://` 開頭的 `api_base`（僅本機除錯允許 `http://127.0.0.1` 或 `http://localhost`；禁止帶帳號密碼、`?query` 或 `#fragment`）並填寫「轉發別名」（僅限小寫英文字母、數字與連字號，全站不可重複；同一 `provider_type + api_base` 不可重複建卡）。設定後卡片標題顯示別名；未設別名的供應商不會顯示在「代理轉發」清單中，也無法轉發或手動測試。只要已設別名，即使在「來源管理」停用該供應商（僅跳過每日自動測試），仍可正常使用「代理轉發」與 `/proxy/{別名}`。
2. **管理與即時測試（「代理轉發」分頁）**：
   - 工具列可切換供應商（一般供應商顯示為「別名 (格式)」，Codex 顯示為 `codex`）、用網址右側複製按鈕複製轉發網址、檢視「金鑰狀態」／「帳號狀態」獨立綠/紅半透明膠囊（每家供應商上限共 999 支金鑰，懸停顯示有效/無效數量）、從下拉選單（讀取自來源管理的 Models）選擇探測模型，並在工具列第二行右側提供「測試有效金鑰」／「測試無效金鑰」／「恢復所有金鑰」批次操作按鈕。分頁控制元件（`<`／頁碼輸入框（支援滾輪）／`>`）位於卡片網格下方靠右，僅在該供應商擁有 10 支以上金鑰時顯示；末頁只顯示實際的金鑰卡片、不補佔位卡，換頁鈕位置固定不隨末頁上移（以留白補足高度差）。
   - 按下測試按鈕時，所選測試模型會以 SQLite JSON1 原子寫入獨立鍵 `proxy_test_models`（僅切換下拉選單不寫庫，且不改動 `app_settings` 版本號）；批次測試併發執行探測後統一以單次批次交易寫回 D1。
   - 下方每把金鑰一張卡片（每頁最多 9 把），即時顯示秒級「最近使用」（`1 秒前`～`59 秒前`，之後按分鐘／小時／天累計）與連續失敗次數，並支援單把「測試」（非流式探測 `"only reply 1."`，失敗會計數並可能禁用，**成功會立即歸零失敗次數並解除禁用**；點選進行中提示的 `×` 或切換分頁會立即中止測試）、手動「禁用」或「恢復」。
3. **檢視與篩選轉發日誌（「請求紀錄」分頁）**：
   - 自動紀錄所有通過 `/proxy/{別名}/...` 與本機 `codex-proxy`（`POST /v1/responses`）的每筆請求（每次換金鑰重試皆獨立記為一筆；最多保留 9990 筆，超出自動清除；手動探測 `/api/proxy/test` 不記入）。表格每頁最多 10 筆，表格下方靠右提供換頁鈕（支援滾輪與輸入頁碼）；末頁只顯示有紀錄的列、不補佔位列，換頁鈕位置固定不隨末頁上移（以留白補足高度差）；超出寬度的表格內容在窄螢幕時橫向捲動；切換頂部頁面時才會回到頂部。
   - 支援按供應商別名、狀態碼（全部／成功／失敗／指定狀態碼，主動切斷逾時記為 `499`、連線失敗記為 `502`）、「金鑰或帳號」（支援 API Key 明文／遮罩片段或 Codex 帳號 Email）、模型名稱與「時間早於」日期過濾；Codex 紀錄在表格「金鑰或帳號」欄直接顯示完整帳號且不顯示覆制按鈕。
   - 點選任意列「檢視」可開啟詳情彈窗，檢視請求格式（`/proxy/{別名}...` 或 `POST /v1/responses`）、請求上游完整網址（Codex 自動解析為 `https://chatgpt.com/backend-api/codex/responses`）、User Agent、時間、來源 IP、供應商 (格式)（Codex 顯示 `codex`）、狀態碼、金鑰／帳號、耗時（TTFB / 總耗時，非串流 TTFB 顯示為 `-`）、串流狀態（`✓`/`✗`）、邊緣節點、自動去敏後的請求內容（自動省略超長 Base64 資料並做頭尾裁切）與回應內容（SSE 流式請求自動重組 `content`、`thinking`、`tool_calls` 與 `usage`）。
4. **接入呼叫端**：在「來源管理」新增 `openai` 或 `anthropic` 供應商時需填寫「測試路徑」（如 `/v1/chat/completions`、`/v1/messages`，供每日與輪詢測試使用）；`google` 格式不顯示測試路徑，固定自動補全 `/v1beta/models/{model}:generateContent`。外部呼叫客戶端請將 API 網址設為 `https://<站台網域>.pages.dev/proxy/{別名}`（若客戶端 SDK 預設自動附加 `/chat/completions`，則設為 `.../proxy/{別名}/v1`），Worker 會將後續路徑原樣拼接到供應商 `api_base` 後方：

| Provider 型別 | `api_base` 示例                             | `測試路徑` 示例        | 客戶端呼叫 `/proxy/{別名}` 後續路徑示例                |
| ------------- | ------------------------------------------- | ---------------------- | ------------------------------------------------------ |
| openai        | `https://api.openai.com`                    | `/v1/chat/completions` | `/v1/chat/completions`                                 |
| google        | `https://generativelanguage.googleapis.com` | （自動補全）           | `/v1beta/models/{model}:streamGenerateContent?alt=sse` |
| anthropic     | `https://api.anthropic.com`                 | `/v1/messages`         | `/v1/messages`                                         |

轉發密碼支援通過 `Authorization: Bearer`、`x-api-key` 或 `x-goog-api-key` 傳遞；攜帶 `ADMIN_PASSWORD` 一律回傳 401。

> 必須已在網頁「設定」填好 `代理轉發金鑰`（且 `STORAGE_BACKEND=d1`），`/proxy/*`、「代理轉發」與「請求紀錄」才會啟用，否則回傳 503 提示所缺設定。

### 1.3 來源管理的金鑰工具

編輯供應商彈窗的金鑰框上方提供四項輔助操作：

- **搜尋高亮與跳轉**：輸入關鍵字時在框內標出所有符合片段（不區分大小寫）並在右側顯示 `X / Y` 匹配計數，點選箭頭按鈕（或按 `Enter`）迴圈跳轉並將該行捲動到第一行（無法置頂時滾到底部）；搜尋框留空時改標出在金鑰框內反白選取的片段。
- **匯出 `.txt`**：匯出清理空白後的金鑰檔案（每行一把，可直接貼回）。
- **三段排序**：迴圈切換「預設順序 → ASCII 遞增 → ASCII 遞減」，儲存時不會自動重排。
- **刪除確認**：儲存時若金鑰數量減少，操作區會展開待刪除數量與遮罩清單，確認後才會寫入。

### 1.4 Codex 帳號管理（需 D1）

僅於 `STORAGE_BACKEND=d1` 時顯示，通過頂部欄「設定」左側的 `API Key` / `Codex 帳號` 切換器在「來源管理」「測試結果」之間切換（在「失效金鑰」「代理轉發」「請求紀錄」頁切換器兩邊均不選且禁用），完整設計見 `docs/codex-integration-plan.md`：

1. **來源管理（Codex 帳號）**：卡片佈局管理帳號啟用狀態（`enabled`）與到期時間；右上角提供「啟用選中」「停用選中」「匯入帳號」（CPA 格式 `.json`，單筆物件或陣列皆可，以 `account_id` 去重 upsert），下方工具列提供可編輯的每日巡檢「測試模型」（預設 `gpt-6-luna`）與「全部匯出」。也可由本機代理 OAuth 登入後自動上傳。另為防止衝突，一般 API Key 供應商禁止將轉發別名設為保留名 `codex`。
2. **每日巡檢與測試結果**：合併進 `.github/workflows/main.yml` 每日 UTC 00:00（及手動 `workflow_dispatch`）統一執行 `codex_check.py` 與 `async_test_keys.py`（無需額外 secrets，沿用 `PAGES_URL` / `ADMIN_PASSWORD`；KV 模式或無啟用帳號時自動跳過）：查額度 → 視窗未開始倒數才用已設定的測試模型傳送極簡保活訊息（與 API Key 探測統一使用 `"only reply 1."`）→ 結果寫回面板，最後由 `main.yml` 統一傳送一則極簡 Discord 通知（`✅ 測試完成` / `❌ 測試失敗或被取消`）。token 更新一律由雲端集中執行（`POST /api/codex/accounts/:id/refresh`，20 秒原子租約互斥），避免併發更新導致 refresh token 失效。
3. **兩層獨立狀態與代理轉發整合**：來源管理的 `enabled` 決定是否納入每日巡檢與轉發池；「代理轉發」與「請求紀錄」跨模式共用供應商清單——只要有至少 1 個啟用帳號，供應商下拉就會出現 `codex` 並固定排在首位（「請求紀錄」中排在「全部」正下方並直接顯示為 `codex`；「代理轉發」選中後工具列第二行顯示可編輯的「本機連接埠」，預設 `8787`，即時聯動顯示 `http://127.0.0.1:<port>/v1/responses`，並支援單卡禁用／恢復及一鍵恢復全部）。該本機端點由本儲存庫 `codex-proxy/` 子目錄的零依賴本機代理工具提供（雙擊 `codex-proxy.exe` 即可啟動，設定與操作說明見 `codex-proxy/README.md`）。本機代理每次轉發會順帶通過 `POST /api/codex/logs` 上報帳號 ID 與客戶端 `User-Agent`，雲端對齊 API Key 的 **60 秒寫庫節流**與共用 `state_seq` 5 秒輪詢機制，即時更新「代理轉發」卡片的「最近使用」；遇 `429`（單次即觸發）或連續失敗達門檻時僅標為轉發禁用（`proxy_disabled = true`），不動來源啟用狀態；次日 GHA 巡檢成功且仍有可用額度時會自動恢復禁用狀態，巡檢失敗則不禁用（與 API Key 邏輯完全一致）。

### 2. 設定 GitHub Actions 與填寫設定

1. 在儲存庫 Settings → Secrets 新增 `PAGES_URL`（如 `https://xxx.pages.dev`）與 `ADMIN_PASSWORD`。
2. 登入網頁後，在「來源管理」新增 Provider：填入 `API Base URL`（例如 `https://api.openai.com`）、`測試路徑`（`openai` / `anthropic` 必填，例如 `/v1/chat/completions`）、`API Keys`（每行一把，上限 999 把）與 `模型`（一行一個或英文逗號分隔，上限 999 個；系統儲存時會自動轉為一行一個並清理多餘空白與重複項）。可選填 `額外請求體`、`請求標頭`（同名覆蓋預設標頭）與 `最大併發`。
3. 點選頂部欄「設定」填入 Discord Webhook URL（瀏覽器端測試通知受 CSP `connect-src` 限制僅放行 `discord.com` 與 `discordapp.com`，使用自架代理網域需同步更新 `_worker.js`）、GitHub Actions URL（設定後啟用「測試結果」右上角「立即執行 / 檢視紀錄 ↗」按鈕），以及代理轉發金鑰與重試參數。
4. 在「測試結果」點選「立即執行 / 檢視紀錄 ↗」手動觸發 GitHub Actions workflow，或等待每日定時任務（UTC 00:00）完成（執行期間全域標題旁顯示 `⏳ 執行中`）；完成後至「測試結果」與「失效金鑰」檢視自動彙總與對帳結果。

## 認證與環境變數一覽

所有 `/api/*` 端點均須認證，支援 `Authorization: Bearer <ADMIN_PASSWORD>`（供指令碼與 GHA 使用）或登入後簽發的 30 天 HttpOnly `atk_session` cookie（`SameSite=Strict; Path=/api`）。更換 `ADMIN_PASSWORD` 或調升 `_worker.js` 中的 `SESSION_VERSION` 會使所有已簽發 cookie 失效。

> 登入後直接在網址列存取 `https://<站台網域>/api/results?fp=...` 可檢視原始 JSON；若從外部頁面跳轉過來被攔截 401，重新整理頁面即可。

| Secret / 設定項                         | 存放位置                     | 說明                                         |
| --------------------------------------- | ---------------------------- | -------------------------------------------- |
| `ADMIN_PASSWORD`                        | Cloudflare Pages + GHA       | 管理門禁密碼與 session cookie 簽章金鑰       |
| `STORAGE_BACKEND`                       | Cloudflare Pages             | `d1`（預設）或 `kv`                          |
| `DB` / `KV_STORE`                       | Cloudflare Pages 繫結        | D1 資料庫繫結（預設）與 KV 名稱空間繫結      |
| `PAGES_URL`                             | 僅 GitHub Actions            | GHA 啟動與結束時請求站台讀寫設定、狀態與結果 |
| 轉發密碼 / 重試門檻 / Webhook / GHA URL | D1 或 KV（前端「設定」填入） | 無需設定為 Cloudflare 環境變數               |

## 本機開發與測試

```bash
# 1. 本機執行單供應商檢測（不上傳 Pages，結果寫至 async_test_results.json；Ctrl+C 可儲存 checkpoint.json 續跑）
pip install aiohttp && python async_test_keys.py

# 2. 本機啟動 Pages（KV 模式）或帶本機 D1 除錯代理轉發
npm run dev       # 預設繫結 STORAGE_BACKEND=kv
npm run dev:d1    # 本機 D1（需在根目錄 .dev.vars 設定 ADMIN_PASSWORD；代理轉發金鑰在前端「設定」中填寫）

# 3. 離線開發 UI（免登入，讀取 public/mock.json）
# 瀏覽器開啟 http://127.0.0.1:8788/?mock

# 4. 型別檢查、建置與離線迴歸測試（使用模擬 KV/D1 與本機 mock 上游，不請求真實金鑰）
#    check 會先執行 tsc --noEmit，再以 esbuild 打包前端與 Worker 並做語法校驗
npm run check
npm test
python -m unittest discover -s tests -p "test_*.py"
```
