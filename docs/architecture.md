# 專案架構與整體流程說明

> 最後更新：2026-12-07
> 維護狀態：持續維護

## 導讀

本文件為**第一次接觸本專案**的讀者而寫，依「定位 → 目錄職責 → 整體流程 → 儲存設計 → API 端點 → 轉發核心 → 跨端維運」順序由上而下閱讀。

- 部署與操作步驟見 [README.md](../README.md)；各項設計的**取捨理由、實作陷阱與承受代價**見 [decision.md](./decision.md)，本文只描述「怎麼運作」。
- 文中所有流程圖**僅使用畫面／服務上看得到的名稱與實際動作**作為名詞，不使用任何函式、變數、資料庫欄位或程式碼識別符；名詞對應的實作檔案見 [2.2 檔案職責速查](#22-檔案職責速查)。

---

## 一、專案定位

這是一個架構在 **Cloudflare Pages** 與 **GitHub Actions** 上的**多供應商 API 金鑰檢測、直連輪詢轉發與完整請求日誌平台**，三大能力：

- **日常巡檢**：每日排程（或手動觸發／本機執行）直接向各供應商 `api_base` 傳送純非串流併發測試「每把金鑰 × 每個模型」，彙整可用金鑰、模型健康度、耗時與思考能力，依供應商指紋自動對帳失效清單並傳送 Discord 通知。
- **對外直連轉發與請求紀錄**：填上轉發別名後，外部軟體與「代理轉發」手動測試即可直接連線供應商 `api_base`（不經 Cloudflare AI Gateway）；Worker 以記憶體快照輪詢挑選未禁用金鑰、秒級更新「最近使用」，並在背景重組 SSE 串流寫入 D1 請求紀錄。
- **Codex 帳號整合**（D1 限定）：以 `codex_accounts` 為唯一帳號與 Token 帳本，GHA 每日巡檢額度與保活，搭配零依賴本機代理 `codex-proxy/` 對外提供 `http://127.0.0.1:<port>/v1/responses`（完整設計見 [codex-integration-plan.md](./codex-integration-plan.md)）。

---

## 二、目錄結構與檔案職責

### 2.1 目錄總覽

```text
api-test/
├── .github/workflows/       # 每日定時與手動巡檢工作流
├── shared/                  # 前後端共用資料模型與純函式
├── frontend/                # Preact TSX 前端
├── src/                     # Worker 邊緣閘道原始碼
├── public/                  # Pages 靜態管理介面 ＋ 邊緣後端閘道
├── scripts/                 # 建置與語法檢核指令碼
├── tests/                   # 全離線回歸測試（Node + Python）
├── codex-proxy/             # 本機 Codex 多帳號合併代理
├── docs/                    # 架構說明、決策紀錄與規劃文件
└── 根目錄：async_test_keys.py、codex_check.py 與 package.json、requirements.txt 等指令入口
```

> [!NOTE]
> 本機開發或執行時還會出現已列入 `.gitignore`、不進版控的項目：`.dev.vars`（Wrangler 本機金鑰）、`.wrangler/`（Wrangler 本機模擬 KV 與 D1 SQLite 狀態）、`node_modules/`、`__pycache__/`、`valid_keys/`（單機測試模式讀取的金鑰目錄）、`public/_worker.js` 與 `public/dist/`（建置產物）、`checkpoint.json` 與 `async_test_results.json`。

### 2.2 檔案職責速查

| 檔案 | 職責 |
|---|---|
| **shared/** | |
| `types.ts` | 前後端共用資料模型（`ProviderConfig`、`AppSettings`、`DeadKeyRecord` 等），為 Worker 與 Preact 提供單一可信型別定義 |
| `utils.ts` | 共用純函式：金鑰遮罩 `maskKey()`、`sha256Hex()`、供應商指紋 `providerFingerprint()` |
| **frontend/** | |
| `main.tsx` | Preact 應用入口與全域狀態管理（登入、分頁切換、主題） |
| `api.ts` | 型別化 API 客戶端（封裝 `/api/*` 呼叫） |
| `components/ConfigTab.tsx` | 「來源管理」分頁與 `SettingsDialog`：供應商卡片管理與設定彈窗 |
| `components/ResultsTab.tsx` | 「測試結果」分頁：`⏳ 執行中` 提示、立即執行外連、模型耗時排序、錯誤分組詳情 |
| `components/DeadKeysTab.tsx` | 「失效金鑰」分頁：四條件常駐篩選的唯讀清單 |
| `components/ProxyTab.tsx` | 「代理轉發」分頁：秒級「最近使用」、探測模型、批次測試、禁用／恢復 |
| `components/LogsTab.tsx` | 「請求紀錄」分頁：篩選、分頁與詳情彈窗 |
| `components/CodexTab.tsx` | Codex 帳號模式下的來源管理與測試結果卡片 |
| `components/EditorDialog.tsx` | 供應商編輯彈窗（含金鑰搜尋、排序、匯出與刪除確認） |
| 其他元件 | `Dialog`（原生 `<dialog>`）、`Tooltip`、`CopyButton`（統一複製回饋）、`CustomSelect`、`StepperPagination`、`SampleModal` 等 |
| **src/** | |
| `index.ts` | Worker 入口：Hono 路由、全域安全標頭（CSP 等）、靜態資源回退 |
| `auth.ts` | Cookie／Bearer 認證與管理員驗證（無狀態 HMAC session） |
| `settings.ts` | 供應商與全域設定的規格驗證（`api_base`、別名、測試路徑、上限） |
| `settings-handlers.ts` | `app_settings` 原子寫入：樂觀鎖、D1 `db.batch()` 同步 `key_state`、清理已刪卡片結果 |
| `storage.ts` | D1／KV 儲存層抽象（`store` 模擬 KV 四操作，含 `codex_accounts` 表） |
| `results.ts` | 測試結果儲存與失效金鑰對帳（`invalid_since` 沿用與重建） |
| `run-status.ts` | 全域 `⏳ 執行中` 狀態追蹤（90 分鐘惰性過期） |
| `dead-keys.ts` | 失效金鑰唯讀檢視（由 `results:{fp}` 即時衍生，不另存） |
| `proxy.ts` | 直連輪詢轉發核心：游標選金鑰、標頭淨化、`redirect: "manual"`、換金鑰重試 |
| `proxy-state.ts` | 記憶體快照生命週期（Soft/Hard TTL）、游標輪轉與抗競態帳本合併 |
| `proxy-handlers.ts` | 轉發管理端點：狀態查詢、探測、批次提交、禁用、恢復、測試模型儲存 |
| `proxy-logs.ts` | 基於 eventsource-parser 的 SSE 重組、去敏與請求紀錄查詢 |
| `schemas.ts` | Zod 請求資料驗證綱要 |
| `codex.ts` | Codex 上游常數、JWT claims、CPA JSON 與 token 更新純邏輯 |
| `codex-handlers.ts` | Codex 帳號管理 API（D1 限定：集中更新、狀態回寫、日誌上報） |
| **public/** | |
| `index.html` | 前端頁面入口（頂部管理分頁導覽；平板與手機 `<= 1024px` 切換右側抽屜選單） |
| `boot.js` | 首次繪製前的主題與登入提示預載（CSP 防閃爍，獨立於 bundle） |
| `mock.json` | `?mock` 離線展示模式的範例資料 |
| `404.html` | 未匹配靜態路徑錯誤頁 |
| `style*.css` | 模組化樣式檔 |
| `_worker.js`、`dist/bundle.js` | esbuild 建置產物（不入庫） |
| **根目錄與其他** | |
| `async_test_keys.py` | 併發測試引擎：KV×M 任務展開、非串流探測、`invalid_groups` 整合、上傳與本機斷點續跑 |
| `codex_check.py` | Codex 巡檢：查額度 → 保活 → 回寫面板，token 更新交由雲端集中執行 |
| `.github/workflows/main.yml` | 每日 UTC 00:00（及手動觸發）統一執行兩支巡檢指令碼並傳送 Discord 通知 |
| `scripts/build*.mjs` | esbuild 前後端打包；`check-syntax.mjs` 語法檢核 |
| `tests/` | `worker.test.mjs` 與 `frontend.test.mjs`（Node）＋ Python 測試套件，全離線 |
| `codex-proxy/` | 本機代理：`proxy.py`（轉發＋故障轉移）、`accounts.py`、`oauth.py`（PKCE 登入）、`hub.py`、`gui.py`＋`main.py`（Tkinter 視窗）、`launcher.cs`（隱形啟動器） |

### 2.3 建置與部署形態

- `src/index.ts` 經 `scripts/build-worker.mjs` 打包為 `public/_worker.js`（邊緣閘道）；`frontend/main.tsx` 經 `build-frontend.mjs` 打包為 `public/dist/bundle.js`；兩者皆由 `npm run build` 統籌（CSP 規範見 7.4）。
- 測試引擎 `async_test_keys.py` 亦可脫離雲端，改讀 `valid_keys/` 本機金鑰與模型文字檔單機執行。

---

## 三、整體流程圖

> [!IMPORTANT]
> 流程圖僅使用畫面／服務上看得到的名稱與實際動作作為名詞；由上往下閱讀即可掌握跨端互動全貌。

```mermaid
flowchart TD
    subgraph S1["一、網頁入口與管理背景"]
        N1["開啟管理背景網頁"]
        N2["邊緣閘道附加安全標頭並回傳靜態網頁"]
        N3["套用深淺色主題並判斷顯示模式"]
        N4["載入內建範例資料並跳過密碼驗證"]
        N5["在登入畫面輸入管理密碼"]
        N6["驗證管理密碼並核發瀏覽器登入憑證"]
        N7["管理背景主畫面（頂部分頁與右上角全域設定／主題／登出）"]
        N8["來源管理分頁：卡片管理（禁止重複型別與網址、限定加密網址）、批次啟停與編輯器輔助工具"]
        N9["設定彈窗：儲存自動排程、通知網址、代理密碼與重試門檻"]
        N10["以單一原子批次更新後端設定、同步金鑰帳本，並連帶清理已刪卡片的結果與失效金鑰"]

        N1 --> N2 --> N3
        N3 -->|離線範例展示模式| N4 --> N7
        N3 -->|未登入或憑證失效| N5 --> N6 --> N7
        N3 -->|持有有效登入憑證| N7
        N7 --> N8
        N7 --> N9
        N8 -->|儲存供應商清單| N10
        N9 -->|儲存全域與轉發設定| N10
    end

    subgraph S2["二、每日批次檢測與自動對帳"]
        N11["GitHub 每日定時或從測試結果頁手動觸發巡檢"]
        N12["標記全域執行中狀態，並向背景讀取啟用中的供應商清單"]
        N13["單機測試模式改讀本機金鑰與模型文字檔"]
        N14["展開金鑰乘以模型任務並續跑本機中斷進度（單把金鑰測兩輪）"]
        N15["並發非串流探測：嚴格以 HTTP 2xx 含內容判通，僅 HTTP 401 熔斷跳過"]
        N16["若單機手動 Ctrl+C 中斷則即時存進本機暫存進度檔"]
        N17["交叉驗證有效金鑰與健康模型、核對算數答案並頭尾裁切樣本"]
        N18["輸出本機報告並逐家上傳最終測試結果至管理背景"]
        N19["儲存報告、依供應商指紋雙向對帳失效金鑰清單並恢復有效金鑰的轉發狀態"]
        N20["無論成功或異常皆清除全域執行中狀態並傳送 Discord 完成／失敗通知"]

        N11 --> N12 --> N14
        N13 --> N14
        N14 --> N15 --> N17 --> N18
        N15 -.->|本機 Ctrl+C 中斷| N16
        N18 -->|線上巡檢模式| N19 --> N20
    end

    subgraph S3["三、背景結果檢視與失效金鑰維護"]
        N21["測試結果分頁：全域執行中提示、立即執行外連、模型耗時排序、樣本與分組錯誤詳情"]
        N22["失效金鑰分頁：四條件常駐篩選（供應商／狀態碼／Key 搜尋／時間早於）（唯讀，由測試結果即時衍生）"]
    end

    subgraph S4["四、對外直連輪詢轉發、即時帳本與請求紀錄"]
        N23["外部呼叫軟體攜帶獨立轉發密碼傳送請求"]
        N24["確認專責資料庫、從記憶體快照驗證轉發密碼並依別名查詢供應商"]
        N25["於記憶體快照依游標挑選未禁用金鑰並即時更新使用時間與狀態序號"]
        N26["淨化標頭、替換供應商認證、合併自訂參數並阻擋重新導向"]
        N27["直接連線至供應商上游網址"]
        N28["上游成功回應：原樣分流串流或回傳結果，背景重組串流並批次寫入帳本與請求紀錄"]
        N29["上游非成功回應或連線失敗：記憶體累加連續失敗次數並於達門檻後禁用"]
        N30["排除本次已試金鑰後換下一把重試（最多三次）"]
        N31["回傳最後一次上游錯誤或無可用金鑰訊息，並背景逐筆寫入每次嘗試的帳本與請求紀錄"]
        N32["輪詢轉發分頁：秒級即時跳動最近使用、平行儲存模型、並發探測單次批次提交、禁用與恢復"]
        N36["請求紀錄分頁：多條件篩選（含時間早於）、分頁瀏覽、複製金鑰、檢視請求格式／上游網址／User Agent 及去敏請求／回應內容"]

        N23 --> N24 --> N25 --> N26 --> N27
        N27 -->|上游正常回應| N28
        N27 -->|非正常回應或連線異常| N29 --> N30
        N30 -->|仍有次數與可用金鑰| N25
        N30 -->|次數用盡或無可用金鑰| N31
    end

    subgraph S5["五、模型前置篩選與離線品質把關"]
        N34["本機模型篩選流水線：查上架日過濾舊模型、聊天實測並抽出逗號名單"]
        N35["離線語法檢查與自動化回歸測試：模擬雙儲存與本機上游驗證合約"]
    end

    N10 -->|提供巡檢名單與參數| N12
    N10 -->|同步別名、密碼與金鑰帳本並更新記憶體快照| N24
    N7 --> N21
    N21 -->|點選立即執行按鈕| N11
    N7 --> N22
    N7 --> N32
    N7 --> N36
    N12 -->|呈現全域「⏳ 執行中」徽章| N21
    N19 -->|提供最新報告與恢復狀態| N21
    N20 -->|清除「⏳ 執行中」徽章| N21
    N19 -->|即時衍生（不另存）| N22
    N19 -->|自動解除轉發禁用狀態| N32
    N25 -.->|透過狀態序號即時連動最近使用秒數| N32
    N28 -.->|寫入並自動裁切保留最新紀錄| N36
    N31 -.->|每次嘗試獨立寫入一筆紀錄| N36
    N29 -.->|失敗計數與已失效標籤連動| N32
    N32 -->|探測直連上游並單次批次寫回結果| N27
    N32 -->|點選恢復或恢復所有金鑰按鈕解除禁用| N25
    N34 -.->|將整理後模型名單貼入| N8
```

---

## 四、資料儲存設計

### 4.1 供應商指紋（Fingerprint）

前後端與 Python 指令碼**不在資料內容裡儲存指紋**，需要索引時三方以相同規則現場計算，確保「同一家供應商」在網頁、指令碼與 D1 帳本之間永遠對得上。輸入為：

```json
{"api_base":"https://api.openai.com","provider_type":"openai"}
```

計算規則：

1. `api_base` 去除前後空白與尾端所有 `/`。
2. 只保留 `api_base` 與 `provider_type` 兩個欄位，**鍵名順序固定**（`api_base` 在前）。
3. 轉成**無空白緊湊 JSON**（Python 端須指定 `separators=(",", ":")`，與 `JSON.stringify()` 位元組一致）。
4. 對該 UTF-8 字串做 **SHA-256**，輸出 64 字元小寫十六進位雜湊即 `fp`。

要點：

- **刻意排除 `keys`／`models`／`alias`／`extra_body`**：增減金鑰或模型不會改變 `fp`，歷史結果（`results:{fp}`）與轉發累計狀態（`key_state.fp`）得以延續；只有改 `api_base`／`provider_type` 或刪除供應商才產生新 `fp`，舊 `fp` 的 `results:{fp}`、`proxy_test_models[fp]` 與 `key_state` 列會於 `POST /api/settings` 存檔時原子清除。
### 4.2 KV 與 D1 雙後端

環境變數 `STORAGE_BACKEND`（未設定預設 `d1`，只接受 `d1` 或 `kv`）決定後端儲存方式：

- **KV 模式（`KV_STORE`）**：直接存放 `app_settings`、`test_run_status`、`results:{fp}` 三種 JSON 鍵。KV 具最終一致性且免費上限每日 1,000 次寫入，不建轉發帳本與日誌（`/proxy/*` 與 `/api/proxy/*` 回 `503`）。
- **D1 模式（`DB`，預設）**：第一次請求時以單一 `db.batch()` 自動建出四張表：
  1. **`store`**（`k TEXT PRIMARY KEY, v TEXT NOT NULL`）：存放上述 3 種 JSON 鍵，並額外以獨立鍵 `proxy_test_models` 存放轉發測試模型對照表（拆鍵理由見 [decision.md](./decision.md) 7.4）。`store` 模擬 KV 的四個操作，讓兩種模式共用 100% 設定／結果邏輯。
  2. **`key_state`**：每把轉發金鑰一列的狀態帳本（見 6.1）。
  3. **`proxy_logs`**：外部 `/proxy/{alias}/...` 與本機 `codex-proxy` 上報的請求紀錄（見 6.3）。
  4. **`codex_accounts`**：Codex 帳號憑證、兩層狀態（`enabled`／`proxy_disabled`）、`fail_count`、`last_used_at`、`refreshing_until` 原子租約與每日巡檢額度快照。

「為什麼設定／結果用整包 JSON、唯 `key_state` 獨立成 SQL 表」的取捨理由見 [decision.md](./decision.md) 6.1。

### 4.3 鍵值與資料表總覽

| 鍵名／資料表 | 寫入與讀取端 | 結構／欄位 |
|---|---|---|
| `app_settings`（JSON） | **寫**：前端「來源管理」「設定」「代理轉發」（Codex 本機連接埠）<br>**讀**：前端、Python 指令碼、GHA 通知、轉發快照、失效金鑰對帳 | `{ providers, github_url, discord_webhook_url, proxy_password, proxy_fail_threshold, proxy_max_retries, codex_local_port, codex_test_model, version }`。每個 `provider` 含 `enabled`、`provider_type`、`api_base`（限 `https://` 或本機 loopback）、`test_path`（`openai`/`anthropic` 必填）、`keys`（`\n` 分隔）、`models`（`\n` 分隔）、`extra_body`、`custom_headers`（`[{key, value}]`）、`max_concurrency` 與選填 `alias`（禁止保留名 `codex`）。舊欄位（`ai_gateway_*`、`proxy_upstream_timeout_ms`）的剝除與清除行為見 API 端點表。 |
| `proxy_test_models`（JSON） | **寫**：「代理轉發」按下測試時平行寫入<br>**讀**：轉發快照 | `{ [fp]: model }`。 |
| `test_run_status`（JSON） | **寫**：GHA 啟動與 `async_test_keys.py` 單獨執行時<br>**刪**：指令碼 `finally`、GHA `if: always()`（90 分鐘過期保底見 4.4）<br>**讀**：前端「測試結果」（API Key 與 Codex 模式共用） | `{ started_at }`（單一全域旗標）。本機單獨中斷才另在工作目錄產出 `checkpoint.json`。 |
| `results:{fp}`（JSON） | **寫**：`async_test_keys.py` 上傳（後端補 `uploaded_at`）<br>**讀**：前端「測試結果」與「失效金鑰」（`GET /api/dead-keys` 由 `invalid_groups` 即時衍生） | `{ provider_type, api_base, uploaded_at, invalid_since: { [api_key]: 首次失效日 ISO }, valid_keys, invalid_groups: [{ error_code, error_reason, error_detail, api_keys }], proven_working_models, failed_models, model_performance: { [model]: { sample_count, content_ever_seen, has_thinking_ratio, avg_total, timeout_count, total_tested, timeout_rate, answer_verified, sample } } }` |
| `key_state`（D1 表） | **寫**：設定同步、轉發背景批次、每日有效恢復、手動測試／批次提交／禁用／恢復<br>**讀**：快照載入與增量更新、「代理轉發」頁面 | `id`（主鍵）、`fp`、`api_key`、`last_used_at`（毫秒時間戳）、`fail_count`（預設 0）、`disabled`（0/1）、`updated_at`；`UNIQUE (fp, api_key)`。 |
| `codex_accounts`（D1 表） | **寫**：前端匯入／啟停／刪除／禁用／恢復、本機 OAuth 上傳、雲端集中更新、GHA 巡檢回寫、本機代理日誌節流寫回<br>**讀**：前端各分頁、GHA 與本機 `sync` | `id`、`email`、`account_id`、`plan_type`、`id_token`、`access_token`、`refresh_token`、`expires_at`、`enabled`、`proxy_disabled`、`fail_count`、`last_used_at`、`refreshing_until`、`usage_json`、`usage_error`、`last_run_json`、`updated_at`。 |
| `proxy_logs`（D1 表） | **寫**：`/proxy/{alias}/...` 背景 `ctx.waitUntil` 與本機 `codex-proxy` 上報（紀錄範圍與定額清理見 6.3）<br>**讀**：「請求紀錄」頁面 | `id`（`INTEGER PRIMARY KEY`，無次要索引）、`ts`、`alias`、`provider_type`、`method`、`path`、`model`、`stream`、`status`、`ttfb_ms`、`duration_ms`、`key_id`、`api_key`（Codex 存帳號標籤）、`colo`、`client_ip`、`user_agent`、`error`、`req_body`、`res_body`。 |

### 4.4 全域「⏳ 執行中」與 90 分鐘自動過期

```mermaid
flowchart TD
    G_START["巡檢啟動（Python 指令碼開始）"] --> G_POST["寫入全域執行中狀態與目前時間"]
    G_OPEN["使用者開啟測試結果分頁"] --> G_GET["向背景查詢全域執行中狀態"]
    G_GET --> HAS_FLAG{"是否存在執行中紀錄？"}
    HAS_FLAG -->|不存在| HIDE_BADGE["隱藏「⏳ 執行中」徽章"]
    HAS_FLAG -->|存在| CHK_AGE{"距開始時間是否已超過 90 分鐘？"}
    CHK_AGE -->|未超過 90 分鐘| SHOW_BADGE["於「測試結果」標題旁顯示「⏳ 執行中」"]
    CHK_AGE -->|已超過 90 分鐘（異常卡死保底）| DEL_STALE["請求當下順手刪除殘留狀態紀錄"] --> HIDE_BADGE
    G_START --> G_RUN["執行各供應商巡檢"]
    G_RUN --> G_FINALLY["指令碼結束（含例外／中斷）＋ GitHub Actions 無論成功失敗皆清除全域狀態"]
    G_FINALLY --> HIDE_BADGE
```

---

## 五、API 端點一覽

所有 `/api/*` 均需管理認證（瀏覽器 session 或 `ADMIN_PASSWORD` Bearer，操作說明見 [README.md](../README.md)、機制取捨見 [decision.md](./decision.md) 八）；`/proxy/{alias}/...` 使用「設定」中的獨立轉發密碼。

| 端點 | 誰呼叫 ／ 何時觸發 | 認證方式 | 實際功能與副作用 |
|---|---|---|---|
| `POST /api/login` | 瀏覽器登入遮罩按「登入」 | 明文 `ADMIN_PASSWORD`（Body） | 驗證密碼並簽發 30 天 `atk_session` HttpOnly Cookie（`SameSite=Strict; Path=/api`）。 |
| `POST /api/logout` | 瀏覽器點頂部「登出」 | 無（清除 Cookie） | 回傳 `Max-Age=0` 的 `Set-Cookie` 讓瀏覽器清除憑證。 |
| `GET /api/settings` | 網頁載入啟動驗證、切換分頁初始化、`async_test_keys.py` 啟動、GHA 通知步驟 | 管理認證 | 讀取 `app_settings`（含 `providers`、轉發設定、`version`，主動剝除殘留之舊 `ai_gateway_*`）。 |
| `POST /api/settings` | 僅前端四種操作：「設定」儲存、供應商新增／編輯儲存、刪除確認、批次啟用／停用 | 管理認證（＋選填 `version` 樂觀鎖） | 驗證供應商規格（`api_base`、別名、測試路徑、1～999 把 Key、1～999 個模型、無重複 `(provider_type, api_base)`、轉發密碼不撞 `ADMIN_PASSWORD`）；以 D1 `db.batch()` 原子寫入、刪除已移除卡片的 `results:{fp}` 與 `proxy_test_models[fp]`、精準同步 `key_state` 列。 |
| `GET /api/results?fp=...` | 「測試結果」分頁為每家供應商平行拉取 | 管理認證 | 讀取 `results:{fp}` 回傳最新報告（含明文 Key 供複製）。 |
| `POST /api/results` | `async_test_keys.py` 測完單一供應商時上傳 | 管理認證 | ① 寫入 `results:{fp}`（補 `uploaded_at`）；② D1 模式下將 `valid_keys` 在 `key_state` 解除禁用並歸零失敗次數。 |
| `GET /api/run-status` | 「測試結果」分頁平行查詢 | 管理認證 | 讀取全域 `test_run_status`（殘留紀錄的 90 分鐘過期保底見 4.4）。 |
| `POST /api/run-status` | `async_test_keys.py` 開始執行排程時 | 管理認證 | 寫入 `{ started_at }` 標記全域「⏳ 執行中」。 |
| `DELETE /api/run-status` | `async_test_keys.py` `finally` ＋ GHA `if: always()` | 管理認證 | 清除全域 `test_run_status`。 |
| `GET /api/dead-keys` | 切換至「失效金鑰」分頁 | 管理認證 | 讀 `app_settings` 與各卡片 `results:{fp}`，把仍在設定內的失敗 Key 即時攤平成唯讀清單（`id` 為 `fp:api_key`）；不存任何資料。 |
| `GET /api/proxy/state` | 切換至「代理轉發」分頁，停留期間每 5 秒帶 `?since_seq=` 輕量同步 | 管理認證（限 D1） | 從記憶體快照回傳 `state_seq` 與已設 `alias` 供應商的遮罩金鑰帳本（`state_seq` 涵蓋 `codex_accounts` 異動）；`since_seq` 未變則零 D1 查詢直接回 `{ unchanged: true }`。 |
| `POST /api/proxy/test-model` | 「代理轉發」按下測試且模型變更時平行呼叫 | 管理認證（限 D1） | 獨立寫入 `proxy_test_models[fp]` 並同步快照，不遞增 `app_settings.version`。 |
| `POST /api/proxy/test` | 單張金鑰點「測試」，或批次併發探測（帶 `defer_write: true`） | 管理認證（限 D1） | 向供應商 `api_base` 發一筆非串流探測（`"only reply 1."`、上限 8 token ＋ `extra_body`，`redirect: "manual"`）；單卡當場更新帳本（成功立即歸零解禁），批次模式不寫 D1 留待 `test-commit` 提交；皆不寫入 `proxy_logs` 與 `last_used_at`。 |
| `POST /api/proxy/test-commit` | 批次測試全部探測完成後呼叫一次 | 管理認證（限 D1） | 以單一 `db.batch()`（按 90 參數分塊 `IN (...)`）一次提交整批的成功解禁與失敗累加，同步快照與 `state_seq`。 |
| `POST /api/proxy/recover` | 單把點「恢復」（`{ fp, id }`）或「恢復所有金鑰」（`{ fp, all: true }`） | 管理認證（限 D1） | 將指定列（或該供應商所有 `disabled = 1` 列）清為 `disabled = 0, fail_count = 0`，即時同步快照。 |
| `POST /api/proxy/disable` | 單把點「禁用」（`{ fp, id }`） | 管理認證（限 D1） | 將指定列設為 `disabled = 1`（保留既有 `fail_count`），即時同步快照。 |
| `GET /api/proxy/logs` | 切換／篩選「請求紀錄」，或點選單筆詳情／按需複製歷史金鑰（`?id=`）；換頁為純客戶端操作 | 管理認證（限 D1） | 列表模式 API Key 僅回遮罩 `key_masked`，Codex 直接顯示帳號 Email；`?id=` 模式主鍵直查完整去敏內容、`upstream_url`、`user_agent`、`client_ip` 與明文 `api_key`。 |
| `/api/codex/*` | 前端 Codex 分頁、GHA `codex_check.py` 與本機 `codex-proxy/` | 管理認證（限 D1） | 帳號清單／啟停／刪除／匯入匯出、禁用與恢復、集中更新（20 秒 `refreshing_until` 原子租約）、`sync`、`oauth`、`status` 與 `logs`（60 秒節流更新 `last_used_at` 並推進 `state_seq`）；完整契約見 [codex-integration-plan.md](./codex-integration-plan.md) 第 6.2 節。 |
| `* /proxy/{alias}/...` | 外部呼叫軟體送出 AI 請求 | `proxy_password`（`Bearer` / `x-api-key` / `x-goog-api-key`） | 對外轉發管線：驗密與選金鑰 → 標頭淨化直連上游 → 非 2xx 換金鑰重試 → 串流直通並背景寫入帳本與請求紀錄（完整機制見第六節）。 |

---

## 六、輪詢轉發核心

### 6.1 D1 帳本與記憶體快照

```mermaid
flowchart TD
    subgraph D1["Cloudflare D1 資料庫內部結構"]
        DB_STORE["通用設定與報告儲存表（存放系統設定、獨立測試模型表、全域執行狀態、測試報告、失效金鑰清單）"]
        DB_LEDGER["金鑰狀態帳本（每把金鑰各一列：所屬供應商指紋、明文金鑰、最近使用時間、連續失敗次數、禁用旗標）"]
        DB_LOGS["請求紀錄表（時間、別名、路徑、模型、串流旗標、狀態碼、耗時、金鑰、邊緣節點、User Agent、去敏請求與重組回應本文）"]
    end

    subgraph SNAP["單一執行體記憶體快照"]
        MEM_SNAP["供應商設定、游標索引、金鑰即時狀態與遞增狀態序號（10 秒軟過期背景增量更新 ／ 60 秒硬過期同步更新）"]
    end

    subgraph TRIGGERS["四個寫入與更新來源"]
        T1["在來源管理儲存供應商或金鑰變動（單一原子批次）"]
        T2["每日巡檢上傳最終測試結果"]
        T3["在輪詢轉發點選單卡／批次測試、禁用或恢復"]
        T4["外部軟體發起輪詢轉發請求"]
    end

    T1 -->|原子批次寫入最新設定並清理消失卡片結果與失效金鑰| DB_STORE
    T1 -->|同步補齊新增金鑰列、移除已刪除金鑰列並使快照失效| DB_LEDGER
    T2 -->|寫入報告並依供應商指紋對帳失效清單| DB_STORE
    T2 -->|把本次測通的有效金鑰清除禁用與歸零失敗次數| DB_LEDGER
    DB_STORE <-->|冷啟動單批載入與背景增量對齊| MEM_SNAP
    DB_LEDGER <-->|抗競態合併與 60 秒節流寫回| MEM_SNAP

    T4 -->|步驟一：零同步查庫，由記憶體快照按游標挑出未禁用金鑰並更新最近使用與狀態序號| MEM_SNAP
    MEM_SNAP -->|步驟二：淨化標頭、替換認證並阻擋重新導向| SEND["步驟三：直接連線至供應商上游網址"]

    SEND -->|原樣分流串流或回傳結果，背景重組串流並以單次批次寫入帳本與請求紀錄（順帶裁切保留 9,990 筆）| DB_LEDGER
    SEND -->|背景單次批次寫入請求紀錄| DB_LOGS

    T3 -->|單把探測或並發批次探測後單次批次提交：同步更新記憶體快照與資料庫帳本| DB_LEDGER
```

**快取生命週期（熱路徑零同步 D1 查詢）**：

- **冷啟動**：以單次 `db.batch()` 一次讀取 `store`（`app_settings` ＋ `proxy_test_models`）與 `key_state` 全表建立快照；同時湧入的併發請求共用同一個 `inflight` Promise 去重。
- **10 秒內（Warm）**：完全不查 D1，直接在記憶體完成驗密與游標挑選。
- **10～60 秒（Soft TTL）**：請求當下零阻塞回傳快取快照，背景經 `ctx.waitUntil` 增量更新（僅拉 `updated_at >= keyStateSeen - 2000` 的異動列，2 秒重疊窗吸收時鐘微差）。
- **超過 60 秒（Hard TTL）**：同步等待更新完成後再服務。

**游標輪詢與抗競態**：

- 每個 `fp` 於快照初始化時隨機起始游標（分散多執行體落點），之後每次外部轉發挑中第 `idx` 把可用金鑰即推進至 `(idx + 1) % N`，天然均分流量，無需每筆請求執行同步 `UPDATE ... RETURNING`。
- 本機變更 `fail_count` 或 `disabled` 時記下 `localMutatedAt`；背景增量更新若讀到 `updated_at` 較舊的列，絕不倒退覆蓋本機最新禁用狀態。另以遞增 `epoch` 防止快照作廢期間的在途舊查詢回寫過期設定。
- `last_used_at` 於記憶體與 `state_seq` **每次轉發立即秒級更新**（前端「代理轉發」每秒跳動顯示 `1 秒前`～`59 秒前`），寫回 D1 則每把金鑰 **60 秒節流**（除非連帶失敗累加或歸零），兼顧 UI 即時感與免費版 D1 寫入配額。

### 6.2 直連上游安全防線

客戶端呼叫 `/proxy/{別名}` 後的子路徑與查詢字串會**原樣拼接**到 `api_base` 後方。例如 `alias: oai` 的 `POST https://<站台>/proxy/oai/v1/chat/completions` 直連 `https://api.openai.com/v1/chat/completions`；`google` 的串流查詢（`?alt=sse`）與 `anthropic` 的 `/v1/messages` 亦同。各型別「測試路徑」的設定對照見 [README.md](../README.md) 第 3 節。

三層防線：

1. **`api_base` 與路徑嚴格檢驗**：強制 `https://`（僅本機開發允許 `http://127.0.0.1`、`http://localhost`、`http://[::1]`），拒絕 userinfo、`?query`、`#fragment`、路徑穿越（`..`／`%2e`）、內網保留 IP 字面量，以及指向代理站台自身的網域（防遞迴扇出）；轉發子路徑與 `test_path` 同樣攔截路徑穿越。
2. **三層標頭淨化**：
   - 剝除危險／洩漏標頭：跳躍式標頭、Cloudflare 與代理來源 IP 標頭（`cf-connecting-ip`、`cf-ray`、`x-forwarded-for`、`x-real-ip` 等）、`location`、`Cookie`／`Set-Cookie`、所有 `cf-aig-*` 與呼叫端自身的認證標頭。
   - 換上協議認證標頭：依 `provider_type` 填入該把金鑰的正確認證（見 7.2 比對表）。
   - 套用 `custom_headers`：於協議認證之後設定，允許覆蓋預設認證或 `User-Agent`。
3. **強制 `redirect: "manual"`**：上游回傳 `301/302/307/308` 時絕不自動跟隨（避免 `Authorization` 被帶往第三方位址或內網），3xx 一律視為非 2xx 失敗換下一把金鑰；若最終回傳 3xx 給呼叫端亦剝除 `Location` 標頭。

### 6.3 請求紀錄與串流重組

- **紀錄範圍**：所有通過轉發密碼驗證且別名存在的 `/proxy/{alias}/...` 外部請求（每次換金鑰重試皆獨立一筆；含 `503 NO_KEYS`、主動切斷逾時 `499` 與連線失敗 `502`）；明確排除 `401` 密碼錯誤、`404` 未知別名、`400` 非法路徑、KV 模式 `503` 與管理員手動探測。
- **SSE 雙路分流**：上游回傳 `text/event-stream` 時以 `response.body.tee()` 一分為二——一路直接交還客戶端（零首位元組額外延遲），另一路於背景解析 OpenAI Chat、OpenAI Responses、Anthropic Messages 與 Google Gemini 四種事件格式（含跨封包 `\r\n` 正規化與累積長度軟上限），重組為 `{ content, thinking, tool_calls, finish_reason, usage }` 存入 `res_body`。
- **二進位與非串流保護**：音訊／圖片／影片／PDF 等二進位回應跳過 `tee()` 直接原樣串流、僅紀錄摘要；非 SSE 純文字回應以 2 MB 讀取上限防撐爆記憶體；非串流請求的 `ttfb_ms` 固定記 `null`（前端顯示 `-`）。
- **去敏與定額清理**：寫入前自動將超長 `data:...;base64,...`（≥256 字元）與 JSON `"data"`（≥512 字元）替換為 `<base64 omitted (...)>`，超過 65,536 字元保留頭尾各 32,768 字元；`error` 與 `res_body` 內的明文金鑰自動遮罩為 `maskKey()`。每次背景寫入將帳本更新與所有嘗試日誌合併為單一 `db.batch()`，每滿 50 筆順帶執行 `DELETE ... OFFSET 9990`；不建任何次要索引。

### 6.4 金鑰狀態轉換對照

| 觸發事件 | `last_used_at` | `fail_count` | `disabled` | 備註 |
|---|---|---|---|---|
| **外部轉發成功（2xx）** | 挑選當下即時更新記憶體與 `state_seq`（D1 60 秒節流寫回） | 未禁用且原本 > 0 則歸 0 | 維持原值（絕不覆蓋併發手動禁用） | 保護管理員飛行途中按下的手動禁用。 |
| **外部轉發失敗（非 2xx／3xx／異常）** | 挑選當下已推進 | + 1 | 累計達門檻（預設 3）時設 1 | 連續異常達門檻即隔離。 |
| **手動單把／批次測試失敗** | 不變 | + 1 | 累計達門檻時設 1 | 批次模式經 `defer_write` ＋ `test-commit` 單次落庫。 |
| **手動單把／批次測試成功（2xx）** | 不變 | 立即歸 0 | 立即解除為 0 | 測通即現場復原。 |
| **每日巡檢列入 `valid_keys`** | 不變 | 歸 0 | 解除為 0 | 完整測試通過後自動恢復並更新快照。 |
| **點選「恢復」／「恢復所有金鑰」** | 不變 | 歸 0 | 解除為 0 | 管理員手動立即恢復。 |

---

## 七、跨端一致性與維運

### 7.1 環境變數與資源繫結

環境變數、Secret 與 D1／KV 繫結的完整一覽見 [README.md〈認證與環境變數一覽〉](../README.md#認證與環境變數一覽)。本專案刻意**不使用任何 `PROXY_*`／`AI_GATEWAY_*` 環境變數**，轉發參數全部集中於前端「設定」中管理（理由見 [decision.md](./decision.md) 8.4）。

### 7.2 出站認證標頭比對（Python 巡檢端 vs Worker 轉發端）

| `provider_type` | `async_test_keys.py`（巡檢出站） | Worker（轉發出站） | Worker（對外部呼叫端入站驗證 `proxy_password`） |
|---|---|---|---|
| **openai** | `Authorization: Bearer <key>` | `Authorization: Bearer <key>` | 呼叫端可由 `Authorization: Bearer`、`x-api-key` 或 `x-goog-api-key` 任一標頭傳入 |
| **google** | `x-goog-api-key: <key>` | `x-goog-api-key: <key>` | 同上 |
| **anthropic** | `x-api-key: <key>`＋`anthropic-version` 標頭 | `x-api-key: <key>`＋`anthropic-version` 標頭 | 同上 |
| **自訂覆蓋** | 皆於建完上述標頭後套用 `custom_headers` | 同左 | 入站密碼比對不套用 `custom_headers` |

兩端出站標頭與 `custom_headers` 後置覆蓋完全對齊（差別僅在 Python 巡檢固定帶同一個偽裝 `User-Agent`，Worker 轉發預設透通呼叫端 `User-Agent`），分別跑在 GHA Python 與 Cloudflare Edge JavaScript，各司其職無功能重複。

### 7.3 測試引擎固定參數

| 參數 | 值 | 說明 |
|---|---|---|
| `MAX_CONCURRENCY` | 2 | 併發池上限（可被 provider 的 `max_concurrency` 覆蓋） |
| `TOTAL_TIMEOUT` | 20 秒 | 單筆探測逾時，主動切斷統一記 `499` |
| `MAX_OUTPUT_TOKENS` | 512 | 請求產生上限；連線例外記 `500` |
| `SAMPLE_MAX_LEN` | 2048 | 樣本字元上限（`content`／`thinking` 各自計算），頭尾各保留 1024 |
| `runs_per_pair` | 2 | 僅單金鑰供應商連跑兩輪，間隔 2.0 秒 |
| 成功判定 | HTTP `200..299` 且含正文／思考內容 | 其餘非 2xx 或異常皆為失敗 |
| 熔斷 | 僅 `HTTP 401` | 觸發後跳過該供應商後續任務，避免單模型權限誤殺整把金鑰 |

### 7.4 品質把關與前端共用慣例

- **離線品質保障**：`npm run check`（`tsc --noEmit` ＋ esbuild 打包與語法檢核）、`npm test`（Node 回歸與前端不變數測試）、`python -m unittest discover`（Python 測試）——以記憶體 SQLite、模擬 `aiohttp` 與本機 mock 伺服器驗證前後端合約與極限邊界，不請求真實金鑰。
- **嚴格 CSP 與安全標頭**：安全標頭全數於 Worker 出口統一附加；`script-src 'self'` 與 `style-src 'self'` 禁止任何行內指令碼與樣式（白名單例外與實作陷阱見 [decision.md](./decision.md) 9.2）。
- **前端共用慣例**：五個分頁所有複製動作共用統一圖示按鈕與 Toast 回饋（優先 Clipboard API，失敗自動退回隱藏 `textarea`）；金鑰遮罩桌機 `maskKey()`（左 6＋`*`＋後 3）、手機 `maskKeyMobile()`（左 6＋`*`＋後 1）；供應商一律顯示為「`別名 (格式)`」；彈窗全面採用原生 `<dialog>`。
