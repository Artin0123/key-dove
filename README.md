# KEY DOVE

多供應商、多 Key × 多 Model 併發測試與代理轉發工具，由三部分組成：

- **Cloudflare Pages**：管理介面、API 與 `/proxy/{別名}` 轉發閘道
- **GitHub Actions**：每日定時執行 API Key 測試與 Codex 巡檢，完成後傳送 Discord 通知
- **`codex-proxy/`**：本機零依賴的 Codex 多帳號合併代理（Tkinter 視窗，見其 [README](./codex-proxy/README.md)）

程式碼結構與系統流程見 [docs/architecture.md](./docs/architecture.md)；各項設計的取捨理由與承受代價見 [docs/decision.md](./docs/decision.md)。

<img src="https://iili.io/oxGY3Gt.png" alt="key dove.pages.dev " border="0">

---

## 核心功能

- **多供應商管理**：支援 OpenAI / Gemini / Anthropic 架構端點，可啟用／停用與批次勾選。
- **併發矩陣檢測**：多 Key × 多 Model 併發測試，判定有效金鑰、失敗原因、模型健康度、效能指標與思考（Thinking）能力。
- **代理轉發與請求紀錄**：`/proxy/{別名}/...` 直接向上游轉發並自動輪用金鑰，每筆請求背景紀錄至「請求紀錄」分頁（需 D1）。
- **定時巡檢與通知**：每日測試結果存至 D1 或 KV，完成後自動傳送 Discord 通知。
- **Codex 帳號整合**：D1 帳本集中管理 Codex 帳號與 Token，搭配本機代理對外提供 OpenAI Responses API。

## 快速開始

### 1. 部署 Cloudflare Pages

1. 將儲存庫連線至 Cloudflare Pages：**Build command 填 `npm run build`**，建置輸出目錄填 `public`。
2. Dashboard → Environment Variables → 新增 `ADMIN_PASSWORD`。
3. Dashboard → Functions → 繫結儲存後端（二選一，見[第 2 節](#2-儲存後端與備份搬移)）：
   - **D1（預設，支援代理轉發）**：D1 database bindings → 繫結名稱填 `DB`（`STORAGE_BACKEND` 留空或設為 `d1`）。
   - **KV（僅每日測試，隱藏代理轉發）**：KV namespace bindings → 繫結名稱填 `KV_STORE`，並設 `STORAGE_BACKEND=kv`。

### 2. 儲存後端與備份搬移

`STORAGE_BACKEND` 只接受 `d1`（預設）或 `kv`；填其他值或未繫結對應的 `DB` / `KV_STORE` 時，`/api/*` 會直接回 500 並提示原因。

備份、還原或跨帳號／跨平台搬移可用 `devDependencies` 附帶的 `wrangler`（`npm install` 後即可使用，首次需 `npx wrangler login` 或設定 `CLOUDFLARE_API_TOKEN`）：

- **D1**：Dashboard 可用 **Time Travel** 回溯時間點；CLI 匯出為標準 SQLite `.sql`，可直接匯入其他 SQLite 平台（外部平台執行前刪去 `_cf_KV` 等系統表的語句，保留 `store`、`key_state`、`proxy_logs` 與 `codex_accounts`）：
  ```bash
  npx wrangler d1 export <DB名稱> --remote --output=backup.sql     # 匯出
  npx wrangler d1 execute <目標DB名稱> --remote --file=backup.sql   # 匯入／還原
  ```
- **KV**：Wrangler 無整庫匯出指令，需先列出鍵名再逐筆讀取；整包匯入用 `bulk put`（JSON 陣列格式 `[{"key":"...","value":"..."}]`）：
  ```bash
  npx wrangler kv key list --namespace-id=<KV_ID> --remote
  npx wrangler kv key get "<KEY>" --namespace-id=<KV_ID> --remote --text
  npx wrangler kv bulk put kv-backup.json --namespace-id=<KV_ID> --remote
  ```

### 3. 代理轉發與請求紀錄

**啟用條件**：`STORAGE_BACKEND=d1`，且已在網頁「設定」填妥「代理轉發金鑰」；否則 `/proxy/*`、「代理轉發」與「請求紀錄」回 503 提示所缺設定。上游首位元組回應逾時固定為 **60 秒**。

轉發由 Worker 直接向各供應商 `api_base` 連線（無需設定 Cloudflare AI Gateway），所有參數都在網頁「設定」中管理，無需額外環境變數：

| 網頁「設定」欄位       | 用途                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| `代理轉發金鑰`         | 轉發機器客戶端的憑證：外部軟體呼叫 `/proxy/{別名}`、codex-proxy 同步（`/api/codex/*` 機器端點）；須與 `ADMIN_PASSWORD` 不同 |
| `失敗禁用門檻`         | 連續失敗幾次後停用資源，預設為 3；同時規範 API Key 金鑰與 Codex 帳號（後者經 `GET /api/codex/sync` 帶給本機代理即時套用） |
| `API Key 最多重試次數` | API Key 失敗後最多換幾把金鑰重試（上限 3），預設為 3                  |

**使用步驟**：

1. **設定供應商與轉發別名**（「來源管理」）：
   - `api_base` 須以 `https://` 開頭（本機除錯僅允許 `http://127.0.0.1` 或 `http://localhost`），不可帶帳號密碼、`?query` 或 `#fragment`。
   - 「轉發別名」僅限小寫英文字母、數字與連字號，全站不可重複；保留名 `codex` 不可用。
   - 同一 `provider_type + api_base` 不可重複建卡；未設別名的供應商不會出現在「代理轉發」清單，也無法轉發或手動測試。
   - 已設別名者即使在「來源管理」停用（僅跳過每日自動測試），仍可正常轉發與手動測試。
2. **管理與即時測試**（「代理轉發」分頁）：
   - 工具列：切換供應商（顯示為「別名 (格式)」，Codex 顯示 `codex`）、複製轉發網址、檢視「金鑰狀態」／「帳號狀態」綠／紅膠囊（懸停顯示有效／無效數量）、從下拉選單選擇探測模型（讀取自來源管理的 Models）。
   - 批次操作：「測試有效金鑰」「測試無效金鑰」「恢復所有金鑰」。
   - 單卡操作：即時顯示秒級「最近使用」與連續失敗次數，可「測試」「禁用」「恢復」；測試成功會立即歸零失敗次數並解除禁用，點選進行中提示的 `×` 或切換分頁會立即中止。
3. **檢視與篩選紀錄**（「請求紀錄」分頁）：
   - 自動紀錄所有 `/proxy/{別名}/...` 與本機 `codex-proxy` 的請求，每次換金鑰重試皆獨立一筆；最多保留 9,990 筆，超出自動清除；手動探測不記入。
   - 可按供應商、狀態碼（主動切斷逾時記為 `499`、連線失敗記為 `502`）、「KEY / 帳號」、模型與「時間早於」日期篩選。
   - 詳情彈窗顯示請求格式、上游完整網址、User Agent、來源 IP、供應商、狀態碼、金鑰／帳號、耗時（TTFB／總耗時）、串流狀態、邊緣節點，以及自動去敏後的請求與回應內容（串流回應自動重組正文／思考／工具呼叫）。
4. **接入呼叫端**：
   - 客戶端 API 網址設為 `https://<站台網域>.pages.dev/proxy/{別名}`（SDK 自動附加 `/chat/completions` 者設 `.../proxy/{別名}/v1`），後續路徑會原樣拼接到 `api_base` 後方：

| Provider 型別 | `api_base` 示例                             | `測試路徑`             | 客戶端後續路徑示例                                     |
| ------------- | ------------------------------------------- | ---------------------- | ------------------------------------------------------ |
| openai        | `https://api.openai.com`                    | `/v1/chat/completions` | `/v1/chat/completions`                                 |
| google        | `https://generativelanguage.googleapis.com` | （自動補全）           | `/v1beta/models/{model}:streamGenerateContent?alt=sse` |
| anthropic     | `https://api.anthropic.com`                 | `/v1/messages`         | `/v1/messages`                                         |

- 轉發金鑰可由 `Authorization: Bearer`、`x-api-key` 或 `x-goog-api-key` 傳遞；攜帶 `ADMIN_PASSWORD` 一律回 401。

### 4. 來源管理的金鑰工具

編輯供應商彈窗的金鑰框上方提供四項輔助操作：

- **搜尋高亮與跳轉**：輸入關鍵字時標出所有符合片段（不區分大小寫）並顯示 `X / Y` 計數，可循環跳轉；搜尋框留空時改標出反白選取的片段。
- **匯出 `.txt`**：匯出清理空白後的金鑰檔（每行一把，可直接貼回）。
- **三段排序**：循環切換「預設順序 → ASCII 遞增 → ASCII 遞減」，儲存時不會自動重排。
- **刪除確認**：儲存時若金鑰數量減少，會展開待刪除數量與遮罩清單，確認後才寫入。

### 5. Codex 帳號管理（需 D1）

僅於 `STORAGE_BACKEND=d1` 時顯示，以頂部欄「設定」左側的 `API Key` / `Codex 帳號` 切換器切換「來源管理」「測試結果」的模式；完整設計見 [docs/codex-integration-plan.md](./docs/codex-integration-plan.md)。

- **來源管理（Codex 帳號）**：卡片佈局管理啟用狀態與到期時間；提供「啟用選中」「停用選中」「匯入帳號」（CPA 格式 `.json`，以 `account_id` 去重 upsert）與「全部匯出」，工具列可編輯每日巡檢「測試模型」。也可由本機代理 OAuth 登入後自動上傳。
- **每日巡檢**：與 API Key 測試合併在同一個 workflow 統一執行 `codex_check.py` 與 `async_test_keys.py`（觸發方式見[第 6 節](#6-設定-github-actions-與填寫設定)；沿用 `PAGES_URL` / `ADMIN_PASSWORD`，無需額外 secrets；KV 模式或無啟用帳號時自動跳過），完成後傳送一則 Discord 通知（`✅ 測試完成` / `❌ 測試失敗或被取消`）。Token 更新一律由雲端集中執行，避免併發更新導致 refresh token 失效。
- **兩層獨立狀態**：`enabled` 決定是否納入每日巡檢與轉發池；轉發遇 `429`（單次即觸發）或連續失敗達門檻時僅標為轉發禁用，不動來源啟用狀態，次日巡檢成功且仍有可用額度時自動恢復（巡檢失敗則不禁用）。
- **本機端點**：只要有啟用帳號，「代理轉發」與「請求紀錄」的供應商清單就會出現 `codex`（固定排在首位）；「代理轉發」選中後可編輯「本機連接埠」（預設 `18787`），顯示 `http://127.0.0.1:<port>/v1/responses`，由 `codex-proxy/` 子目錄的零依賴本機代理提供（雙擊 `codex-proxy.exe` 即可啟動）。

### 6. 設定 GitHub Actions 與填寫設定

1. 儲存庫 Settings → Secrets 新增 `PAGES_URL`（如 `https://xxx.pages.dev`）與 `ADMIN_PASSWORD`。
2. 登入網頁後，在「來源管理」新增 Provider：填入 `API Base URL`（例如 `https://api.openai.com`）、`測試路徑`（`openai` / `anthropic` 必填，供每日與手動測試使用；`google` 固定自動補全）、`API Keys`（每行一把，上限 999 把）與 `模型`（一行一個或英文逗號分隔，上限 999 個；儲存時自動轉為一行一個並清理多餘空白與重複項）。選填 `額外請求體`、`請求標頭`（同名覆蓋預設標頭）與 `最大併發`。
3. 點選頂部欄「設定」填入 Discord Webhook URL（瀏覽器端測試通知受 CSP `connect-src` 限制僅放行 `discord.com` 與 `discordapp.com`，自架代理網域需同步更新 `_worker.js`）、GitHub Actions URL（設定後啟用「測試結果」右上角「立即執行 / 檢視紀錄 ↗」按鈕），以及代理轉發金鑰與重試參數。
4. 在「測試結果」點選「立即執行 / 檢視紀錄 ↗」手動觸發 workflow，或等待每日定時任務（UTC 00:00）完成（執行期間全域標題旁顯示 `⏳ 執行中`）；完成後至「測試結果」與「失效金鑰」檢視彙總與對帳結果。

### 7. Codex 本機代理（`codex-proxy`）

`codex-proxy/` 是零依賴的 Windows 本機代理（純 Python 標準庫 Tkinter 視窗＋無黑窗 `.exe` 啟動器），用來把 KEY DOVE（D1）上的多個 Codex 帳號合併成單一本機 **OpenAI Responses API** 端點（預設 `http://127.0.0.1:18787/v1/responses`）。

- **一鍵安裝／更新**（免 clone，需 Windows 10 1803+ 內建 `tar.exe`、`.NET Framework csc.exe` 與 Python）：
  ```powershell
  irm https://raw.githubusercontent.com/Artin0123/key-dove/master/codex-proxy/install.ps1 | iex
  ```
- **本機重新編譯**（於 `codex-proxy\` 目錄內執行；先透過 `svg2ico.cs` 從 `codex-proxy.svg` 產生 `codex-proxy.ico`，再編譯 `codex-proxy.exe`）：
  ```powershell
  .\install.ps1
  ```
- **日常使用**：雙擊 `codex-proxy.exe` 開啟視窗，填入 KEY DOVE 網址、「代理轉發金鑰」與本機連接埠（預設 `18787`），即可「同步雲端」、「OAuth 登入」或切換主力帳號；詳細欄位與狀態說明見 [codex-proxy/README.md](./codex-proxy/README.md)。

## 認證與環境變數一覽

所有 `/api/*` 端點均須認證，支援 `Authorization: Bearer <ADMIN_PASSWORD>`（供指令碼與 GHA 使用）或登入後簽發的 30 天 HttpOnly `atk_session` cookie（`SameSite=Strict; Path=/api`）；`/api/codex/*` 另接受 `Bearer <代理轉發金鑰>`（codex-proxy 本機代理用，與 `/proxy/*` 同一把）。更換 `ADMIN_PASSWORD` 或調升 `_worker.js` 中的 `SESSION_VERSION` 會使所有已簽發 cookie 失效。

> 登入後直接在網址列存取 `https://<站台網域>/api/results?fp=...` 可檢視原始 JSON；若從外部頁面跳轉過來被攔截 401，重新整理頁面即可。

| Secret / 設定項                         | 存放位置                     | 說明                                         |
| --------------------------------------- | ---------------------------- | -------------------------------------------- |
| `ADMIN_PASSWORD`                        | Cloudflare Pages + GHA       | 管理門禁密碼與 session cookie 簽章金鑰       |
| `STORAGE_BACKEND`                       | Cloudflare Pages             | `d1`（預設）或 `kv`                          |
| `DB` / `KV_STORE`                       | Cloudflare Pages 繫結        | D1 資料庫繫結（預設）與 KV 名稱空間繫結      |
| `PAGES_URL`                             | 僅 GitHub Actions            | GHA 啟動與結束時請求站台讀寫設定、狀態與結果 |
| 轉發密碼 / 重試門檻 / Webhook / GHA URL | D1 或 KV（前端「設定」填入） | 用途見第 3 節；無需設為環境變數              |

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

- 修改點入口：Worker 後端 `src/*.ts`；前端介面 `frontend/*.tsx` 與 `public/` 樣式；各檔案的職責對照見 [docs/architecture.md](./docs/architecture.md) 第 2.2 節。
