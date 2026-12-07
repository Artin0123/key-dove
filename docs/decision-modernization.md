# 架構現代化決策紀錄 (ADR: Modernization Stack)

> 最後更新：2026-11-29
> 維護狀態：已封存（不再更新；已採用並實作）
> 涵蓋範圍：`src/`（Worker 後端）、`frontend/`（前端 UI）、`shared/`（型別與共用工具）、`scripts/`（建置流水線）、`tests/`（自動化回歸測試）

---

## 背景與痛點

專案原先採用純 Vanilla JS 與自製字串拼接指令碼建置 Cloudflare Pages `public/_worker.js`：
1. **建置維護痛點**：舊的 `scripts/build-worker.mjs` 依賴文字正則與字串拼接，各模組全域宣告順序一旦錯位便產生隱蔽的執行時錯誤，且無 Sourcemap 支援。
2. **路由與標頭管理**：手寫正則匹配路由與手動注入安全標頭，缺少現代邊緣 Trie 路由樹與中介軟體標準化生命週期。
3. **SSE 串流解析**：手動用字串 `split("\n\n")` 拼湊 EventStream 資料，遇到跨 TCP 分包、非標準換行符或 Cline 封裝格式時易有邊界解析隱患。
4. **前後端型別脫節**：資料模型在後端物件與前端 DOM 之間無 TypeScript 靜態型別約束，欄位增減依賴手工除錯。
5. **前端維護性**：原前端為 18 支 Vanilla JS 指令碼組成的 DOM 操作，缺乏元件化狀態隔離；但在極度嚴格的 CSP (`script-src 'self'`, `style-src 'self'`) 下，許多熱門框架（如 Alpine.js 或需 `eval` 的微框架）因動態解析 HTML 表示式或寫入內聯 `style=""` 而無法使用。

---

## 現代化技術選型與決策

經審慎評估輕量化、Edge 冷啟動、嚴格 CSP 相容度與持續維護性，採用以下「終極簡約架構」：

### 1. 後端架構：TypeScript + esbuild + Hono + eventsource-parser + Zod
- **TypeScript & esbuild**：
  - 全面以 TypeScript 編寫 `src/*.ts` 與共用型別 `shared/types.ts`。
  - 放棄自製字串拼接，改用業界最速之 `esbuild`（~0.05s 打包），自動產生 Sourcemap，建置檔 `public/_worker.js` 零冗餘執行時開銷。
- **Hono (邊緣首選輕量框架)**：
  - Trie 路由高效分發 `/api/*`、`/proxy/*` 與靜態資源回退。
  - 全域注入標準安全性標頭（CSP, X-Frame-Options, Nosniff 等）。
  - 搭配 `zod` 與 `hono/cookie`，端到端統一驗證與狀態維持。
- **eventsource-parser**：
  - 淘汰手工字串切分，改採標準事件驅動之 `createParser({ onEvent })`，精準重組串流內容、思考標籤與工具呼叫，完全抗跨封包切片。
- **Zod Schema 驗證**：
  - 在 `src/schemas.ts` 定義 `loginBodySchema`、`resultsBodySchema`、`proxyDisableSchema`、`postSettingsBodySchema` 等嚴密規格。

### 2. 前端架構：Preact (TSX) + 原生 `<dialog>` / Popover API
- **為什麼選擇 Preact 而非 Alpine.js**：
  - **嚴格 CSP 零衝突**：Alpine.js 動態評估表示式（需 `unsafe-eval`）且指令底層寫入 `style="display:none"`（違反專案 `style-src 'self'`）。Preact 是純 Virtual DOM 引擎，透過原生 DOM API 動態組裝節點，**100% 免疫 CSP 違規**。
  - **極致體積**：Preact 僅 ~3KB gzipped，比 Alpine.js (~15KB) 更小、啟動更快。
  - **全鏈條 100% TSX 型別推導**：直接共用 `shared/types.ts` 中的 `ProviderConfig`、`AppSettings`、`DeadKeyRecord` 等模型，編譯期即攔截屬性存取錯誤。
- **HTML5 原生 `<dialog>` 與 Popover API**：
  - 封裝 `frontend/components/Dialog.tsx`，以原生 `.showModal()` 與 `.close()` 取代厚重 Modal 模擬層，支援原生 Escape 關閉與 Accessibility。
  - 提示框採用原生 `popover="auto"` 與純 CSS 提示樣式，無多餘套件依賴。

### 3. 完全現代化演進（Direction A 全面落地）
- **徹底廢棄並刪除 `public/js/*.js` 與 `public/app.js`（共 19 支舊檔）**：
  - 專案全面收斂為單一現代前端原始碼架構（`frontend/`），徹底消除「編輯了 TypeScript 又要去維護一份 Vanilla JS」的雙軌同步成本與維護負擔。
- **入口 `public/index.html` 精簡現代化**：
  - 移除原先 730 行包含靜態 Workspace DOM 與 19 個 `<script>` 標籤之雜揉設定。
  - 入口僅保留 `<div id="app" class="app"></div>` 與 `<script type="module" src="/dist/bundle.js"></script>`，由 Preact 完整接管整個單頁應用生命週期。
  - 保留 `<script src="/boot.js"></script>` 作為首屏防閃爍主題與認證提示注入，100% 維持零行內指令碼與零行內樣式的嚴格 CSP 承諾。
- **純函式與工具庫收斂至 `shared/utils.ts`**：
  - 將金鑰遮罩（`maskKey`, `maskKeyMobile`）、字串正規化（`normalizeKeys`, `normalizeModels`, `splitModels`）、相對時間格式化（`proxyTimeLabel`）與搜尋匹配（`findKeysMatches`）等純邏輯全面移入 `shared/utils.ts`，由後端 Worker 與前端 Preact 原生共用。
- **測試套件 `tests/frontend.test.mjs` 全面現代化**：
  - 淘汰舊版對單一長字串切片與字串包含之脆弱測試，改為直接對 `shared/utils.ts` 進行強型別單元測試，並針對 `public/dist/bundle.js` 與 `frontend/` 進行嚴格的 CSP、原生 `<dialog>` 與無失效相依性之回歸斷言。

---

## 保持現狀之剋制設計（嚴禁引入重型套件）

1. **維持使用原生 `fetch` 串接各上游（Google / OpenAI / Anthropic）**：
   嚴禁引入官方 `@googleapis`、`@openai/sdk` 或 `@anthropic-ai/sdk`，避免 Workers bundle 膨脹與記憶體超標。
2. **維持使用原生 Web Crypto API 進行 HMAC-SHA256 驗證**：
   認證模組原生使用 `crypto.subtle` 與 constant-time safe comparison，保持 0 額外重型依賴。
3. **維持單一入口與 Advanced Mode**：
   Cloudflare Pages `public/_worker.js` 單檔輸出，確保 Pages 邊緣路由完全可控。

---

## 驗證與回歸測試結果

- **TypeScript 靜態檢查**：`tsc --noEmit` 0 錯誤。
- **語法與建置**：`node scripts/build.mjs` + `node scripts/check-syntax.mjs` 通過。
- **單元與整合測試**：
  - `npm test`：**87 / 87 項測試全部通過**（包含 Worker 邊界、快照防競態、金鑰輪詢、SSE 重組、Preact 元件與真實資料契約驗證）。
  - `python -m unittest tests/test_async_engine.py`：**8 / 8 項測試全部通過**。
