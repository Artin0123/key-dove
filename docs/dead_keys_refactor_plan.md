# 移除失效金鑰手動刪除與架構衍生化計畫

> 最後更新：2026-11-30
> 維護狀態：已封存（不再更新）

> **改動目標**：移除「失效金鑰」分頁極少使用的手動勾選刪除功能，將失效金鑰由「獨立可變儲存實體」轉型為由測試結果（`results:{fp}`）直接計算的「純衍生檢視（方案 B）」，以消滅多餘狀態、杜絕並發寫入衝突，並簡化前後端與資料庫架構。

---

## 一、改動背景與決策理由

### 1. 理由：功能不常用且邏輯存在矛盾
- **使用頻率極低**：在實際維運情境中，管理員幾乎不會逐筆在「失效金鑰」分頁勾選並手動刪除失效 Key。
- **狀態脫節與死屍復活**：
  - 過去在失效金鑰頁手動刪除 Key 後，只要「來源管理」中未同步將該 Key 移除，隔天自動巡檢（`async_test_keys.py`）重新跑完，該 Key 又會被自動對帳重新寫入，造成「手動刪除無實質效果、隔日自動復活」的混亂體驗。
  - 要真正停用或丟棄一把 Key，唯一且正確的做法應是前往「來源管理」刪除；只要來源移除了，測試自然不會再探測它。

### 2. 方案 B：徹底取消 `dead_keys` 獨立儲存，改由 `results:{fp}` 動態衍生
- **現狀痛點**：原本為了支援手動刪除與儲存去重，後端被迫產生 36 字元的 UUID `id`、將同組其餘兄弟金鑰設為 `error_detail: null`，並維護極其脆弱且容易產生邊界問題的「交棒繼承（`rebalanceErrorDetail`）」演算法。
- **改造決策（方案 B）**：
  1. 徹底廢除後端 `DELETE /api/dead-keys` 路由與獨立的 `dead_keys` 儲存鍵。
  2. `GET /api/dead-keys` 改為動態即時從各供應商現有的 `results:{fp}` 提取 `invalid_groups` 攤平回傳。
  3. 前端「失效金鑰」分頁簡化為純「唯讀診斷清單」，專注於四條件過濾搜尋。
- **過渡與相容性策略**：
  - **不需考慮歷史 JSON 相容**：新版上線後直接發起一輪巡檢重跑（`async_test_keys.py`），即時覆寫所有 `results:{fp}`，所有資料原地乾淨對齊；舊的 `dead_keys` 鍵自然廢棄或於部署時清理。

---

## 二、受影響範圍與省下專案總覽

| 模組 | 現行作法 | 本次改造內容 | 預期省下效益 |
|---|---|---|---|
| **前端 UI** | `DeadKeysTab.tsx` 維護 `selectMode`、`selectedIds`、`isConfirmOpen`、全選/單選切換、動態按鈕文字、確認彈窗 `<Dialog>` | 移除右上角「刪除金鑰」按鈕、移除確認彈窗、第一欄固定為純序號 `#` | 減少約 130 行程式碼，移除整個刪除確認彈窗 DOM 與相關 CSS，UI 更加輕量。 |
| **前端 API** | `api.deleteDeadKey`、傳遞給 Tab 的 `onDelete` / `onBulkDelete`、Mock 模式刪除模擬 | 移除刪除呼叫鏈，Tab 轉為無寫入副作用的純展示元件 | 簡化 Props 傳遞與 API Client 介面。 |
| **後端路由** | `DELETE /api/dead-keys`（支援 Query 與 Body 兩種參數） | 徹底移除該 HTTP 路由 | 少維護一個有寫入權限與認證的端點。 |
| **後端邏輯** | `collectDeleteIds`、`handleDeleteDeadKey`、`rebalanceErrorDetail`、`pruneDeadKeysForSettings`、`syncDeadKeysFromResults` | 移除上述所有函式；`handleGetDeadKeys` 改為讀取 `settings` 與各家 `results:{fp}` 動態聚合 | 消除逾 200 行複雜且易出錯的交棒與比對程式碼。 |
| **資料庫儲存** | KV / D1 維護獨立的 `dead_keys` JSON 鍵，每次巡檢上傳與設定存檔均需讀改寫，存在並發覆寫風險 | 完全不儲存 `dead_keys` 鍵；寫入時機僅剩 `POST /api/results` 寫入 `results:{fp}` | 杜絕並發寫入衝突（Lost Update），節省 D1/KV 寫入次數與儲存空間。 |
| **資料格式** | 平鋪陣列，每筆帶 UUID `id`，同組其餘 key 填 `error_detail: null` | 動態聚合時使用 `${fp}:${api_key}` 作為渲染 key，每筆皆享有完整的 `error_detail` | 徹底消滅人造 UUID 與假去重 null 欄位。 |

---

## 三、各模組改造詳細規範

### 1. 後端架構（`src/`）

#### 1.1 改造 `src/dead-keys.ts`
- **移除專案**：
  - `collectDeleteIds()`
  - `handleDeleteDeadKey()`
  - `rebalanceErrorDetail()`
  - `areErrorDetailsEqual()`
  - `sameDedupGroup()`
  - `deadKeyScope()`
  - `pruneDeadKeysForSettings()`
  - `syncDeadKeysFromResults()`
  - `readDeadKeys()`
- **保留並改造 `handleGetDeadKeys(request, env)`**：
  1. 通過管理員認證校驗。
  2. 讀取 `app_settings`，取得目前啟用的 `providers`。
  3. 平行讀取各 provider 的 `results:{fp}`。
  4. 從各 `results:{fp}` 的 `invalid_groups` 中提取失敗金鑰，並確保該金鑰仍存在於該供應商目前設定中。
  5. 攤平成前端期望的 `dead_keys: DeadKeyRecord[]` 陣列：
     - `id`: `${fp}:${api_key}`（純供前端 React key 使用）
     - `fp`: `fp`
     - `provider_host`: `extractHost(api_base)` 或 `alias`
     - `api_key`: `api_key`
     - `error_code`: `group.error_code`
     - `error_detail`: `group.error_detail`
     - `error_message`: `group.error_reason`
     - `expired_at`: `results.uploaded_at`
     - `created_at`: `results.uploaded_at`
  6. 回傳 `{ ok: true, dead_keys }`。

#### 1.2 簡化 `src/results.ts`（`handlePostResults`）
- 移除 `syncDeadKeysFromResults()` 呼叫。
- 回傳 JSON 直接移除 `dead_keys_added/removed/updated` 三欄位，並同步刪除 `async_test_keys.py` 讀取它們的 log 區塊（不留相容）。

#### 1.3 簡化 `src/settings-handlers.ts`（`handlePostSettings`）
- 移除 `pruneDeadKeysForSettings()` 與所有涉及 `DEAD_KEYS_KEY` 的讀取與 D1 `db.batch()` / KV `put` 寫入。
- 當刪除供應商卡片（`staleFps`）時，原有的 `DELETE FROM store WHERE k = 'results:${staleFp}'` 會自動清除該供應商的測試結果，失效金鑰亦自然連動清除。

#### 1.4 路由清理（`src/index.ts`）
- 刪除 `app.delete("/api/dead-keys", ...)`。

---

### 2. 前端介面（`frontend/`）

#### 2.1 簡化 `frontend/components/DeadKeysTab.tsx`
- **狀態清理**：刪除 `selectMode`、`selectedIds`、`isConfirmOpen`。
- **方法清理**：刪除 `toggleSelect`、`toggleSelectAll`、`handleHeaderBtnClick`、`handleConfirmDelete`。
- **Props 簡化**：`DeadKeysTabProps` 移除 `onDelete` 與 `onBulkDelete`。
- **DOM 與渲染**：
  - 移除頂部操作按鈕 `#dk-bulk-del-btn`。
  - 表格第一欄固定渲染序號 `<span class="dk-num-cell">{idx + 1}</span>`，標題固定為 `"編號"`。
  - 移除結尾的 `<Dialog id="dkconfirm-overlay">` 彈窗。
  - 移除 `import { Dialog } from "./Dialog";`。

#### 2.2 簡化 `frontend/main.tsx` 與 `frontend/api.ts`
- `frontend/main.tsx`：移除傳入 `<DeadKeysTab>` 的 `onDelete` 與 `onBulkDelete`。
- `frontend/api.ts`：移除 `deleteDeadKey` 方法，以及其在 mock 模式下對 `mock.dead_keys` 的過濾處理。

#### 2.3 樣式清理（`public/`）
- 檢視並清理 `public/style.css`、`public/style-modals.css`、`public/style-rwd.css` 中專為失效金鑰批次刪除與確認彈窗設計的無用樣式。

---

### 3. 測試套件同步（`tests/`）

#### 3.1 `tests/worker.test.mjs`
- 移除測試 `DELETE /api/dead-keys` 單筆與批次刪除的測試案例。
- 移除測試 `rebalanceErrorDetail` 交棒繼承的測試案例。
- 更新/新增：驗證 `GET /api/dead-keys` 會即時根據 `POST /api/results` 寫入的 `invalid_groups` 正確衍生出失效金鑰列表。
- 驗證 `DELETE /api/dead-keys` 回傳 404（路由已拔除）。

#### 3.2 `tests/frontend.test.mjs`
- 移除針對 `#dk-bulk-del-btn`、`btn-danger-solid` 批次刪除按鈕與確認對話方塊的 DOM 存在性與點選斷言。
- 保持對失效金鑰表格欄位、遮罩與複製按鈕的檢查。

---

## 四、分階段執行步驟清單

- [ ] **Step 1：後端核心改造**
  - 修改 `src/dead-keys.ts`：實作基於 `results:{fp}` 的動態衍生 `handleGetDeadKeys`，刪除無用交棒與刪除函式。
  - 修改 `src/results.ts`：移除對帳呼叫。
  - 修改 `src/settings-handlers.ts`：移除設定存檔時的 `dead_keys` 連動修剪。
  - 修改 `src/index.ts`：移除 `DELETE /api/dead-keys` 路由。
- [ ] **Step 2：前端介面瘦身**
  - 重構 `frontend/components/DeadKeysTab.tsx`，純化為唯讀表格。
  - 更新 `frontend/main.tsx`、`frontend/api.ts`，清理呼叫鏈與 Mock 邏輯。
  - 清理無用 CSS 樣式。
- [ ] **Step 3：測試驗證與檔案對齊**
  - 更新 `tests/worker.test.mjs` 與 `tests/frontend.test.mjs`。
  - 執行 `npm test` 確認全數通過。
  - 依規則更新 `docs/decision-*.md` 與 `docs/architecture.md`。
- [ ] **Step 4：正式上線與巡檢重跑**
  - 部署新版本 Workers / 前端。
  - 觸發 GHA 或單機執行一次 `async_test_keys.py` 巡檢，更新線上所有 `results:{fp}`，完成無縫上線。
