# API Key Tester — SPEC

> 最後更新：2026-08-13
> 維護狀態：已封存（不再更新）

**此檔案已停止維護，不再是權威規範。** 描述的是失效金鑰功能加入之前的系統狀態，已知落後於程式碼的部分：第 3 節缺 KV key `dead_keys`、第 7 節缺 4 個 `/api/dead-keys` 端點、第 9 節缺「失效金鑰」分頁。以程式碼為準。

描述架構、資料模型、API 契約、KV 設計、指令碼行為、前端互動和部署流程。

---

## 1. 總體架構

```
[GitHub Actions]  (定時 / 手動觸發)
  │
  ├─ 1. GET  /api/settings          ← 從 KV 讀取所有 providers 設定
  ├─ 2. 逐 provider 計算 fingerprint，跑 async_test_keys.py 核心邏輯
  ├─ 3. POST /api/results           ← 每個 provider 單獨上傳結果（覆蓋舊值）
  └─ 4. POST Discord Webhook        ← 可選，webhook URL 從 settings 讀取

[Cloudflare Pages]  (_worker.js)
  ├─ GET  /api/settings                   ← 讀 KV app_settings，需認證
  ├─ POST /api/settings                   ← 寫 KV app_settings，需認證
  ├─ GET    /api/results?fp={fingerprint}   ← 讀 results:{fp}，公開
  ├─ POST   /api/results                    ← 寫 results:{fp}，需認證；同時自動刪除對應 checkpoint
  ├─ GET    /api/checkpoint?fp={fp}         ← 讀 checkpoint:{fp}，需認證
  ├─ POST   /api/checkpoint                 ← 寫 checkpoint:{fp}，需認證
  ├─ DELETE /api/checkpoint?fp={fp}         ← 刪 checkpoint:{fp}，需認證
  └─ /*                                     ← 靜態前端

[前端]  (index.html / app.js)
  ├─ 來源管理 Tab（首頁）
  │   └─ 各 provider 卡片（新增 / 編輯 / 刪除）
  └─ 測試結果 Tab
      └─ 各 provider 摺疊區塊
          ├─ Checkpoint 進度摘要（若正在執行中）
          ├─ 有效 Key（複製）
          ├─ 有效模型（複製）
          ├─ 模型效能列表
          ├─ 無效 Key（按死因分組摺疊）
          └─ 失效模型列表
```

---

## 2. 多 Provider 設計

### 2.1 什麼是 Provider

一個 Provider 代表**一個 API 供應商節點**，由以下兩個欄位唯一確定：

- `provider_type`：`openai` | `ollama` | `gemini` | `anthropic`
- `api_base`：API 根地址（如 `https://api.openai.com/v1`）

> 舊系統的 `mode`（thinking / vision）欄位已移除，視覺模式不再支援。

### 2.2 Provider 資料結構

```json
{
  "enabled": true,
  "provider_type": "openai",
  "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "keys": "sk-aaa\nsk-bbb\nsk-ccc",
  "models": "qwen-max,qwen-plus,qwen-turbo",
  "extra_body": "{\"enable_thinking\": true}",
  "max_concurrency": null
}
```

| 欄位 | 型別 | 說明 |
|---|---|---|
| `enabled` | boolean | 是否啟用測試（`true` 或 `false`），設為 `false` 時指令碼直接跳過 |
| `provider_type` | string | `openai` / `ollama` / `gemini` / `anthropic` |
| `api_base` | string | API 根地址，trailing slash 會被 trim。測試指令碼會自動根據型別補齊字尾路由（如 `/chat/completions` 等）。 |
| `keys` | string | 多個 API Key，**換行分隔**，原始字串儲存，由指令碼 `splitlines()` 拆分 |
| `models` | string | 多個模型名，**逗號分隔**，原始字串儲存，由指令碼 `split(",")` 拆分 |
| `extra_body` | string | 選填，JSON 字串（原樣儲存）。測試時 `json.loads` 後合併覆蓋請求體同名鍵，用於傳遞特定參數（如 `{"enable_thinking": true}`）。留空字串代表不注入。 |
| `max_concurrency` | int \| null | 選填，正整數，覆蓋全域 `MAX_CONCURRENCY` 預設值（`2`）。為 `null` 時使用全域值。 |

`keys` 和 `models` 均以字串原樣儲存。前端按下儲存時會執行 `normalize`（移除 API Key 的多餘空行與前後空白、合併或移除 Models 間多餘的逗號與空白），再存入後端，解析核心邏輯由指令碼處理。

### 2.3 Provider Fingerprint

```
fingerprint = SHA-256( JSON.stringify({ api_base, provider_type })  // key 按字母排序
```

**只依賴 `provider_type` + `api_base`**，不含 `keys` / `models`，確保 keys 或 models 變動不會產生新 fingerprint，舊結果仍可被正確覆蓋。

Fingerprint 是系統內部路由用的識別符號，**不在任何 JSON 內容中儲存，也不在前端展示**。前端識別 provider 用 `api_base` 主網域 + `provider_type`。

---

## 3. KV 鍵位設計

| KV key | 內容 | 說明 |
|---|---|---|
| `app_settings` | `app_settings` 物件（見第 4 節） | 前端寫，GHA 讀 |
| `results:{fingerprint}` | 單 provider 最新測試結果（見第 5 節） | GHA 寫，前端讀 |
| `checkpoint:{fingerprint}` | 單 provider 進行中 checkpoint（見第 6 節） | GHA 讀寫，前端只讀摘要 |

`ADMIN_PASSWORD` 留在 Cloudflare Secrets（門禁，不可存 KV 自舉）。

`PAGES_URL` 留在 GHA Secrets（雞生蛋：讀 KV 之前必須知道 KV 所在的 Pages URL）。`pages_url` 欄位從 `app_settings` 中移除，因為 GHA 已經通過 Secret 知道，前端也知道自己的網域（`window.location.origin`），不需要再從 KV 讀。

---

## 4. `app_settings` 結構

```json
{
  "providers": [
    {
      "enabled": true,
      "provider_type": "openai",
      "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "keys": "sk-aaa\nsk-bbb",
      "models": "qwen-max,qwen-plus",
      "extra_body": "",
      "max_concurrency": null
    },
    {
      "enabled": true,
      "provider_type": "gemini",
      "api_base": "https://generativelanguage.googleapis.com/v1beta",
      "keys": "AIza-xxx",
      "models": "gemini-2.5-pro,gemini-2.0-flash",
      "extra_body": "",
      "max_concurrency": 8
    }
  ],
  "github_url": "https://github.com/owner/repo/actions/workflows/main.yml",
  "discord_webhook_url": "https://discord.com/api/webhooks/..."
}
```

`POST /api/settings` 全量替換整個物件。`providers[]` 順序由前端維護，後端不排序。

---

## 5. 測試結果結構（KV key: `results:{fingerprint}`）

`async_test_keys.py` 完成一個 provider 測試後 POST 上傳，由 worker 寫入 `results:{fingerprint}`。

```json
{
  "provider_type": "openai",
  "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "uploaded_at": "2026-05-20T02:15:00Z",
  "valid_keys": ["sk-aaa", "sk-bbb"],
  "invalid_records": [
    {
      "api_key": "sk-ccc",
      "error_reason": "Key 專屬硬傷 (Hard Failure - 401)",
      "failed_models_details": null
    }
  ],
  "proven_working_models": ["qwen-max", "qwen-plus"],
  "failed_models": ["qwen-turbo"],
  "model_performance": {
    "qwen-max": {
      "sample_count": 2,
      "content_ever_seen": true,
      "has_thinking_ratio": 1.0,
      "avg_total": 8.567,
      "timeout_count": 0,
      "total_tested": 2,
      "timeout_rate": 0.0,
      "answer_verified": true,
      "sample": { "has_thinking": true, "thinking": "...", "content": "..." }
    }
  }
}
```

注意：
- JSON 內容中**不儲存 fingerprint**，fingerprint 已體現在 KV key 名稱中
- `provider_type` 和 `api_base` 必須保留，前端展示時需要用來匹配對應 provider
- `uploaded_at` 由 `_worker.js` 在寫入時附加，Python 指令碼本身不產生此欄位
- `model_performance.sample` 含 `has_thinking`（布林值）、`thinking`、`content` 三個欄位
- 每次上傳**覆蓋**舊值，始終只保留最新一次結果

---

## 6. Checkpoint 結構（KV key: `checkpoint:{fingerprint}`）

指令碼執行中途每 N 個任務寫一次，用於中斷後續跑。續跑完成併成功上傳結果後刪除。

```json
{
  "provider_type": "openai",
  "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "saved_at": "2026-05-20T02:10:33Z",
  "total_tasks": 150,
  "completed_tasks": 87,
  "dead_keys": ["sk-ccc", "sk-ddd"],
  "results": {
    "sk-aaa": [
      {
        "model": "qwen-max",
        "success": true,
        "status": 200,
        "avg_total": 8.5,
        "has_thinking": true,
        "has_content": true,
        "sample_content": "...",
        "sample_thinking": "..."
      }
    ]
  }
}
```

注意：
- JSON 內容中**不儲存 fingerprint**，fingerprint 已體現在 KV key 名稱中
- `dead_keys` 是完整列表（續跑時需要恢復為 `set`）
- `results` 是完整半成品 dict（續跑時恢復，跑完後直接用來產生最終報告，不是"接在一起"而是**本來就是同一份**）
- 前端只讀 `provider_type` / `api_base` / `saved_at` / `total_tasks` / `completed_tasks` / `dead_keys`（取 `.length`）顯示進度摘要，不展示 `results` 內容

前端 Checkpoint 摘要顯示示例：

```
dashscope.aliyuncs.com  [openai]  ⏳ 執行中
進度：87 / 150 任務
已判死 Key：2 個
最後存檔：02:10:33
```

---

## 7. API 契約

### 公開端點（無需認證）

| Method | Path | 說明 |
|---|---|---|
| `GET` | `/api/results?fp={fingerprint}` | 讀取單 provider 最新結果 |

回傳：
```json
{ "exists": true, "results": { /* 第5節結構 */ } }
// 或
{ "exists": false }
```

### 管理端點（需 `Authorization: Bearer <ADMIN_PASSWORD>`）

| Method | Path | 說明 |
|---|---|---|
| `GET` | `/api/settings` | 讀取完整 app_settings（含明文 keys） |
| `POST` | `/api/settings` | 全量寫入 app_settings；同時清理不再存在的 provider 的 checkpoint |
| `POST` | `/api/results` | GHA 上傳單 provider 結果，body 須含 `provider_type` + `api_base` 以計算 fingerprint |
| `GET` | `/api/checkpoint?fp={fingerprint}` | 讀取單 provider checkpoint 摘要（前端用） |
| `POST` | `/api/checkpoint` | 寫入單 provider checkpoint（body 須含 `provider_type` + `api_base`） |
| `DELETE` | `/api/checkpoint?fp={fingerprint}` | 刪除單 provider checkpoint |

`POST /api/results` 處理邏輯：
1. 從 body 的 `provider_type` + `api_base` 計算 fingerprint
2. 寫入 `results:{fingerprint}`，附加 `uploaded_at` 時間戳
3. 自動刪除 `checkpoint:{fingerprint}`（防止前端繼續顯示「執行中」）

`POST /api/settings` 附加副作用：
- 比對新舊 `providers[]`，對 identity（`api_base` / `provider_type`）已變更或被刪除的舊 provider 自動執行 `kv.delete("checkpoint:{fp}")`
- 仍存在的 provider 的 checkpoint 保持不變

---

## 8. `async_test_keys.py` 行為

### 8.1 本機模式（不設 `PAGES_URL` 環境變數）

- 只測試程式碼頂部設定區固定的單一 provider（`API_BASE` / `PROVIDER_TYPE`）
- 從本機檔案讀 keys / models（設定區 `INPUT_FILE_PATH` / `MODELS_FILE_PATH`）
- 支援 `EXTRA_BODY_JSON` 設定項（JSON 字串，留空則不注入）
- Checkpoint 寫本機 `checkpoint.json`（固定路徑，非 fingerprint 命名）
- 結果寫本機 `async_test_results.json`，不上傳

### 8.2 GHA 模式（設有 `PAGES_URL` + `ADMIN_PASSWORD`）

```
1. GET /api/settings
2. 對 providers[] 逐個：
   a. 計算 fingerprint
   b. GET /api/checkpoint?fp=... 嘗試恢復進度
   c. 執行多 Key × 多 Model 矩陣測試
      - 測試時根據 `provider_type` 自動拼接端點字尾。
      - Checkpoint 每 N 任務寫一次（`POST /api/checkpoint` 推送給 KV，同時可存本機）。
   d. 完成後 POST /api/results（worker 接收時自動刪除 KV checkpoint）
   e. 刪除本機 checkpoint 檔案（`checkpoint.json`）
3. 所有 provider 跑完後通知 Discord（由 GHA workflow YAML 負責）
```

GHA log 中所有涉及 API Key 的輸出均使用 `masked = f"{key[:6]}...{key[-4:]}"` 格式，明文 key 不出現在日誌裡。

### 8.3 核心測試邏輯摘要（不因多 provider 改變）

- 多 Key × 多 Model → asyncio 併發佇列（全域預設 `MAX_CONCURRENCY = 2`，可被 provider 的 `max_concurrency` 欄位覆蓋）
- 單次請求逾時 `TOTAL_TIMEOUT = 20s`（純非流式請求）
- 嚴格以 HTTP 2xx 且有正文/思考內容判定成功，逾時切斷記為 499
- 429 / 408 觸發一次重試（+2s 等待，懲罰時間疊加）
- 401 / 403，或錯誤資訊含 `balance` / `quota` 字串 → Key 熔斷，加入 `dead_keys`，跳過剩餘模型
- 成功判定：`has_content or has_thinking`（有正文或有思考內容均視為成功）
- 交叉驗證：`proven_working_models` 決定軟失效判斷

---

## 9. 前端行為

### 9.1 來源管理 Tab（首頁，預設 Tab）

- 展示所有 provider 卡片，每張卡片顯示：
  - 左上角**勾選框**，用於批次操作
  - `provider_type` badge；若 `enabled: false` 則卡片加 `provider-card--disabled` 樣式，最後一行最左側以純文本（與數字同字號、同字重，不加底色邊框）顯示「已停用」（2026-11-10 修訂：原本是標頭裡的一顆警告色徽章）
  - 設了別名就顯示別名、沒設就顯示 `api_base` 主網域（擷取，過長加省略號；原始 `api_base` 留在 `title` 提示裡）
  - Key 數量（行數統計）、Model 數量（逗號分隔計數），整組靠卡片右側對齊，數字變寬時往左長、右側與間距都不動
  - 若 `max_concurrency` 不為 `null`，額外顯示「併發: N」
- 卡片區上方有**批次操作按鈕**「批次啟用」/「批次停用」：選中任意卡片後啟用，點選後對所有已選 provider 批次更新 `enabled` 狀態並清空選取
- **新增 / 編輯**彈出 modal（`enabled` 狀態**不在**此 modal 中修改，通過卡片勾選框 + 批次操作完成）：
  - `provider_type`：帶箭頭下拉選擇（選項：`openai` / `ollama` / `gemini` / `anthropic`，附加各自端點字尾的 Tooltip 提示）
  - `api_base`：文字輸入
  - `API Keys`：多行 lined-editor（帶行號），定高帶內部捲動
  - `Models`：多行 lined-editor（帶行號），定高帶內部捲動（儲存時自動清理多餘逗號）
  - `Extra Body`：多行 lined-editor（帶行號），選填 JSON，帶即時格式驗證狀態提示
  - `Max Concurrency`：數字輸入，選填，留空則使用全域預設值
- **刪除**：卡片刪除按鈕
- 所有變動 → `POST /api/settings`（全量提交整個 `providers[]`）
- 登入後展示完整明文 key（無需掩碼，因為已認證）

### 9.2 測試結果 Tab

- 從 `GET /api/settings` 取 providers 列表
- 對每個 provider 計算 fingerprint，併發呼叫：
  - `GET /api/results?fp=...`
  - `GET /api/checkpoint?fp=...`
- 區塊按「執行中」優先排序：有 usable checkpoint（checkpoint 比結果更新或無結果）的 provider 排最前
- 每個 provider 顯示一個**可摺疊區塊**，header 顯示主網域 + `provider_type`
- 若 checkpoint 存在，在區塊頂部顯示進度摘要（`completed/total`、死 key 數、最後存檔時間）
- 區塊展開內容（來自 results）：
  - **有效 Key**：帶行號的 lined-editor 只讀框（一行一個，明文）+ 一鍵複製
  - **有效模型**：帶行號的 lined-editor 只讀框（逗號分隔，自動換行）+ 一鍵複製
  - **模型效能列表**：表格，每行一個模型，含 sample 彈窗按鈕
  - **無效 Key**：按 `error_reason` 分組摺疊，含 `failed_models_details`
  - **失效模型**：逗號分隔純文本

### 9.3 應用設定（topbar modal）

- GitHub Actions URL（「立即執行」按鈕跳轉目標）
- Discord Webhook URL（附帶一鍵「測試」按鈕，點選直接從前端 POST 測試訊息）
- `pages_url` 欄位已移除（GHA 從 Secret 讀，前端從 `window.location.origin` 得到）
- 變動 → `POST /api/settings`（merge 更新，不覆蓋 providers）

### 9.4 深淺色模式

- topbar 提供切換開關（🌙 / ☀️ 圖示）
- 狀態優先讀 `localStorage`，初始 fallback `prefers-color-scheme`
- CSS 通過 `data-theme="dark" / "light"` 切換

### 9.5 Mock 資料（開發用）

通過在 URL 附加 `?mock` 進入開發模式（例：`http://127.0.0.1:8788/?mock`）。
此時系統會跳過登入驗證，並直接讀取本機的 `public/mock.json` 檔案來渲染全套設定、進度及結果資料，無需傳送真實 API 請求。

---

## 10. 前端 UI 規範

- **字型**：正文 16px，輔助文字 14px，程式碼 / key 使用等寬字型，最小不低於 13px
- **間距**：區塊間 `gap: 1.5rem`，表單欄位間 `gap: 1rem`，label 與 input 間 `gap: 0.5rem`
- **彈窗設計**：所有 Modal 在電腦版和手機版均採取「螢幕正中央置中（並保留 padding）」設計，內容過長時自動出現內部滾輪，且只在 footer 保留取消/儲存按鈕。
- **過長文字**：非關鍵區塊（api_base 主網域展示、模型名列表等）超長時用 `text-overflow: ellipsis` 截斷，不讓佈局撐破
- **RWD (手機版)**：斷點 `640px`。Topbar 轉為漢堡抽屜選單（從右側滑出，點選外部可關閉）。表單變為單列。
- **登入防閃爍**：運用 App Shell 骨架畫面架構與 `<head>` 的 inline-script 檢查 `localStorage`，若已有 Token 會利用純 CSS 瞬間隱藏登入畫面，無縫等待介面驗證。

---

## 11. GitHub Actions Workflow

GHA Secrets（僅需兩個）：
- `PAGES_URL`：Pages 網域（如 `https://xxx.pages.dev`）
- `ADMIN_PASSWORD`：與 Cloudflare Pages 一致

Discord 通知由 GHA workflow YAML 的獨立 step 負責，從 `GET /api/settings` 讀取 `discord_webhook_url` 後 POST。訊息中的 Pages 連結直接用 `$PAGES_URL`（來自 Secret），不需要從 KV 讀。

---

## 12. 部署流程

### Cloudflare Pages

1. Pages 專案輸出目錄：`public`
2. Environment Variables → `ADMIN_PASSWORD`
3. Functions → KV namespace bindings → 變數名 `KV_STORE`

### GitHub Actions

Repo Secrets：`PAGES_URL`、`ADMIN_PASSWORD`

### 首次完整驗證順序

```
1. 部署 Pages
2. 前端登入 → 來源管理 → 新增至少一個 provider（填 keys + models）
3. Topbar 設定 → 填 GitHub Actions URL（可選 Discord Webhook）
4. GitHub Actions 手動觸發
5. 測試結果 Tab → 確認結果已上傳
```

---

## 13. 不在範圍內的內容

- 視覺模式（vision）：已移除
- Tester / Benchmark 分離：已合併為單次執行
- `runner.py`：已廢棄
- `wrangler.toml`：不使用
- `pages_url` KV 欄位：已移除（GHA 用 Secret，前端用 `window.location.origin`）
- Fingerprint 在任何 JSON 內容中儲存或前端展示：不做
