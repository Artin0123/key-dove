# 專案架構與整體流程說明

> 最後更新：2026-12-07
> 維護狀態：持續維護

本檔案專為**第一次接觸本專案**的讀者設計，採由上而下、從宏觀到細節的閱讀順序，全面拆解系統的資料夾分工、跨端運作流程，以及最核心的**「測試儲存邏輯」**、**「D1 帳本流向」**與**「輪詢轉發設計」**：

1. **一句話看懂專案**與**各資料夾內容功能**（精簡定位，不作冗餘逐檔流水帳）。
2. **整體程式碼流程圖**：**完全不使用任何函式或變數名稱**，只以畫面上／服務上看得到的名稱與功能實際動作作為名詞。
3. **功能名稱與流程圖名詞對照表**：把流程圖名詞對應回真實功能名稱與跨檔案協作位置。
4. **核心設計深潛**：補上 **D1 關鍵流程圖**、**雙向同步防護流程圖**、**`⏳ 執行中` 判定流程圖**，以及指紋格式、API 清單、JSON vs SQL 優缺點、記憶體快照游標輪詢、標頭淨化、SSE 串流重組日誌、環境變數盤點與各種邊界機制。

---

## 一句話看懂這個專案

這是一個架構在 **Cloudflare Pages** 與 **GitHub Actions** 上的**多供應商 API 金鑰檢測、直連輪詢轉發與完整請求日誌平台**：

- **日常巡檢**：在網頁背景維護各家 API 供應商的金鑰與模型清單，由每日自動排程（或「`測試結果`」頁手動觸發／本機執行）直接向各供應商 `api_base` 傳送純非串流請求並發測試「每把金鑰 × 每個模型」，彙整可用金鑰、可用模型、總耗時、思考能力與失敗原因，並依供應商指紋自動對帳失效清單與傳送 Discord 通知。
- **對外直連轉發與請求紀錄**：同一份供應商設定只要填上轉發別名，外部軟體與「`代理轉發`」手動測試即可直接向供應商 `api_base` 傳送請求（不再依賴 Cloudflare AI Gateway）。Worker 以單一執行體記憶體快照搭配游標輪流挑選未禁用金鑰、秒級即時更新「最近使用」，並透過 `response.body.tee()` 與背景 `ctx.waitUntil` 零首位元組阻塞重組 SSE 串流與寫入 D1 `proxy_logs`（保留最新 9,990 筆，供第五分頁「`請求紀錄`」檢索與排錯）。轉發期間遇錯會自動累計失敗次數、達門檻禁用並換下一把重試；待手動測試成功、人工按恢復或下次每日巡檢證實恢復後重新投入輪用。
- **Codex 帳號整合與本機多帳號代理（D1 限定）**：於標題列提供 `API Key` / `Codex 帳號` 切換器，以 D1 `codex_accounts` 為唯一帳號與 Token 帳本（雲端集中 Refresh ＋ 20 秒原子租約互斥），由 GHA 每日統一巡檢額度與保活（`codex_check.py`），並搭配零依賴本機視窗代理 `codex-proxy/` 對外提供 `http://127.0.0.1:<port>/v1/responses`（背景上報日誌至 `proxy_logs`，並與 API Key 共用 60 秒節流更新 `last_used_at` 與 `state_seq` 輪詢；詳見 [codex-integration-plan.md](./codex-integration-plan.md)）。

---

## 一、各資料夾的內容與功能

### 1.1 目錄結構總覽

```text
api-test/
├── .github/workflows/       # GitHub Actions 每日定時與手動巡檢工作流
├── shared/                  # 前後端共用 TypeScript 資料模型與工具 (types.ts, utils.ts)
├── frontend/                # 現代化 Preact TSX 前端元件與型別化 API 客戶端
├── src/                     # Worker 邊緣閘道 TypeScript 原始碼 (Hono + Zod + eventsource-parser)
├── public/                  # Cloudflare Pages 靜態管理介面 ＋ 邊緣後端閘道
├── scripts/                 # esbuild 建置指令碼 (build.mjs, build-worker.mjs, build-frontend.mjs) 與語法檢核
├── tests/                   # 全離線自動化回歸測試套件（Node + Python，含 codex-proxy mock 測試）
├── codex-proxy/             # 零依賴本機 Codex 多帳號合併代理（Tkinter 視窗 + /v1/responses 轉發）
├── docs/                    # 本架構檔案、設計決策紀錄 (ADR) 與規劃檔案
├── async_test_keys.py       # 核心多金鑰 × 多模型非同步並發檢測指令碼
├── codex_check.py           # Codex 帳號每日巡檢指令碼（GHA 用，零第三方依賴）
├── package.json / lock      # Node.js 開發預覽、語法檢查與測試指令入口
├── requirements.txt         # Python 相依套件清單（aiohttp 等）
├── README.md / AGENTS.md    # 部署維運手冊與協作規範
└── .env.example / .gitignore
```

> [!NOTE]
> 本機開發或執行指令碼時還會出現已列入 `.gitignore`、不進版控的專案：`.dev.vars`（Wrangler 本機金鑰）、`.wrangler/`（Wrangler 本機模擬 KV 與 D1 SQLite 狀態）、`node_modules/`、`__pycache__/`、`valid_keys/`（單機測試模式讀取的金鑰目錄）、`public/_worker.js` 與 `public/dist/`（建置產物）、`checkpoint.json` 與 `async_test_results.json`。

### 1.2 每個資料夾的職責定位

| 資料夾／位置 | 核心內容與實際功能 | 在系統中如何與其他區域連動 |
|---|---|---|
| **根目錄（`/`）** | 放置每日並發測試引擎 [async_test_keys.py](../async_test_keys.py)、Codex 巡檢指令碼 [codex_check.py](../codex_check.py)、Node/Python 設定與指令入口（[package.json](../package.json)、[requirements.txt](../requirements.txt)）及操作手冊（[README.md](../README.md)）。 | 測試引擎連線 `public/` 閘道讀取設定／帳號並回傳進度與結果；`async_test_keys.py` 亦可脫離雲端改讀 `valid_keys/` 單機執行。 |
| **`.github/workflows/`** | 放置自動化排程檔 [main.yml](../.github/workflows/main.yml)（每天 UTC 00:00 自動跑或手動觸發，最長 90 分鐘、禁止同時重疊多輪）。 | 標記全域執行中狀態後依序執行 `codex_check.py` 與 `async_test_keys.py`；結束時透過 `if: always()` 清除全域狀態並向 `public/` 閘道查詢 Discord Webhook 傳送單則完成／失敗通知。 |
| **`shared/`** | 前後端共用的資料契約（[types.ts](../shared/types.ts)）與無依賴純函式（[utils.ts](../shared/utils.ts) 如金鑰遮罩、SHA-256 指紋計算等）。 | 同時為 `src/`（Worker）與 `frontend/`（Preact）提供單一可信型別定義，徹底消除欄位拼寫不一致。 |
| **`frontend/`** | 現代化 Preact TSX 前端架構：包含 [main.tsx](../frontend/main.tsx)、型別化 API 客戶端 [api.ts](../frontend/api.ts)、以及原生 `<dialog>`、Popover 與 `CodexTab` 元件。 | 透過 `scripts/build-frontend.mjs` 以 `esbuild` 打包至 `public/dist/bundle.js`，100% 符合 CSP `script-src 'self'` 與 `style-src 'self'` 規範。 |
| **`src/`** | Worker 邊緣閘道純 TypeScript 模組：採用 `Hono` 框架、`zod` 與 `eventsource-parser`（含 `codex.ts`、`codex-handlers.ts`）。 | 透過 `scripts/build-worker.mjs` 以 `esbuild` 打包至 `public/_worker.js`，提供 Trie 高效路由、全域安全標頭、原子批次 D1 帳本、Codex 集中更新與記憶體快照游標輪詢。 |
| **`public/`** | 線上站台靜態資源目錄：包含靜態單頁入口（[index.html](../public/index.html)）、樣式檔（`style*.css`）、離線範例 [mock.json](../public/mock.json)、404 頁面與建置產物。 | 對瀏覽器提供 5 個管理分頁（`來源管理`、`測試結果`、`失效金鑰`、`代理轉發`、`請求紀錄`；平板與手機 `<= 1024px` 自動切換為右側抽屜選單）；對外部軟體提供 `/proxy/{別名}/...` 直連輪詢轉發。 |
| **`codex-proxy/`** | 零依賴本機 Codex 多帳號合併代理（純 Python 標準庫 Tkinter 視窗＋`ThreadingHTTPServer`＋4.5 KB C# 啟動器）。 | 連線雲端 `/api/codex/*` 同步帳號、集中更新 token、背景上報日誌並對本機提供 `http://127.0.0.1:<port>/v1/responses`。 |
| **`scripts/`** | 建置與語法檢查指令碼：[build.mjs](../scripts/build.mjs)（統籌前後端 esbuild 打包）、[build-worker.mjs](../scripts/build-worker.mjs)、[build-frontend.mjs](../scripts/build-frontend.mjs) 與 [check-syntax.mjs](../scripts/check-syntax.mjs)。 | 0.05 秒內完成前後端雙重打包與語法檢核。 |
| **`tests/`** | 放置全離線測試（[worker.test.mjs](../tests/worker.test.mjs) 與 [frontend.test.mjs](../tests/frontend.test.mjs) 透過 `npm test` 執行 111 項檢查；另有 Python 測試 `test_async_engine.py`、`test_codex_check.py`、`test_proxy.py`、`test_gui.py` 共 51 項）。 | 以記憶體 SQLite、模擬 `aiohttp` 與本機 mock 伺服器驗證前後端合約、Codex 流程、CSP 不變數與各項極限邊界。 |
| **`docs/`** | 放置本架構說明（[architecture.md](./architecture.md)）、架構決策紀錄（[decision-modernization.md](./decision-modernization.md)、[decision.md](./decision.md)）與擴充計畫。 | 紀錄各階段演進脈絡與設計約束。 |

---

## 二、整體程式碼流程圖

> [!IMPORTANT]
> 本檔案內**所有流程圖均僅使用畫面上／服務中看得到的名稱，以及功能本身的實際動作作為名詞**，完全不使用任何函式名稱、變數名稱、資料庫欄位、JSON 鍵名或程式碼識別符。由上往下閱讀即可掌握跨端互動全貌。

```mermaid
flowchart TD
    subgraph S1["一、網頁入口與管理背景"]
        N1["開啟管理背景網頁"]
        N2["邊緣閘道附加安全標頭並回傳靜態網頁"]
        N3["套用深淺色主題並判斷顯示模式"]
        N4["載入內建範例資料並跳過密碼驗證"]
        N5["在登入畫面輸入管理密碼"]
        N6["驗證管理密碼並核發瀏覽器登入憑證"]
        N7["管理背景主畫面（頂部五分頁與右上角全域設定／主題／登出）"]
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

## 三、功能名稱與流程圖名詞對照表

這張對照表將專案中的**真實功能名稱**與上方總流程圖裡的**名詞**一一對應，標出「哪幾個檔案一起完成這件事」：

| 流程分割槽 | 系統功能名稱 | 流程圖對應名詞 | 跨檔案負責位置 |
|---|---|---|---|
| 一、入口與背景 | 安全標頭輸出與靜態資源託管 | 邊緣閘道附加安全標頭並回傳靜態網頁 | [src/index.ts](../src/index.ts) ➔ `public/_worker.js`（Hono 路由統一加上 CSP 等標頭 ＋ 回傳 `public/` 靜態產物） |
| 一、入口與背景 | 首次繪製前主題與登入提示預載 | 套用深淺色主題並判斷顯示模式 | [public/boot.js](../public/boot.js)（防閃爍）＋ [frontend/main.tsx](../frontend/main.tsx)（啟動驗證） |
| 一、入口與背景 | `?mock` 離線展示模式 | 載入內建範例資料並跳過密碼驗證 | [frontend/api.ts](../frontend/api.ts) ＋ [public/mock.json](../public/mock.json) |
| 一、入口與背景 | 管理員登入介面與憑證核發 | 在登入畫面輸入管理密碼 ／ 驗證管理密碼並核發瀏覽器登入憑證 | [frontend/main.tsx](../frontend/main.tsx) ⇄ [src/auth.ts](../src/auth.ts)（無狀態 HMAC Cookie 與 Bearer） |
| 一、入口與背景 | 單頁導覽列、切換主題與登出 | 管理背景主畫面… | [frontend/main.tsx](../frontend/main.tsx) |
| 一、入口與背景 | 「`來源管理`」與「`設定`」彈窗管理 | `來源管理`分頁… ／ `設定`彈窗… | [frontend/components/ConfigTab.tsx](../frontend/components/ConfigTab.tsx) ＋ [SettingsDialog.tsx](../frontend/components/SettingsDialog.tsx) |
| 一、入口與背景 | `app_settings` 原子寫入與 D1 `db.batch()` 同步 | 以單一原子批次更新後端設定、同步金鑰帳本，並連帶清理已刪卡片的結果與失效金鑰 | [src/settings-handlers.ts](../src/settings-handlers.ts)（重複卡片阻擋、版本鎖、D1 原子批次寫入） |
| 二、批次檢測 | GitHub Actions 每日自動巡檢與 `if: always()` 清理通知 | GitHub 每日定時或…手動觸發巡檢 ／ 無論成功或異常皆清除全域執行中狀態並傳送 Discord…通知 | [.github/workflows/main.yml](../.github/workflows/main.yml) ⇄ [async_test_keys.py](../async_test_keys.py) ＆ [src/run-status.ts](../src/run-status.ts) |
| 二、批次檢測 | 全域執行中狀態 ＋ 讀取遠端設定或本機文字檔 | 標記全域執行中狀態，並向背景讀取啟用中的供應商清單 ／ 單機測試模式改讀… | [async_test_keys.py](../async_test_keys.py) ⇄ [src/run-status.ts](../src/run-status.ts) ＋ [src/settings.ts](../src/settings.ts) |
| 二、批次檢測 | 任務佇列、單把金鑰兩輪、非串流 `2xx` 判定與 `401` 熔斷 | 展開金鑰乘以模型任務… ／ 並發非串流探測… ／ 若單機手動 Ctrl+C 中斷則即時存進本機暫存進度檔 | [async_test_keys.py](../async_test_keys.py)（純非串流＋`Ctrl+C` 本機 `checkpoint.json`） |
| 二、批次檢測 | 交叉驗證、錯誤詳情去重與依指紋對帳恢復 | 交叉驗證… ／ 輸出本機報告並逐家上傳… ／ 儲存報告、依供應商指紋雙向對帳…並恢復有效金鑰 | [async_test_keys.py](../async_test_keys.py) ⇄ [src/results.ts](../src/results.ts)（`POST /api/results` 觸發連動） |
| 三、結果與維護 | 「`測試結果`」展示、「`立即執行 ↗`」、耗時排序與錯誤分組 | `測試結果`分頁：全域執行中提示、`立即執行`外連、模型耗時排序、樣本與分組錯誤詳情 | [frontend/components/ResultsTab.tsx](../frontend/components/ResultsTab.tsx)（正規化邏輯與 [shared/utils.ts](../shared/utils.ts) 同步） |
| 三、結果與維護 | 「`失效金鑰`」篩選（唯讀） | `失效金鑰`分頁：四條件常駐篩選（供應商／狀態碼／Key 搜尋／時間早於），純唯讀診斷清單，由後端即時衍生 | [frontend/components/DeadKeysTab.tsx](../frontend/components/DeadKeysTab.tsx) ⇄ [src/dead-keys.ts](../src/dead-keys.ts) |
| 四、輪詢轉發 | 外部呼叫軟體請求進入與記憶體快照驗證 | 外部呼叫軟體攜帶獨立轉發密碼傳送請求 ／ 確認專責資料庫、從記憶體快照驗證轉發密碼並依別名查詢供應商 | 外部軟體 ⇄ [src/proxy.ts](../src/proxy.ts) ＋ [src/proxy-state.ts](../src/proxy-state.ts) |
| 四、輪詢轉發 | 記憶體游標選金鑰、標頭淨化、`redirect: "manual"` 直連上游 | 於記憶體快照依游標挑選未禁用金鑰… ／ 淨化標頭…並阻擋重新導向 ／ 直接連線至供應商上游網址 | [src/proxy-state.ts](../src/proxy-state.ts) ＋ [src/proxy.js](../src/proxy.ts) |
| 四、輪詢轉發 | `tee()` 串流重組、非 2xx 換金鑰重試與背景批次寫入 | 上游成功回應…背景重組串流並批次寫入帳本與請求紀錄 ／ 上游非成功回應… ／ 回傳最後一次上游錯誤… | [src/proxy.ts](../src/proxy.ts) ＋ [src/proxy-logs.ts](../src/proxy-logs.ts) |
| 四、輪詢轉發 | 「`輪詢轉發`」秒級跳動顯示、平行存模型與批次單次提交 | `輪詢轉發`分頁：秒級即時跳動最近使用、平行儲存模型、並發探測單次批次提交、禁用與恢復 | [frontend/components/ProxyTab.tsx](../frontend/components/ProxyTab.tsx) ⇄ [src/proxy-handlers.ts](../src/proxy-handlers.ts) |
| 四、輪詢轉發 | 「`請求紀錄`」篩選分頁與詳情檢視 | `請求紀錄`分頁：多條件篩選（含時間早於）、分頁瀏覽、複製金鑰、檢視請求格式與上游網址及去敏請求／回應內容 | [frontend/components/LogsTab.tsx](../frontend/components/LogsTab.tsx) ⇄ [src/proxy-logs.ts](../src/proxy-logs.ts)（`GET /api/proxy/logs`） |
| 五、維運與輔助 | 語法檢核與全離線自動化測試 | 離線語法檢查與自動化回歸測試：模擬雙儲存與本機模擬上游驗證合約 | [package.json](../package.json) ＋ `tests/` 測試套件 |

---

## 四、核心設計深潛

### 4.1 測試與儲存邏輯全貌（指紋、雙儲存、API 清單、傳輸與執行中判定）

#### 一、供應商指紋（Fingerprint）的精確計算格式

前後端與 Python 指令碼**不在資料內容裡儲存指紋**，而是在需要索引時三方各自用相同規則現場算出，確保「同一家供應商」在網頁、測試指令碼、D1 帳本之間永遠對得上：

```json
{"api_base":"https://api.openai.com","provider_type":"openai"}
```

- **組成規則**：
  1. 先將 `api_base` 去除前後空白與尾端所有斜線 `/`（`https://api.openai.com/` → `https://api.openai.com`）。
  2. 只保留 `api_base` 與 `provider_type` 兩個欄位，且**鍵名順序固定為 `api_base` 在前、`provider_type` 在後**。
  3. 轉成**無空白緊湊 JSON 字串**（Python 端必須明確指定 `separators=(",", ":")`，才能和 JavaScript 的 `JSON.stringify()` 產出完全一致的位元組）。
  4. 對該 UTF-8 字串做 **SHA-256**，輸出 64 字元小寫十六進位雜湊值，即為 `fp`。
- **刻意排除 `keys` 與 `models` 的原因**：增減金鑰、增減模型、修改 `alias` 或 `extra_body` 都**不會改變 `fp`**，因此歷史測試結果（`results:{fp}`）與轉發累計狀態（`key_state.fp`）能無縫延續。只有修改 `api_base` 或 `provider_type`（或刪除該供應商）才會產生新 `fp`，舊 `fp` 殘留的測試結果（`results:{fp}`）、`proxy_test_models[fp]` 與 `key_state` 列會在 `POST /api/settings` 存檔時連同被原子清除。
- **不允許重複 `(provider_type, api_base)`**：前後端存檔皆直接拒絕相同 `(provider_type, api_base)` 的重複卡片（`400`），確保每張卡片的 `fp` 在全站嚴格 1 對 1 唯一對應，不再使用早期 `_uiKey`（`fp#0`）或「同主機聯集」變通。

---

#### 二、KV 與 D1 內容對比：為什麼除了轉發外都用整包 JSON？

環境變數 `STORAGE_BACKEND`（未設定預設為 `d1`，只接受 `d1` 或 `kv`）決定後端儲存方式：

- **KV 模式（`KV_STORE`）**：直接存放 `app_settings`、`test_run_status`、`results:{fp}` 這 3 種 JSON 鍵；由於 KV 具最終一致性且免費上限每日僅 1,000 次寫入，不建轉發帳本與日誌（`/proxy/*` 與 `/api/proxy/*` 回 `503`）。
- **D1 模式（`DB`）**：第一次請求時以單一 `db.batch()` 自動建出**四張資料表**：
  1. **`store` 表**（`k TEXT PRIMARY KEY, v TEXT NOT NULL`）：存放上述 3 種 JSON 鍵，並額外以獨立鍵 `proxy_test_models` 存放轉發測試模型對應表（避免改測試模型時遞增 `app_settings.version` 觸發設定樂觀鎖衝突）。
  2. **`key_state` 關聯表**：專門存放每把轉發金鑰的狀態列（見 4.2 節）。
  3. **`proxy_logs` 日誌表**：存放外部 `/proxy/{alias}/...` 與本機 `codex-proxy` 上報的請求／回應紀錄（見 4.2 節）。
  4. **`codex_accounts` 帳號表**：存放 Codex 帳號憑證、兩層狀態（`enabled`／`proxy_disabled`）、`fail_count`、`last_used_at`、`refreshing_until` 原子租約與每日巡檢額度快照。

| 鍵名／資料表 | 寫入端與讀取端 | 具體 JSON 結構／表欄位 |
|---|---|---|
| `app_settings`（JSON） | **寫**：前端「`來源管理`」「`設定`」「`代理轉發`」（Codex 本機連接埠）<br>**讀**：前端、Python 指令碼、GHA 通知、轉發快照、失效金鑰對帳 | `{ providers: [...], github_url, discord_webhook_url, proxy_password, proxy_fail_threshold, proxy_max_retries, codex_local_port, codex_test_model, version: <遞增整數> }`（上游逾時固定為系統常數 `60s`，舊版 `ai_gateway_*` 與 `proxy_upstream_timeout_ms` 於 `GET` 剝除並於下次存檔清除）。每個 `provider` 含 `enabled`、`provider_type`、`api_base`（限 `https://` 或本機 loopback）、`test_path`（`openai`/`anthropic` 必填）、`keys`（`\n` 分隔）、`models`（`\n` 分隔）、`extra_body`、`custom_headers`（`[{key, value}]`）、`max_concurrency`，及選填 `alias`（禁止使用保留名 `codex`）。 |
| `proxy_test_models`（JSON） | **寫**：前端「`代理轉發`」按下測試時平行呼叫 `/api/proxy/test-model`（或 `/api/proxy/test` 帶新 `model`）<br>**讀**：轉發快照 | `{ [fp]: model }`（獨立於 `app_settings`，不影響 `app_settings.version`）。 |
| `test_run_status`（JSON） | **寫**：GHA workflow 啟動時（`POST /api/run-status`，涵蓋 `codex_check.py` 與 `async_test_keys.py`）與 `async_test_keys.py` 單獨執行時<br>**刪**：指令碼 `finally`、GHA `if: always()` 或 `GET` 超過 90 分鐘惰性刪除<br>**讀**：前端「`測試結果`」（API Key 與 Codex 兩種模式共用顯示 `⏳ 執行中`） | `{ started_at }`（單一全域執行中旗標）。本機單獨中斷才另外在工作目錄產出 `checkpoint.json`。 |
| `results:{fp}`（JSON） | **寫**：`async_test_keys.py` 上傳（後端補 `uploaded_at`）<br>**讀**：前端「`測試結果`」與「`失效金鑰`」（`GET /api/dead-keys` 由 `invalid_groups` 即時衍生，不另存） | `{ provider_type, api_base, uploaded_at, invalid_since: { [api_key]: 首次失效日 ISO }（伺服器依上一份 results 沿用或補當天）, valid_keys: [...], invalid_groups: [{ error_code, error_reason, error_detail, api_keys: [...] }], proven_working_models: [...], failed_models: [...], model_performance: { [model]: { sample_count, content_ever_seen, has_thinking_ratio, avg_total, timeout_count, total_tested, timeout_rate, answer_verified, sample } } }`。 |
| `key_state`（僅 D1 SQL 表） | **寫**：設定同步、轉發背景批次寫入、每日有效恢復、手動測試／批次提交／禁用／恢復<br>**讀**：快照載入與增量更新、「`代理轉發`」頁面 | `id`（主鍵）、`fp`、`api_key`、`last_used_at`（毫秒時間戳，60 秒節流寫庫）、`fail_count`（預設 0）、`disabled`（0/1）、`updated_at`；建有 `UNIQUE (fp, api_key)`。 |
| `codex_accounts`（僅 D1 SQL 表） | **寫**：前端匯入／啟停／刪除／禁用／恢復、本機 OAuth 上傳、雲端集中 Refresh、GHA 巡檢回寫、本機代理異常禁用與日誌 60s 節流寫回 `last_used_at`<br>**讀**：前端「`來源管理`」「`測試結果`」「`代理轉發`」、GHA 與本機 `sync` | `id`、`email`、`account_id`、`plan_type`、`id_token`、`access_token`、`refresh_token`、`expires_at`、`enabled`、`proxy_disabled`、`fail_count`、`last_used_at`、`refreshing_until`、`usage_json`、`usage_error`、`last_run_json`、`updated_at`。 |
| `proxy_logs`（僅 D1 SQL 表） | **寫**：`/proxy/{alias}/...` 背景 `ctx.waitUntil` 寫入，以及本機 `codex-proxy` 透過 `POST /api/codex/logs` 上報（每筆嘗試獨立寫入一列，每滿 50 筆順帶清理超出 `9,990` 筆之舊紀錄）<br>**讀**：「`請求紀錄`」頁面（`GET /api/proxy/logs`） | `id`（`INTEGER PRIMARY KEY` 無次要索引，零索引寫入放大）、`ts`、`alias`、`provider_type`、`method`、`path`、`model`、`stream`、`status`、`ttfb_ms`、`duration_ms`、`key_id`、`api_key`（Codex 存放帳號標籤）、`colo`、`client_ip`、`user_agent`、`error`、`req_body`、`res_body`。 |

**為什麼「除了轉發 `key_state` 以外」目前都用整包 JSON，而不是全面改成 SQL 欄位或只更新單一選項？**

| 比較面向 | 現況：設定／結果用整包 JSON ＋ 轉發用 SQL 表 | 若全面改為正規化 SQL 多張關聯表 ＋ 單欄位區域性更新 |
|---|---|---|
| **KV ⇄ D1 雙後端相容** | **優點**：`store` 模擬 KV 四個操作，讓 `kv` 與 `d1` 模式共用 100% 設定／結果邏輯，可隨時靠環境變數切換回 KV。 | **缺點**：一旦寫死多表 JOIN／區域性 SQL UPDATE，KV 模式就必須重寫或放棄，失去退回 KV 的彈性。 |
| **寫入一致與併發控制** | **優點**：整包 `app_settings` 靠單一 `version` 欄位做樂觀鎖（`409 Conflict`）即可擋掉跨分頁靜默覆蓋；資料量僅數 KB～數十 KB，整包讀寫極單純。 | **缺點**：雖然可以讓「改兩張不同供應商卡片不衝突」，但需設計欄位級鎖定與關聯清理（例如刪供應商要連動清 header 與 model 關聯表），複雜度倍增。 |
| **現況務實判斷** | 對於個人／小團隊管理（幾十家供應商、數百把金鑰）**現況穩定度與維護成本最划算**；唯有轉發的 `key_state` 需要高頻原子計數，才獨立抽成 SQL 表。 | 僅在未來需要多管理員同時高頻編輯不同供應商、或單站金鑰破萬筆導致 JSON 解析超過 CPU 10ms 上限時才值得重構。 |

---

#### 三、全系統所有 API 端點一覽表（含觸發時機與負責功能）

所有 `/api/*` 均需通過認證（瀏覽器靠 30 天 HttpOnly Cookie `atk_session`；指令碼與 CLI 靠 `Authorization: Bearer <ADMIN_PASSWORD>`），唯 `/proxy/{alias}/...` 使用存放於「`設定`」的獨立轉發密碼 `proxy_password`。

| 端點 | 誰呼叫 ／ 何時觸發 | 認證方式 | 實際功能與副作用 |
|---|---|---|---|
| `POST /api/login` | 瀏覽器登入遮罩按「`登入`」 | 明文 `ADMIN_PASSWORD`（Body） | 驗證密碼並簽發 30 天 `atk_session` HttpOnly Cookie（`SameSite=Strict; Path=/api`）。 |
| `POST /api/logout` | 瀏覽器點頂部「`登出`」 | 無（清除 Cookie） | 回傳 `Max-Age=0` 的 `Set-Cookie` 讓瀏覽器清除憑證。 |
| `GET /api/settings` | ① 網頁載入啟動驗證、切換「`來源管理`」與其他分頁初始化<br>② `async_test_keys.py` 啟動巡檢<br>③ GHA 通知步驟 | 管理認證 | 讀取 `app_settings`（包含 `providers`、`github_url`、`discord_webhook_url`、轉發設定、`version`，並主動剝除底層保留之舊 `ai_gateway_*`）。 |
| `POST /api/settings` | **僅前端介面 4 種操作會呼叫**：<br>①「`設定`」彈窗按「`儲存`」<br>② 編輯器新增／編輯供應商按「`儲存`」<br>③ 卡片按「`刪除`」確認<br>④ 勾選多張卡片按「`啟用選中`」／「`停用選中`」 | 管理認證（＋選填 `version` 樂觀鎖） | 驗證 `provider_type`、`api_base`（限 `https://` 或本機 loopback，禁內網 IP 與路徑穿越）、別名、測試路徑、每家 1～999 把 Key、1～999 個模型、無重複 `(provider_type, api_base)` 與代理密碼不撞 `ADMIN_PASSWORD`；以 D1 `db.batch()` 原子寫入 `app_settings`、刪除已移除卡片的 `results:{fp}` 與 `proxy_test_models[fp]`、並精準同步 `key_state` 列。 |
| `GET /api/results?fp=...` | 前端「`測試結果`」分頁為每家供應商平行拉取 | 管理認證 | 讀取 `results:{fp}` 回傳最新報告（含明文 Key 供複製）。 |
| `POST /api/results` | `async_test_keys.py` 測完單一供應商時上傳 | 管理認證 | **一次做兩件事**：① 寫入 `results:{fp}`（加 `uploaded_at`；失效金鑰清單即由此衍生，無第二份寫入）、② D1 模式下把 `valid_keys` 在 `key_state` 解除禁用與歸零失敗次數。 |
| `GET /api/run-status` | 前端「`測試結果`」分頁與 `GET /api/results` 平行查詢 | 管理認證 | 讀取全域 `test_run_status`；若距 `started_at` 超過 **90 分鐘** 則當場惰性刪除並回傳 `{ running: false, expired: true }`。 |
| `POST /api/run-status` | `async_test_keys.py` 開始執行排程時 | 管理認證 | 寫入 `{ started_at }` 標記全域「`⏳ 執行中`」。 |
| `DELETE /api/run-status` | `async_test_keys.py` `finally` ＋ GHA workflow `if: always()` | 管理認證 | 清除全域 `test_run_status`。 |
| `GET /api/dead-keys` | 切換至「`失效金鑰`」分頁 | 管理認證 | 讀 `app_settings` 與各卡片 `results:{fp}`，把仍在設定內的失敗 Key 即時攤平成唯讀清單（`id` 為 `fp:api_key`）；不存任何資料。 |
| `GET /api/proxy/state` | 切換至「`代理轉發`」分頁，以及分頁停留期間每 5 秒帶 `?since_seq=` 輕量同步 | 管理認證（限 D1 模式） | 從記憶體快照回傳 `state_seq` 與已設 `alias` 供應商的遮罩金鑰帳本；`state_seq` 同時涵蓋 `codex_accounts` 異動（前端偵測變動時同步更新 Codex 帳號）；若 `?since_seq=` 等於目前 `state_seq` 則零 D1 查詢直接回傳 `{ ok: true, unchanged: true, state_seq }`。 |
| `POST /api/proxy/test-model` | 「`代理轉發`」按下測試且模型變更時平行呼叫 | 管理認證（限 D1 模式） | 獨立寫入 `store('proxy_test_models')[fp]` 並同步記憶體快照，不遞增 `app_settings.version`。 |
| `POST /api/proxy/test` | 「`代理轉發`」單張金鑰點「`測試`」或批次並發探測（帶 `defer_write: true`） | 管理認證（限 D1 模式） | 直接向供應商 `api_base` 發一筆非串流探測（`"only reply 1."` / 上限 `8` token ＋ `extra_body`，`redirect: "manual"`）；單卡模式當場更新帳本（成功立即歸零解禁），批次 `defer_write: true` 模式不寫 D1 留待 `test-commit` 單次提交；皆不寫入 `proxy_logs` 與 `last_used_at`。 |
| `POST /api/proxy/test-commit` | 「`代理轉發`」批次測試全部探測完成後呼叫一次 | 管理認證（限 D1 模式） | 以單一 `db.batch()`（按 90 參數分塊 `IN (...)`）一次提交整批金鑰的成功解禁與失敗累加，並同步記憶體快照與 `state_seq`。 |
| `POST /api/proxy/recover` | 「`代理轉發`」單把點「`恢復`」（傳 `{ fp, id }`）或工具列點「`恢復所有金鑰`」（傳 `{ fp, all: true }`） | 管理認證（限 D1 模式） | 將指定列（或該供應商所有 `disabled = 1` 列）清為 `disabled = 0, fail_count = 0`，並即時同步記憶體快照。 |
| `POST /api/proxy/disable` | 「`代理轉發`」單把點「`禁用`」（傳 `{ fp, id }`） | 管理認證（限 D1 模式） | 將指定列設為 `disabled = 1`（保留既有 `fail_count`），並即時同步記憶體快照。 |
| `GET /api/proxy/logs` | 切換／篩選「`請求紀錄`」分頁，或點選單筆開啟詳情彈窗／按需複製歷史舊金鑰（`?id=`）；換頁為前端每頁 10 筆純客戶端操作，不打 API | 管理認證（限 D1 模式） | API Key 紀錄於列表模式僅回傳遮罩 `key_masked`，Codex 紀錄直接顯示帳號 Email（無複製鈕）；`?id=` 模式主鍵直查完整去敏內容、上游網址 `upstream_url`（Codex 自動解析為 `https://chatgpt.com/backend-api/codex/responses`）、`user_agent`、`client_ip` 與明文 `api_key`。 |
| `/api/codex/*` | 前端 Codex 分頁、GHA `codex_check.py` 與本機 `codex-proxy/` | 管理認證（限 D1 模式） | 涵蓋帳號清單／啟停／刪除／匯入匯出、代理禁用與恢復、集中 Refresh（20 秒 `refreshing_until` 原子租約）、`sync`、`oauth`、`status` 與 `logs`（`POST /api/codex/logs` 順帶以 60 秒節流更新 `last_used_at` 並推進 `state_seq`；完整契約見 [codex-integration-plan.md](./codex-integration-plan.md) 第 6.2 節）。 |
| `* /proxy/{alias}/...` | 外部呼叫軟體送出 AI 請求 | `app_settings.proxy_password`（`Bearer` / `x-api-key` / `x-goog-api-key`） | 記憶體快照驗密與游標挑選金鑰 → 標頭淨化（剝除 `Location`/IP/Cookie）與 `redirect: "manual"` 直連上游 → 非 2xx 換金鑰重試（最多 3 次，每次嘗試獨立寫入一筆紀錄） → `tee()` 串流直通並於 `ctx.waitUntil` 單次 `db.batch()` 寫入帳本與 `proxy_logs`（超過 9,990 筆自動清除）。 |

---

#### 四、全域「⏳ 執行中」與 90 分鐘自動過期機制（流程圖）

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

### 4.2 D1 帳本、記憶體快照輪詢與請求紀錄設計

#### 一、D1 資料表、記憶體快照與直連轉發關鍵流程圖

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

---

#### 二、記憶體快照（Soft TTL 10s / Hard TTL 60s）＋ 游標輪詢與抗競態合併

- **熱路徑零同步 D1 查詢**：
  - 冷啟動時以**單次 `db.batch()`** 一次讀取 `store('app_settings', 'proxy_test_models')` 與 `key_state` 全表建立記憶體快照，並對同時間湧入的並發請求共用同一個 `inflight` Promise 去重。
  - **10 秒內（Warm）**：完全不查 D1，直接在記憶體內完成驗密與游標挑選金鑰。
  - **10～60 秒（Soft TTL）**：請求當下依然零阻塞直接回傳快取快照，同時透過 `ctx.waitUntil` 在背景執行增量更新（僅拉取 `updated_at >= keyStateSeen - 2000` 的異動列，2 秒重疊窗吸收時鐘微差）。
  - **超過 60 秒（Hard TTL）**：同步等待更新完成後再服務。
- **游標輪詢（Cursor Rotation）與抗競態保護（`localMutatedAt`）**：
  - 每個 `fp` 在快照初始化時隨機起始游標（分散多執行體落點），之後每次外部 `/proxy/{alias}/...` 挑中第 `idx` 把可用金鑰就把游標推至 `(idx + 1) % N`，天然均分流量且無需每次請求執行同步 `UPDATE ... RETURNING`。
  - 本機變更 `fail_count` 或 `disabled` 時會記下 `localMutatedAt`；背景增量更新若讀到 `row.updated_at < entry.localMutatedAt` 的舊列，絕不倒退覆蓋本機最新禁用狀態。
  - `last_used_at` 在記憶體與 `stateSeq` 中每次轉發**立即秒級更新**（供前端「`輪詢轉發`」每秒跳動顯示 `1 秒前`～`59 秒前`），寫回 D1 則採每把金鑰 **60 秒節流**（除非連帶發生失敗累加或歸零），大幅降低高頻請求下的 D1 寫入列數。

---

#### 三、直連上游安全防線與標頭淨化管線

| `provider_type` | 供應商設定範例（`api_base` ＋ `test_path` ＋ `alias`） | 外部軟體呼叫網址 | Worker 實際直連的上游網址 |
|---|---|---|---|
| **openai** | `https://api.openai.com`<br>`test_path: /v1/chat/completions`<br>`alias: oai` | `POST https://<站台>/proxy/oai/v1/chat/completions` | `https://api.openai.com/v1/chat/completions` |
| **google** | `https://generativelanguage.googleapis.com`<br>`alias: gem` | `POST https://<站台>/proxy/gem/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse` | `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse` |
| **anthropic** | `https://api.anthropic.com`<br>`test_path: /v1/messages`<br>`alias: ant` | `POST https://<站台>/proxy/ant/v1/messages` | `https://api.anthropic.com/v1/messages` |

1. **`api_base` 與路徑嚴格檢驗**：強制要求 `https://`（僅本機開發允許 `http://127.0.0.1`、`http://localhost`、`http://[::1]`），拒絕帶帳號密碼（userinfo）、`?query`、`#fragment`、路徑穿越片段（`..` / `%2e`）、內網保留 IP 字面量以及指向代理站台自身的網域（防遞迴扇出）；轉發子路徑與 `test_path` 同樣攔截路徑穿越。
2. **三層標頭淨化管線**：
   - **第一層（剝除危險／洩漏標頭）**：移除跳躍式標頭、Cloudflare 與代理來源 IP 標頭（`cf-connecting-ip`、`cf-ray`、`x-forwarded-for`、`x-real-ip` 等）、回應與轉發的 `location`、來訪端 `Cookie`／回應 `Set-Cookie`、所有 `cf-aig-*` 以及呼叫端本身的認證標頭。
   - **第二層（換上協議認證標頭）**：依 `provider_type` 填入該把金鑰的正確認證標頭（見 4.3 節比對表）。
   - **第三層（套用 `custom_headers`）**：放於協議認證之後設定，讓供應商自訂標頭能覆蓋預設認證或 `User-Agent`。
3. **強制 `redirect: "manual"` 防憑證外洩與防 SSRF**：上游若回傳 `301/302/307/308`，Worker **絕不自動跟隨跳轉**（避免把 `Authorization` 帶往第三方位址或內網位址），將 3xx 視為非 2xx 失敗換下一把金鑰重試；若最終回傳 3xx 給呼叫端亦會剝除 `Location` 標頭。

---

#### 四、零首位元組阻塞的 `proxy_logs`、二進位零緩衝直通與 SSE 串流重組

- **紀錄範圍**：紀錄所有通過轉發密碼驗證且別名存在的 `/proxy/{alias}/...` 外部請求（每次換金鑰重試的嘗試皆獨立記為一筆；包含 `503 NO_KEYS`、我們主動切斷逾時 `499` 與網路連線失敗 `502`）；明確排除 `401` 密碼錯誤、`404` 未知別名、`400` 非法路徑、KV 模式 `503` 以及管理員手動探測 `/api/proxy/test`。
- **SSE 雙路分流重組與二進位零緩衝直通**：當上游回傳 `text/event-stream` 時，Worker 透過 `response.body.tee()` 將串流一分為二：一路直接交還客戶端達成**零 TTFB 額外延遲**，另一路於 `ctx.waitUntil` 背景解析 OpenAI Chat、OpenAI Responses、Anthropic Messages 與 Google Gemini 四種事件格式（含跨封包 `\r\n` 正規化與軟上限保護），重組為 `{ content, thinking, tool_calls, finish_reason, usage }` JSON 字串存入 `res_body`；若回應為音訊／圖片／影片／PDF 等二進位格式則**跳過 `tee()` 直接原樣串流**並僅紀錄摘要，非 SSE 純文字回應亦以 2 MB 讀取上限防止撐爆 Worker 記憶體。非串流請求的 `ttfb_ms` 固定記為 `null`（前端顯示為 `-`）。
- **雙層去敏與 9,990 筆定額清理**：寫入前自動將 `data:...;base64,...`（`>=256` 字元）與 JSON `"data":"..."`（`>=512` 字元）替換為 `<base64 omitted (...)>`，超過 `65,536` 字元則保留頭尾各 `32,768` 字元；`error` 與 `res_body` 內若出現明文金鑰自動替換為 `maskKey()`。每次背景 `flushProxyWrites` 將帳本更新與所有嘗試日誌合併為**單一 `db.batch()`**，每滿 50 筆順帶執行 `DELETE ... OFFSET 9990`，且不建任何次要索引以維持最低寫入列數。

---

#### 五、轉發金鑰狀態轉換與測試／恢復權責對照

| 觸發事件 | `last_used_at` 變化 | `fail_count` 變化 | `disabled` 變化 | 現行實作原因與備註 |
|---|---|---|---|---|
| **外部轉發選中並成功（2xx）** | 挑選金鑰當下即時更新記憶體與 `stateSeq`（D1 60s 節流寫回） | 若未禁用且原本 `> 0` 則歸 `0` | 維持原值（絕不覆蓋併發手動禁用） | 省下高頻寫入，同時保護管理員飛行途中按下的手動禁用。 |
| **外部轉發失敗（非 2xx／3xx／異常）** | 挑選金鑰當下已推進 | `+ 1` | 累計 `>= 門檻`（預設 3）時設為 `1` | 連續異常達門檻即隔離，避免後續請求繼續打壞金鑰。 |
| **「`輪詢轉發`」手動單把／批次測試失敗** | **不變** | `+ 1` | 累計 `>= 門檻` 時設為 `1` | 批次模式透過 `defer_write: true` ＋ `/api/proxy/test-commit` 單次批次落庫。 |
| **「`輪詢轉發`」手動單把／批次測試成功（2xx）** | **不變** | **立即歸 `0`** | **立即解除為 `0`** | 傳送非串流 `"only reply 1."`（上限 `8` token ＋ `extra_body`），測通即現場復原。 |
| **每日巡檢 `POST /api/results` 列入 `valid_keys`** | **不變** | 歸 `0` | 解除為 `0` | 每日完整測試通過後自動恢復帳本狀態並更新快照。 |
| **「`輪詢轉發`」點選「`恢復`」或「`恢復所有金鑰`」** | **不變** | 歸 `0` | 解除為 `0` | 管理員手動立即恢復單把或該供應商全部已禁用金鑰。 |

---

### 4.3 環境變數盤點、跨端一致性與維運細節

#### 一、目前環境變數與資源繫結總盤點

| 設定名稱 | 存放處 ／ 用途 | 定位與說明 |
|---|---|---|
| `DB` / `KV_STORE` | Pages Functions 資源繫結 | **基礎繫結**：D1 資料庫（`DB`）為預設必要，KV 名稱空間（`KV_STORE`）供純巡檢模式選用。 |
| `STORAGE_BACKEND` | Pages 環境變數 | **可選（預設 `d1`）**：可設 `d1` 或 `kv`；填其他值一律顯式回 500。 |
| `ADMIN_PASSWORD` | Pages 環境變數 ＋ GHA Secret | **必要**：登入門禁與 Cookie／Bearer 簽章金鑰。 |
| `PAGES_URL` | 僅 GHA Secret | **必要**：GHA 啟動／結束時呼叫 `/api/settings`、`/api/run-status`、`/api/results`。 |
| 轉發密碼／重試門檻／通知與排程網址 | **網頁「`設定`」彈窗（存於 `app_settings`）** | 含 `proxy_password`、`proxy_fail_threshold`（預設 3）、`proxy_max_retries`（預設 3，上限 3）、`github_url`、`discord_webhook_url`；上游逾時固定為系統常數 `60s`。 |

---

#### 二、Python 巡檢端與 Worker 轉發端的協議認證比對

| `provider_type` | `async_test_keys.py`（巡檢出站） | `_worker.js`（轉發出站） | `_worker.js`（對外部呼叫軟體入站驗證 `proxy_password`） |
|---|---|---|---|
| **openai** | `Authorization: Bearer <key>` | `Authorization: Bearer <key>` | 同時支援呼叫端於 `Authorization: Bearer`、`x-api-key` 或 `x-goog-api-key` 任一標頭傳入 `proxy_password` |
| **google** | `x-goog-api-key: <key>` | `x-goog-api-key: <key>` | 同上 |
| **anthropic** | `x-api-key: <key>`<br>`anthropic-version: 2023-06-01` | `x-api-key: <key>`<br>`anthropic-version: 2023-06-01` | 同上 |
| **自訂覆蓋** | 皆於建完上述標頭後套用 `custom_headers` | 皆於建完上述標頭後套用 `custom_headers` | 入站密碼比對不套用 `custom_headers` |

兩邊針對出站認證標頭與 `custom_headers` 後置覆蓋完全對齊（差別僅在 Python 測試固定帶 `User-Agent: claude-code/2.1.152`，而 Worker 轉發預設透通呼叫端 `User-Agent`）；兩套分別跑在 GitHub Actions Python 與 Cloudflare Edge JavaScript，各司其職並無功能重複。

---

#### 三、其餘重要跨端規則精要

- **全站統一圖示複製按鈕**（`frontend/`）：五個分頁裡所有複製動作（包含「`測試結果`」`API Keys` 各列右側的單筆複製鈕、「`失效金鑰`」清單、「`輪詢轉發`」的轉發網址與金鑰小卡，以及「`請求紀錄`」表格與詳情彈窗）**一律共用統一的剪貼簿複製回饋與圖示按鈕（`.copy-btn.btn-icon`）**（優先 Clipboard API，失敗自動退回建立隱藏 `textarea`，並顯示即時 Toast 提示）。
- **嚴格 CSP 與安全防線**（`src/index.ts` ＋ `public/boot.js` ＋ `frontend/`）：安全標頭全數於 Worker 出口統一附加；`script-src 'self'`（主題指令碼獨立為 `boot.js`）、`style-src 'self'` 禁止任何 `style=""`、`connect-src` 僅放行自身與 `discord.com`／`discordapp.com`。
- **測試引擎關鍵細節**（`async_test_keys.py` ＋ `codex_check.py`）：
  - `async_test_keys.py` 全程採用**純非串流**請求（`stream=False`／Google `:generateContent`），`MAX_CONCURRENCY = 2`、`TOTAL_TIMEOUT = 20s`、`MAX_OUTPUT_TOKENS = 512`（單金鑰供應商連測 2 輪，間隔 `2.0` 秒）。
  - 取消 `429`/`408` 重試與串流降級：嚴格要求 **HTTP `200..299`（且含正文或思考內容）為成功**，其餘非 `2xx` 或異常皆為失敗（本機逾時主動切斷統一記為 **`499`**，連線例外記為 **`500`**）；熔斷跳過僅限 **`HTTP 401`**（移除 `403`／`balance`／`quota` 判死），結果頁同步移除 `avg TTFT` 欄。
  - 先對完整文字檢核 `"323"` 決定 `answer_verified`，再各自對 `content` 與 `thinking` 做頭尾各 `1024` 字元（上限 `2048`）裁切；本機執行僅在 **`Ctrl+C` 中斷**時將未完進度寫入 `checkpoint.json` 供手動續跑。
  - Python `normalize_message()`（忽略 ASCII 括號附註並將 `[0-9]+` 換為 `<n>`）於寫入期直接將失敗金鑰整合為 `invalid_groups`，每組僅儲存一份代表 `error_reason` 與 `error_detail`，前端直接渲染。
- **失效金鑰衍生檢視與介面統一**（`src/` ＋ `frontend/`）：失效清單不另存，`GET /api/dead-keys` 由各卡片 `results:{fp}` 的 `invalid_groups` 即時衍生；前端統一以 `別名 (格式)` 顯示一般供應商（Codex 單獨顯示 `codex`），表格採桌機 6+`***`+3／手機 6+`***`+1 回應式遮罩，平板與手機（`<= 1024px`）導覽列自動切入右側抽屜選單，原生 `<dialog>` 彈窗全面套用安全區留白。
- **離線品質保障**（`scripts/` ＋ `tests/`）：開發品質由 `npm run check`（`tsc --noEmit` ＋ esbuild 打包與語法檢核）、`npm test`（111 項 Node 全離線回歸與前端不變數測試）與 `python -m unittest discover -s tests -p "test_*.py"`（51 項 Python 離線測試）共同把關。
