# 自訂請求標頭 (Custom Headers) 功能設計與實現方案

> 最後更新：2026-08-17
> 維護狀態：已封存（不再更新；已完成實作）

**狀態：已於 2026-08-17 完成實作並合入程式碼庫**，實作程式碼位於 `public/app.js`、`public/index.html`、`public/style.css`、`async_test_keys.py`，後續維護與決策依據請參閱 `docs/decision-*.md` §十。

## 1. 需求背景與目標

在「編輯供應商 / 新增供應商」彈窗中新增「**自訂請求標頭 (Custom Request Headers)**」功能：
- **UI 呈現**：在供應商設定彈窗內提供「+ 新增請求標頭」按鈕，點選後動態新增一行表單項：
  - **左側欄位**：請求標頭名稱（Key / Name，如 `X-Custom-Auth`、`User-Agent`、`HTTP-Referer` 等）。
  - **右側欄位**：對應的變數 / 值（Value / Variable，如自訂 Token、代理特徵等）。
  - **最右側操作**：紅色垃圾桶圖示刪除按鈕，點選可立即移除該行。
- **功能效果**：在執行測試（`async_test_keys.py`）向供應商 API 發起 HTTP 請求時，自動帶上使用者設定的所有自訂請求標頭。

---

## 2. 架構設計與資料流

```
[前端 UI] (app.js / index.html)
   │
   ├─ 使用者點選「+ 新增請求標頭」→ 動態產生 [名稱] [變數/值] [🗑️刪除] 行
   ├─ 儲存時收集有效請求標頭列表: [{ key: "...", value: "..." }]
   │
   ▼
[Cloudflare KV (app_settings.providers)]
   │ 儲存格式:
   │ provider = {
   │   provider_type: "openai",
   │   api_base: "https://...",
   │   keys: "...",
   │   models: "...",
   │   extra_body: "...",
   │   max_concurrency: 2,
   │   custom_headers: [
   │     { key: "X-My-Header", value: "MyValue" }
   │   ]
   │ }
   │
   ▼
[測試執行端] (async_test_keys.py)
   │
   ├─ GET /api/settings 讀取 providers[].custom_headers
   ├─ 在 test_single_request() 建置基礎 headers（如 Authorization / x-api-key）
   └─ 合併 custom_headers（支援覆蓋或追加）發起 aiohttp 請求
```

---

## 3. 具體修改方案

### 3.1 前端結構：`public/index.html`
在供應商彈窗（`#editor-overlay .modal-body`）中，於 `Extra Body` 與 `Max Concurrency` 之間新增自訂請求標頭區塊：

```html
<div class="field">
    <div class="field-label-row">
        <span class="field-label">
            自訂請求標頭
            <small class="muted">選填，請求時附加的 HTTP Headers</small>
        </span>
        <button
            id="ed-add-header-btn"
            class="btn btn-secondary btn-xs"
            type="button"
        >
            + 新增請求標頭
        </button>
    </div>
    <div id="ed-headers-container" class="custom-headers-container">
        <!-- 動態產生自訂請求標頭行 -->
    </div>
</div>
```

### 3.2 樣式設計：`public/style.css`
遵循 CSP（禁止 inline `style=""`）與現存設計系統（Dark / Light Mode、變數色系）：
- `.field-label-row`：水平對齊 Label 與「+ 新增」按鈕。
- `.custom-headers-container`：縱向排列各個請求標頭條目。
- `.custom-header-row`：水平彈性盒，包含兩列輸入框與刪除按鈕。
- `.btn-danger-icon`：紅色垃圾桶樣式（`--fail` 紅色圖示、Hover 淺紅背景微動效、無障礙 aria-label）。
- 回應式處理（移動端自適應排版）。

### 3.3 前端邏輯：`public/app.js`
1. **DOM 繫結**：在 `dom` 物件中增加 `edAddHeaderBtn` 與 `edHeadersContainer`。
2. **行元件產生與銷燬**：
   - `createHeaderRow(key = "", value = "")`：產生包含兩個 input（Key 與 Value）和刪除按鈕的 DOM 結構，繫結刪除事件。
   - `renderEditorHeaders(headers = [])`：清空容器並根據 Provider 資料渲染現有請求標頭行。
   - `getEditorHeaders()`：提取並過濾容器內輸入，回傳 `[{ key, value }, ...]` 陣列（剔除 key 為空的無效行）。
3. **彈窗流程串聯**：
   - `openEditor(index)`：
     - 若 `index >= 0`，讀取 `p.custom_headers` 並渲染；
     - 若 `index < 0`（新增供應商），清空請求標頭列表。
   - `saveEditor()`：
     - 呼叫 `getEditorHeaders()` 收集請求標頭並寫入 `entry.custom_headers`；
     - 提交至 `postSettings({ providers })`。
4. **事件委託與監聽**：
   - 點選 `edAddHeaderBtn` 新增空白行並自動將焦點置於新行的「名稱」輸入框。

### 3.4 Python 測試端：`async_test_keys.py`
1. **設定區擴充套件**：
   - 增加 `CUSTOM_HEADERS = []`（用於本機 fallback 除錯）。
2. **主流程與 Provider 解析**：
   - 從 Pages 取得 provider 時讀取 `p.get("custom_headers", [])`；
   - 本機 fallback 模式讀取 `CUSTOM_HEADERS`；
   - 傳遞 `custom_headers` 至 `run_provider` → `benchmark_model` → `test_single_request`。
3. **請求標頭合併**：
   - 在 `test_single_request` 中，產生基礎協議標頭（`Authorization` / `x-goog-api-key` / `x-api-key` / `User-Agent`）後，合併 `custom_headers`，允許使用者自訂任意標頭或覆蓋預設標頭。

### 3.5 規範與不變性校驗
- **Fingerprint 保持不變**：`providerFingerprint` 依然僅由 `{ api_base, provider_type }` 計算，不受 `custom_headers` 變更影響。
- **CSP 遵守**：無 inline `style=""`，所有圖示使用純 SVG / CSS 類。
- **語法校驗**：更新後執行 `npm run check`（`node --check`）。

---

## 4. 驗證計劃與落實狀態

### 4.1 語法與靜態檢查
- [x] **JS 語法檢查**：執行 `npm run check`（`node --check public/_worker.js && node --check public/app.js && node --check public/boot.js`）無報錯。
- [x] **Python 語法檢查**：執行 `python -m py_compile async_test_keys.py` 編譯無報錯。

### 4.2 UI 互動驗證
- [x] **新增/刪除行**：點選「+ 新增請求標頭」能正確插入兩列輸入框與紅色垃圾桶，點選垃圾桶可單行移除。
- [x] **自動聚焦**：新增行後自動聚焦至新行的「名稱」輸入框。
- [x] **資料回顯與儲存**：編輯已有 Provider 時正確載入並回顯 `custom_headers`，儲存時自動剔除空行。
- [x] **合法性校驗**：輸入非法標頭名稱時觸發前端錯誤提示（`請求標頭名稱不合法`）。
- [x] **深淺色模式與 RWD**：圖示、邊框與按鈕適配暗色/亮色主題，移動端（< 640px）自適應換行。

### 4.3 請求與測試執行驗證
- [x] **標頭注入**：`async_test_keys.py` 的 `test_single_request` 成功在基礎協議標頭後合併使用者設定的 `custom_headers`。
- [x] **CRLF 與名稱安全過濾**：`sanitize_custom_headers` 會跳過非法名稱並去除 `\r\n`，防止非法標頭導致 aiohttp 請求直接拋錯。
- [x] **本機/遠端雙模相容**：本機開發可使用 `CUSTOM_HEADERS = []`，遠端自動從 Pages KV 讀取。

---

## 5. 變動檔案一覽

| 檔案 | 變動說明 |
|---|---|
| `public/index.html` | 在 Provider 彈窗內加入「自訂請求標頭」容器與新增按鈕 |
| `public/style.css` | 補充 `.field-label-row`、`.custom-headers-container`、`.custom-header-row`、`.btn.btn-danger-icon` 及 RWD 樣式 |
| `public/app.js` | 新增 DOM 元素繫結、RFC 7230 校驗正則、行產生與銷燬邏輯、編輯回顯與儲存收集 |
| `public/mock.json` | 補充 `custom_headers` 示例資料用於本機 mock 預覽 |
| `async_test_keys.py` | 增加本機設定項、標頭清洗函式 `sanitize_custom_headers`，貫穿傳參至 `test_single_request` 並覆蓋注入 |
| `README.md` | 更新 Provider 設定說明（加入 `Custom Headers` 說明） |
| `docs/custom_headers_plan-0817.md` | 本規劃與實施狀態文件 |

