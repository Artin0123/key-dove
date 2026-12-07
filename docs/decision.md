# 決策說明

> 最後更新：2026-12-07
> 維護狀態：持續維護

**本檔案持續維護**，紀錄「失效金鑰分頁」、「錯誤訊息改造」、「單一 Key 連跑兩輪」、「API 認證」、「KV → D1 與輪詢轉發」以及「直連上游轉發、記憶體快照與 D1 請求紀錄」中各項設計的**取捨理由、實作陷阱與承受代價**。修改上述行為時請同步更新本檔案，並更新檔頭的最後更新日期。

---

## 一、測試結果的錯誤訊息

### 1.1 以供應商原文取代人工歸類文字

- **問題與決策**：原本人工分類標題會讓未預先對應的狀態碼（如 402 餘額不足）全數落入 `Unknown Error`。改為由 `parse_error_body()` ＋ `pick_error_message()` 擷取供應商原文作為 `error_reason`，僅在完全取不到回應本文（如連線失敗）時退回系統說明；同時移除冗餘的逐模型 `failed_models_details`。

### 1.2 解析時機：截斷之前

- **實作陷阱**：早期先執行 `error_body = err[:512]` 再解析，導致超過 512 字元的 JSON（如 OpenAI 401 回應）被切斷而 `json.loads` 失敗、畫面只剩半截原始字串。改為在錯誤本文仍完整時先解析成結構化 `error_detail`，再將其中**每個欄位**限制上限 512 字元；讀取舊版 checkpoint 缺少 `error_detail` 時退回解析 `error_body`／`error`。

### 1.3 分組與去重鍵：`error_code` ＋ 正規化訊息（寫入期整合）

**問題**：供應商常在錯誤訊息的括號附註中嵌入每次請求不同的追蹤資訊（如 `Insufficient Balance (request_id: 2a00d4f3-0b91-4c5f-a0f4-344a088e7551)`）或數值，逐字比對會讓每把 Key 各自成組，只比對 `error_code` 則會把同狀態碼的不同原因誤併；早期針對 Key 片段與 8 位以上 hex ID 的特例規則無法涵蓋帶連字號的 UUID 等常見格式。

**決策**：統一由 `async_test_keys.py` 的 `normalize_message()` 於寫入前計算分組鍵：先忽略 ASCII 括號片段 `(...)`（支援巢狀；若移除後無剩餘文字則保留原文，避免整段都在括號內的不同原因誤併），再將 ASCII 數字 `[0-9]+` 換為 `<n>`（明確不用 `\d`，避免誤處理全形數字）、轉小寫並摺疊空白後比對；移除過於特例的 Key 片段與長 hex ID 遮蔽規則，亦不做非 ASCII 的額外篩選。

- **不採用「取前 X 字元」的原因**：動態片段位置不固定，縮短 X 又會誤併開頭相同的不同原因（如 `deactivated` 與 `suspended`）。
- **可接受副作用**：僅差在括號附註或數字的兩種原因（如 `100/min` 與 `1000/min`）會合併為同一組。

### 1.4 寫入期直接整合為 `invalid_groups`，移除雙語同步負擔

早期採「Python 僅去重 `error_detail`、前端再以同套規則對扁平 `invalid_records` 分組」的兩段式設計，但儲存中仍為每把失敗 Key 重複儲存 `error_reason`（前端實務上只展示每組代表訊息，並未逐 Key 呈現各自原文），且須長期在 Python 與 JS 兩端手動維護逐位元組一致的正則規則。

**決策**：`async_test_keys.py` 直接輸出預先整合好的 `invalid_groups: [{ error_code, error_reason, error_detail, api_keys: [...] }]`：
- **同規則組內去重**：落入相同 `(error_code, normalize_message(error_reason))` 的第 2 把以後 Key（例如 `test (123)` 與 `test (456)`），僅加入該組 `api_keys`，不再重複儲存各自的 `error_reason` 與 `error_detail`（若首筆 Key 無結構化 `error_detail` 而同組後續 Key 有，則自動補上）。
- **不同原因各自獨立保留**：不同狀態碼或正規化後不同的錯誤各自成為獨立群組，完整保留各自的 `error_reason`、`error_detail` 與 `api_keys`。
- **單一真相來源**：移除前端 `public/js/common.js` 的 `normalizeMessage()`；Worker `POST /api/results` 與前端皆直接採用 `invalid_groups`，不保留舊版扁平 `invalid_records` 的相容路徑。
- **承受代價**：若日後調整 `normalize_message()` 規則，已儲存的舊 `invalid_groups` 須待下次重跑才會依新規則重新分組；同組內第 2 把以後 Key 各自的括號附註（如個別 `request_id`）不再留存。

### 1.5 顯示截斷與 `error_code` 來源對齊

群組標題採「`{error_code} {error_reason}`」（狀態碼與訊息間以空格分隔），截斷至 120 字元（完整原文置於 `title` 與詳情視窗），Python 端將 `error_reason` 壓在 200 字元並去除換行。進入備援說明分支時，`error_code` 必須取該備援文字自身的狀態碼，避免併發下先 429 後 401 時顯示成 `429 ... 401`。若該群組無結構化 `error_detail` 但標題因超長被截斷，前端仍會以 `{ message: fullReason }` 呈現 📋 詳情視窗。

---

## 二、失效金鑰分頁（由 `results:{fp}` 衍生的唯讀檢視）

### 2.1 不存、不刪：單一事實來源

**決策**：不再儲存獨立的 `dead_keys` 鍵，也沒有 `DELETE /api/dead-keys`。`GET /api/dead-keys` 每次讀取 `app_settings` 與各卡片（以 `fp` 去重）的 `results:{fp}`，把 `invalid_groups` 攤平成清單；僅保留仍存在於該卡片 Key 清單內的 Key。

- **舊作法的代價**：每次巡檢上傳都要在 `results:{fp}` 之外再讀改寫一包 `dead_keys`（每筆帶 UUID `id`、同組只有一筆持有 `error_detail`、離組時靠 `rebalanceErrorDetail()` 交棒），設定存檔還要再修剪一次；兩份資料可能脫節，單一鍵讀改寫也有 lost update 風險。
- **手動刪除被移除的原因**：使用頻率極低，且刪了之後只要「來源管理」沒有同步移除該 Key，下一輪巡檢就會讓它「復活」，操作與結果矛盾。要丟棄一把 Key 唯一正確的做法是到「來源管理」刪除，此後巡檢不再探測它，檢視自然不再列出。
- **連動清理不需任何程式碼**：刪卡時 `POST /api/settings` 本來就刪 `results:{fp}`；刪 Key 則由讀取時的「仍已設定」過濾處理。
- **欄位**：`id` 為 `${fp}:${api_key}`（僅供前端 React key）；`error_message` 取群組 `error_reason`；`expired_at`／`created_at` 皆取自 `results.invalid_since[api_key]`（見下）；每筆都帶完整 `error_detail`（不再有 `null` 假去重）。
- **「失效時間」＝首次紀錄為失效的日期（`invalid_since`）**：若失效時間隨每日巡檢更新，「時間早於」永遠只剩一天、失去意義，因此把每把 Key 的首次失效日存進**同一份** `results:{fp}` 的 `invalid_since: { [api_key]: ISO }`，不另建第二份 JSON、寫入次數不變。`POST /api/results` 在覆寫前多讀同一鍵一次（讀取量 +1，寫入不變），由伺服器重算：上一輪已在失效清單的 Key 沿用舊日期；新失效的 Key 記當天 00:00 UTC；已恢復的 Key 因 map 每次只依本次報告重建而自動移除，之後再死則重新計算。上傳內容中的 `invalid_since` 一律被覆寫。部署後第一輪巡檢沒有舊 map，所有現存失效 Key 會從該日起算（不做歷史相容，舊 `dead_keys` 的日期不遷移）。
- **邊界行為**：尚未巡檢的卡片不出現；`valid_keys` 恢復的 Key 在下一次上傳後即消失；上傳報告中不在卡片清單的 Key 不顯示；多張卡片共用同一 `fp` 時僅取一份結果、Key 取聯集（實務上設定已禁止重複 `(provider_type, api_base)`）。
- **代價**：讀取從 1 次變成 1 次設定加 N 次結果（N 為供應商數）。寫入端則從每次上傳 2 次降為 1 次，且 `POST /api/settings` 不再寫 `dead_keys`，對 KV 每日 1,000 次寫入上限較友善。
- **一次性遷移已完成（2026-12-05）**：舊 `dead_keys` 的首次失效日期已遷移至各 `results:{fp}.invalid_since` 並刪除舊 `dead_keys` 鍵，一次性遷移指令碼 `scripts/migrate-dead-keys-since.mjs` 與其測試已移除。
- **嚴禁重複供應商**：前端 `saveEditor()` 與後端 `POST /api/settings` 皆拒絕相同 `(provider_type, api_base)` 的重複卡片（`400`），以保證 `fp` 與卡片一一對應。

### 2.2 前端：純唯讀診斷清單

- **常駐篩選與回應式金鑰遮罩**：僅保留「`供應商`」、「`狀態碼`」、「`Key 搜尋`」與「`時間早於`」四項常駐篩選（固定欄寬 `table-layout: fixed`）；第一欄固定為序號「`編號`」，無勾選、無刪除鈕、無確認彈窗。每筆皆必帶整數狀態碼（上游 HTTP 狀態碼、逾時 `499` 或連線異常 `500`）。桌機採用 `maskKey()`（左 6 ＋ 1～3 `*` ＋ 後 3），手機端採用 `maskKeyMobile()`（左 6 ＋ 1～3 `*` ＋ 後 1）；篩選下拉選單依 `fp` 以 `providerFormatLabel()` 呈現「`名稱 - 格式`」，表格欄位維持單卡顯示 `providerDisplayName()`（`別名 || host`）、同主機多卡加註 `名稱 - 格式`。
- **桌機乾淨平面下拉選單增強（手機保留原生）**：`enhanceSelect()` 於桌機漸進強化為 `.custom-select-trigger` 搭配依實測寬度鎖定的 `.custom-select-menu`，手機與觸控端退回原生 `<select>`（樣式比較預覽頁已於 2026-11 移除）。

---

## 三、單一 Key 連跑兩輪、純非串流與狀態簡易化

當供應商只有 1 把 Key 時缺乏交叉驗證，因此設 `runs_per_pair = 2`（兩輪間隔 `SINGLE_KEY_RERUN_DELAY = 2.0` 秒）。

- **為何不用「佇列塞入兩次」**：併發 ≥ 2 時兩輪會同時發出而使 2 秒間隔失效，須在單一 worker 迴圈內依序執行。
- **純非串流與 `2xx`／非 `2xx` 二分法（逾時統一記為 `499`）**：串流模式下不支援串流的端點常回報與總耗時完全相同的假性 TTFT，失去辨別意義；改採純非串流（`stream=False`、Google 改打 `:generateContent`，維持 `TOTAL_TIMEOUT = 20s`），移除 `TTFT_TIMEOUT`、`parse_stream`、`429`/`408` 重試與串流降級，嚴格以 **HTTP `200..299` 且含正文／思考內容為成功**，本機逾時主動切斷統一記為 **`499`**（與 Worker 轉發／手動探測逾時一致），並自結果頁移除 `avg TTFT` 欄。
- **熔斷與本機 `Ctrl+C` 續跑規則**：為避免單一模型權限或配額誤殺整把金鑰，熔斷僅限明確的 **`HTTP 401`**（取消 `403`／`balance`／`quota` 跳過），觸發後立即跳過第二輪與後續模型；移除每 200 筆寫檔與 `/api/checkpoint`，改由單一全域 `/api/run-status`（`test_run_status`）在「`測試結果`」標題旁呈現全域 `⏳ 執行中`（GHA 結束一律透過 `if: always()` 清除並附 `GET` 90 分鐘惰性過期保底），本機執行僅在 **`Ctrl+C` 中斷**時將未完進度存至 `checkpoint.json` 供單機手動重跑接續。

---

## 四、樣本長度上限

`MAX_OUTPUT_TOKENS = 512` 無法約束忽略該參數或另計推理 Token 的供應商。採 `SAMPLE_MAX_LEN = 2048`（`content` 與 `thinking` 分開計算）作為安全網：

- **保留頭尾各 1024 字元**：推理模型結論常落在結尾，只留前段會將最終答案裁切掉。
- **為何不放寬 `MAX_OUTPUT_TOKENS`**：放寬會讓長輸出模型轉為觸發 `TOTAL_TIMEOUT = 20s`，由內容被截斷惡化為整筆逾時失敗。
- **驗證與冪等順序**：`answer_verified` 必須於截斷前以完整回應判斷；帶 `CLIP_MARK` 字串直接原樣回傳，防止舊 checkpoint 恢復匯總時被二次截斷。
- **本機斷點 `401` 續跑保真**：從 `checkpoint.json` 恢復時同步保留該供應商本機紀錄的 `401` 死 Key 集合，並僅清除吻合目前供應商的暫存檔，避免續跑後遺失錯誤碼或誤刪其他供應商中斷檔。

---

## 五、KV 操作稽核

- **寫入量（免費上限 1,000／日）**：單一供應商 600 任務約 5～6 次寫入，10 個供應商每日排程約 60 次（穩定無異動時約 50 次）。
- **讀取量（免費上限 100,000／日）**：KV 模式下無任何背景自動輪詢（無 `setInterval`／`visibilitychange` 更新），僅使用者主動切換／重讀與排程對帳時讀取，10 個供應商每次瀏覽結果頁約 20 次讀取。

---

## 六、API 認證與權限隔離

### 6.1 `GET /api/results` 改為需認證

`results` 含明文 Key，且查詢鍵 `fp = SHA-256(api_base + provider_type)` 皆為公開可窮舉資訊；加上頁面載入本就須先驗證 `/api/settings`，補上 `requireAuth` 屬零功能損失的安全修正。

### 6.2 瀏覽器憑證採用無狀態 HttpOnly Session Cookie

| 候選方案                           | 不採用或採用理由                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `localStorage` ＋ Bearer           | 直接存放 `ADMIN_PASSWORD`，一次 XSS 即永久外洩且無法在網址列直接檢視 API                                                                                                                                     |
| HTTP Basic Auth                    | 缺乏標準登出語意，憑證會被快取至關閉瀏覽器且無法使用 `SameSite`                                                                                                                                              |
| 簽章 Query Token                   | 會暴露於瀏覽器歷史、Referer 與 Cloudflare 存取日誌                                                                                                                                                           |
| Cloudflare Access                  | 強綁 Dashboard 額外設定，GHA 端須改用 Service Token                                                                                                                                                          |
| **無狀態 HttpOnly Cookie（採用）** | XSS 無法竊取、支援即時登出與網址列直開 JSON；採 `<到期毫秒>.<HMAC>` 避免每次請求多讀一次 KV（及受最終一致性影響）。代價是無法個別撤銷單一 cookie，全域撤銷須更換 `ADMIN_PASSWORD` 或調升 `SESSION_VERSION`。 |

`localStorage` 僅保留不具認證效力的 `atk_signed_in` 旗標，供 `index.html` 在首次繪製前預先隱藏登入遮罩避免畫面閃爍；真正驗證於 `bootstrap()` 請求 `/api/settings` 完成。供指令碼與 GHA 使用的 Bearer 路徑維持不變。

### 6.3 CSRF 防護：`SameSite=Strict`

因寫入端點 `request.json()` 不檢查 `Content-Type`（跨站 `<form enctype="text/plain">` 仍可送出 JSON 並帶上 cookie），系統完全依賴 `SameSite=Strict; Path=/api` 阻擋跨站請求攜帶 cookie（代價是從外部站台點連結跳轉 `/api/...` 會見 401，重新整理即可）。

### 6.4 獨立的轉發密碼（`proxy_password`）與設定集中管理

轉發端點須發給外部軟體使用，因此轉發密碼嚴格不可與 `ADMIN_PASSWORD` 相同（存入時與執行期皆拒絕同值）。`proxy_password`、`proxy_fail_threshold` 與 `proxy_max_retries` 統一於前端「`設定`」彈窗管理並存於 `app_settings`，上游逾時固定為系統常數 `60s`（不再使用任何 `PROXY_*` 或 `AI_GATEWAY_*` 環境變數；舊版殘留於 D1 的 `ai_gateway_logs_url`、`ai_gateway_token` 與 `proxy_upstream_timeout_ms` 於 `GET /api/settings` 出口主動剝除，並於下次 `POST /api/settings` 存檔時直接清除）。入站驗證支援 `Authorization: Bearer`、`x-api-key` 與 `x-goog-api-key`。

---

## 七、瀏覽器端防護與設定並發

### 7.1 安全標頭寫入 Worker 出口

Cloudflare `_headers` 檔案不套用於 Pages Functions 回應（且 `env.ASSETS.fetch()` 行為於官方檔案中有衝突），故於 worker 出口統一以 `withSecurityHeaders()` 附加 CSP、`nosniff`、`X-Frame-Options`、`Referrer-Policy` 與 `Permissions-Policy`。

### 7.2 嚴格 CSP 的實作陷阱

- **主題預載指令碼**：將防閃爍 inline script 獨立至 `public/boot.js`，避免每改一行就得重算 CSP hash。
- **禁用 `style=""` 與 CSS 特異性回歸**：將所有行內樣式改為 class（CSSOM `_mirror.style` 不受 CSP 限制）。轉換後 `.topbar-menu-close` 曾因宣告順序早於 `.btn-ghost` 而退回有框按鈕，須提升選擇器特異性為 `.btn-ghost.topbar-menu-close` 才能穩定生效。
- **白名單例外**：`connect-src` 僅放行 `discord.com`／`discordapp.com`（供瀏覽器端測試通知）；`img-src` 須保留 `data:` 以載入 SVG favicon 與下拉箭頭。

### 7.3 設定並發控制與不設登入限流

- **`app_settings` 樂觀鎖**：以 `version` 欄位將跨分頁同時存檔的靜默覆蓋轉為看得見的 `409 Conflict`（前端收到後重拉最新設定）；刻意放行不帶 `version` 的請求以利 `curl` 手動搶修；「`設定`」彈窗僅回傳自身管理的全域／轉發設定欄位避免夾帶過時 `providers[]`。此外，`canonicalProviderForCompare()` 已納入 `test_path` 並移除廢棄的 `gateway_provider`，確保單獨修改 `test_path` 時不會被誤判為 `unchanged: true`。
- **失效清單規模**：由 `results:{fp}` 即時衍生，上限等於來源管理不重複 Key 總數，不會隨天數膨脹，也不需截斷。
- **登入不設速率限制**：WAF 免費版只有 1 條 10 秒窗規則效果極弱，而 KV 計數反而會讓攻擊者用幾百次錯誤登入耗盡每日 1,000 次寫入額度（把認證問題變為可用性故障），故依賴高熵密碼防護。

---

## 八、依賴管理與開發環境注意

專案遵守 `AGENTS.md` 約束，不建立 `wrangler.toml`，所有正式設定皆走 Dashboard；本機執行 `npm run dev` 若遇 `workerd` 支援日期比當天慢一天，須手動補充 `--compatibility-date`。此外本機根目錄執行時若受 `.wrangler/` 殘留快取影響，曾觀察到 `/api/*` 未進 worker 而落入靜態 404 的現象（乾淨目錄下正常），異常時可清理本機狀態後重試。

---

## 九、自訂請求標頭（Custom Headers）

- **陣列格式 `[{ key, value }]`**：維持 UI 輸入順序並避免編輯同名或特殊字元時發生 JSON 鍵衝突。
- **後置覆蓋**：於預設標頭（含協定認證標頭）建立完成後注入，使特殊供應商能覆蓋預設 `User-Agent` 或認證標頭。
- **RFC 7230 與 CRLF 消毒**：前端阻擋不合規範的標頭名稱並移除值內 `\r\n`；Python 端再次過濾並僅略過非法項而不中斷整輪測試。

---

## 十、已知取捨總表

| 取捨專案                    | 採用方案                                                                               | 承受代價                                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 瀏覽器認證與儲存            | HttpOnly Cookie（無狀態 HMAC）                                                         | 依賴 `SameSite=Strict` 防 CSRF；無法撤銷單一 cookie；更換 `ADMIN_PASSWORD` 會使所有已登入瀏覽器失效         |
| 安全標頭位置                | Worker 出口統一附加                                                                    | 多一層包裝（因 `_headers` 對 `_worker.js` 無效）                                                            |
| `app_settings` 並發         | 樂觀鎖 `version` ＋ 409；`proxy_test_models` 獨立拆鍵                                  | 仍存在毫秒級競爭窗，但不再靜默覆蓋；切換測試模型不再誤遞增 `version`                                        |
| 失效金鑰生命週期 | 不儲存，由 `results:{fp}` 即時衍生唯讀檢視 | 不保留已恢復歷史；刪卡時 `results:{fp}` 一併刪除，刪 Key 由讀取時過濾 |
| 錯誤分組與樣本裁切          | Python 寫入期依正規化訊息整合為 `invalid_groups`；樣本各限 2048 字元掐頭留尾           | 僅括號附註或數字不同的原因會合併並僅保留首筆代表訊息；改規則須待下次重跑生效；超長回應中段省略               |
| 單一 Key 測試次數           | 純非串流連跑兩輪；`Ctrl+C` 本機斷點＋全域 `run-status`                                 | 單 Key 供應商請求數加倍；正常跑完不寫進度檔，改靠全域執行狀態指示與 90 分鐘過期保底                         |
| 儲存後端預設值              | 未填 `STORAGE_BACKEND` ＝ `d1`                                                         | KV 模式隱藏並停用「輪詢轉發」與「請求紀錄」（回 `503 PROXY_DISABLED`）                                      |
| `store`、`key_state` 與日誌 | `store` 存 JSON、`key_state` 存帳本、`proxy_logs` 存轉發日誌（上限 9,990 筆）           | 全透過 `db.batch()` 交易執行；`proxy_logs` 不建次要索引以消除寫入放大，列表查詢掃描最多 9,990 列             |
| 轉發與手動探測通道          | Worker 直連供應商 `api_base`（`redirect: "manual"` ＋ 剝除 `Location`）                | 省去 AI Gateway 中繼延遲與雙邊重複設定；3xx 一律視為失敗換金鑰，不跟隨跨網域重新導向                            |
| 記憶體快照與 `last_used_at` | 10s Soft TTL / 60s Hard TTL 快照 ＋ 游標輪詢 ＋ 60s D1 寫入節流                        | 多邊緣節點間 `last_used_at` 與禁用狀態最多有 10 秒軟同步窗，換取熱路徑零同步 D1 查詢與極低寫入額度消耗      |
| 請求紀錄與串流重組          | `response.body.tee()` 背景重組 SSE ＋ Base64 省略 ＋ `65,536` 字元頭尾裁切             | 首位元組零阻塞，但客戶端若中途斷流則僅紀錄已產出片段；超長回應與大型圖片 Base64 不保留完整原文                |

---

## 十一、KV → D1 與輪詢轉發基礎演進（2026-11-09 至 2026-11-22）

- **預設採用 D1 ＋ `db.batch()` 原子設定同步**：設定儲存（`app_settings`）、過時 `results:{fp}` 清除與 `key_state` 增刪透過單一 `env.DB.batch([...])` 原子交易一次完成，失敗直接回滾。
- **非 2xx 單一失敗規則與手動探測（「`only reply 1.`」、成功立即恢復）**：不同供應商對無效金鑰回傳碼不一（Google 常回 400），轉發重試維持非 2xx 即換金鑰。手動「`測試`」採用最小非串流探測（提示詞 `"only reply 1."`、`max_tokens: 8`／`maxOutputTokens: 8`，淺合併 `extra_body`），收到 2xx 即將 `fail_count = 0, disabled = 0`。
- **移除 `ollama` 與統一 `google` 格式命名**：`PROVIDER_TYPES` 與前後端／Python 指令碼統一採用 `openai`、`google`、`anthropic`；`google` 自動補全 `/v1beta/models/{model}:generateContent`，`openai` 與 `anthropic` 必填相對路徑 `test_path`。
- **「`輪詢轉發`」只看 `alias`（`enabled: false` 僅跳過每日排程）**：未設定 `alias` 的供應商不進入轉發清單；已設 `alias` 者即使 `enabled: false` 仍可正常轉發與手動測試。金鑰上限每家 999 支（`MAX_PROVIDER_KEYS = 999`），統計以獨立綠／紅膠囊呈現，每頁 9 張小卡搭配支援滾輪與跳頁的 `.proxy-pagination` 控制元件。

---

## 十二、移除 AI Gateway、記憶體快照輪詢與 D1 請求紀錄（2026-11-23）

### 12.1 為什麼移除 Cloudflare AI Gateway 改採 Worker 直連上游？

- **問題**：原架構強制所有轉發與手動測試先繞經 Cloudflare AI Gateway（`custom-{alias}`），管理員每新增一家供應商都必須同時在網頁背景與 Cloudflare Dashboard 兩邊重複設定 `base_url` 與 `slug`，且多一跳中繼延遲與額外權杖維護成本，而 AI Gateway Logs 本身又有查詢筆數與欄位限制。
- **決策**：移除 `ai_gateway_logs_url`、`ai_gateway_token`、`cf-aig-*` 標頭與「`Gateway 紀錄 ↗`」外連，改由 Worker 直接請求供應商 `api_base`，並在 D1 內自建完整的 `proxy_logs` 與第五個導覽分頁 **「`請求紀錄`」**。
- **清理舊欄位**：不再於 `POST /api/settings` 保留舊版 `ai_gateway_logs_url`／`ai_gateway_token` 或回退讀取 `app_settings.proxy_test_models`；`GET /api/settings` 仍主動剝除殘留的 `ai_gateway_*`，下次存檔即自動清乾淨。

### 12.2 直連模式的安全邊界：`api_base` 驗證、`redirect: "manual"` 與在途禁用保護

- **`api_base` 與路徑儲存期／轉發期限制**：前後端同步攔截非 `https://` 網址（僅允許本機開發 `http://127.0.0.1`、`http://localhost`、`http://[::1]`），並禁止夾帶 userinfo、`?query`、`#fragment`、路徑穿越片段（`..` / `%2e`）、內網保留 IP 字面量及指向目前代理站台自身的網域（防止遞迴扇出）；`test_path` 與 `/proxy/{alias}/...` 子路徑亦同步阻擋路徑穿越。
- **禁止自動跟隨 3xx 重新導向**：標準 `fetch` 預設跟隨 301/302 時可能將 `Authorization` 標頭洩漏給第三方主機或導向內網位址。故 `/proxy/{alias}/...` 與 `/api/proxy/test` 一律設 `redirect: "manual"`，將 3xx 視為非 2xx 失敗計數並換下一把金鑰，且在 `DROP_UPSTREAM_HEADERS` 剝除 `location` 標頭。
- **在途 2xx 不覆蓋併發禁用**：正常轉發絕不挑選 `disabled = 1` 的金鑰；若某把金鑰在請求飛行途中被管理員按「禁用」（或由背景更新同步為已禁用），該筆飛行中請求完成 2xx 時，`stageProxyKeySuccess()` 與底層 SQL（`CASE WHEN disabled = 0 THEN 0 ELSE fail_count END`）只會在未禁用時歸零 `fail_count`，**絕不將 `disabled` 清回 `0`**，避免吃掉管理員的手動禁用操作。

### 12.3 記憶體快照（Soft/Hard TTL + Epoch 防回寫）、游標輪詢與秒級「最近使用」跳動

- **消除熱路徑同步 D1 往返**：過往每筆 `/proxy/*` 都要先查 `store('app_settings')` 再跑 `UPDATE key_state ... RETURNING`，每筆請求固定消耗多次同步 D1 讀寫與邊緣往返延遲。改以 `WeakMap(env.DB)` 維護單執行體快照：冷啟動僅用 **1 次 `db.batch()`**（含首次 DDL 初始化、`store` 與 `key_state`），10 秒內零查庫，10～60 秒回傳快取並在 `ctx.waitUntil` 背景做增量更新（`updated_at >= keyStateSeen - 2000`），60 秒以上才同步更新；透過 `localMutatedAt` 防止舊列覆寫本機新狀態，並以遞增 `epoch` 防止 `invalidateSnapshot()` 作廢期間的在途舊查詢回寫過期設定。
- **秒級即時跳動與 `?since_seq=` 原地 DOM 同步**：
  - 過往「最近使用」在 60 秒內固定顯示靜態的 `60 秒前`，無法看出哪把金鑰剛被外部軟體呼叫。現改為 `1 秒前`～`59 秒前` 即時倒數：當使用者停留在「`輪詢轉發`」且頁籤可見時，前端於目前頁有 60 秒內時間戳時啟動 `1000ms` 按需更新（滿 1 分鐘降頻至每 60 秒、全為「從未」時零重繪），搭配每 `5000ms` 呼叫一次 `GET /api/proxy/state?since_seq=<seq>`（附 `inFlight` 防重入鎖）。
  - 若期間無任何轉發或帳本異動，Worker 比對記憶體 `stateSeq` 未變即以 **0 次 D1 查詢**直接回傳 `{ ok: true, unchanged: true, state_seq }`；若僅 `last_used_at` 或未達禁用門檻的 `fail_count` 變動，前端直接在現有卡片節點上原地更新文字與屬性，不重建 `innerHTML` 或分頁輸入框焦點。
  - D1 的 `key_state.last_used_at` 則以 60 秒節流寫入，兼顧 UI 秒級即時感與免費版 D1 寫入配額。

### 12.4 獨立 `proxy_test_models`（JSON1 原子更新）與批次測試單次提交（`test-commit`）

- **`proxy_test_models` 拆出 `app_settings` 並採 SQLite JSON1 原子更新**：過往儲存測試模型會改寫整包 `app_settings` 並遞增 `version`，若管理員同時在另一分頁編輯「來源管理」就會無故撞上 `409 Conflict`。拆為獨立鍵 `store('proxy_test_models')` 並透過 `json_set` / `json_remove` 單鍵原子更新後，不僅不會遞增 `version`，跨執行體併發修改不同供應商的測試模型也不會互相覆寫。單卡測試直接在 `/api/proxy/test` 的 `db.batch()` 內順帶寫入，批次測試則平行呼叫 `/api/proxy/test-model`。
- **取消首把單獨等待、改採 `defer_write: true` ＋ `POST /api/proxy/test-commit`**：批次測試不再先單跑第 1 把金鑰，直接以併發池平行探測全部目標金鑰（各探測請求帶 `defer_write: true`，僅回傳預估計數、不寫 D1；若因本機網路或前置驗證錯誤未實際發出上游探測，標記 `probeSkipped` 不計入扣點），待整批完成後由 `/api/proxy/test-commit` 以**單一 `db.batch()`**（每 90 個 ID 分塊 `IN (...)`）一次寫入 D1 並同步記憶體快照。

### 12.5 D1 `proxy_logs` 設計取捨：零次要索引、無篩選主鍵直掃、列表遮罩最小揭露與串流保護

- **零次要索引 ＋ 無篩選主鍵快速路徑（9,990 筆上限，前端每頁 10 筆 × 最多 999 頁，超出自動清除）**：在 D1 計費模型中，每多建一個次要索引，每次 `INSERT` 與清理 `DELETE` 都會額外計入索引列寫入。`proxy_logs` 僅保留 `id INTEGER PRIMARY KEY`（SQLite rowid 別名），每筆嘗試（含換金鑰重試的每一次請求）皆獨立寫入一筆紀錄（我們主動切斷逾時記為 `499`、網路連線失敗記為 `502`），每滿 50 筆在同一個背景 `db.batch()` 內順手執行 `DELETE ... ORDER BY id DESC LIMIT -1 OFFSET 9990` 自動清除舊紀錄（不設手動清空紀錄或清除篩選按鈕）。無篩選條件時直接以主鍵倒序讀取最新 9,990 列（省略大欄位），並以最新主鍵 `headId` 校驗記憶體 `logFacets` 快取；前端完成 `alias`、`status`（`全部`／`成功`／`失敗`／指定狀態碼）、`key`（同時匹配明文與遮罩）、`model` 與 `to_ts`（時間早於）過濾與每頁 10 筆分頁。表格欄位統一按「時間、供應商、狀態碼、模型、金鑰、耗時、串流（✓/✗）、詳情（標題置中）」順序呈現；詳情頁最上方獨立框格顯示「請求格式」、「請求上游」完整網址與來訪「User Agent」，中段資訊格在「時間」後緊接顯示來訪「來源 IP」（優先取 `cf-connecting-ip`，回退 `x-forwarded-for` / `x-real-ip`），外部表格耗時僅顯示總耗時，非串流請求的 TTFB 固定顯示為 `-`（如 `- / 610 ms`），下方面板標題採用直觀中文「請求內容」與「回應內容」（不重複顯示獨立紅色錯誤橫幅）。
- **列表僅揭露遮罩金鑰，按需取回明文**：`GET /api/proxy/logs` 列表回應只含 `key_masked`、不回傳明文 `api_key`；點選複製鈕時前端優先從本機已載入設定秒級匹配明文，若該金鑰日後已從設定刪除，才以 `?id=` 單筆端點按需取回歷史明文複製。
- **二進位零緩衝直通與 SSE 串流 `tee()` 重組**：音訊／圖片／影片／PDF 等二進位回應直接原樣串流給客戶端、不呼叫 `tee()` 緩衝進記憶體；非 SSE 文字回應限制最多讀取 2 MB；SSE 回應利用 `response.body.tee()` 零延遲串流，背景分支正規化跨封包 `\r\n` 並重組 OpenAI Chat、OpenAI Responses、Anthropic Messages 與 Google Gemini 的 `content`、`thinking`、`tool_calls`、`finish_reason` 與 `usage`（附帶累積長度軟上限防止超長串流撐爆 Worker 128 MB 記憶體）。
- **Payload 去敏與金鑰遮蔽**：`sanitizeLogBody()` 先將超長 `data:...;base64,...` 與 `"data":"..."` 替換為 `<base64 omitted (...)>`，再對超過 `65,536` 字元的本文保留頭尾各 `32,768` 字元，並透過 `scrubSecrets()` 將錯誤摘要與錯誤回應本文（`res_body`）中可能回顯的明文 API Key 統一遮罩為 `maskKey()`。

---

## 十三、測試結果卡片整合與 Models 一行一個／999 上限（2026-11-26）

- **結果頁合併為三段式（`API Keys` → `模型` → `模型效能`）**：將原先拆散的「`有效 Key`」＋「`失效 Key`」合併為「`API Keys`」，「`有效模型`」＋「`失效模型`」合併為「`模型`」。兩者標題右側固定以綠／紅雙膠囊呈現 `(有效) (無效)` 數量；區內一律沿用伸縮卡片（`.inv-group`），卡片標頭不放複製鈕，其中有效 Key 群組標題固定為 `2XX`、不顯示詳情鈕，`API Keys` 展開後改於每列右側提供一筆一顆複製鈕；`模型` 區內「`有效`」與「`失效`」各成一張卡片且列表採一行一個，移除原先僅供結果頁使用的 `.result-lined-editor` 行號文字框。
- **固定 3 位數膠囊寬度與置中對齊**：所有計數膠囊（`.badge-count`，包含區段標題雙膠囊與各伸縮卡片數字）採 `tabular-nums` 置中對齊與 `min-width: calc(3ch + 1.2em + 2px)`，配合供應商 999 上限確保 1～3 位數不會推擠相鄰膠囊或卡片按鈕。
- **`模型` 改採 `\n` 儲存、999 上限與編輯器中文化**：編輯器仍同時接受逗號或換行輸入，但前後端正規化（`normalizeModels()` / `normalizeModelsString()`）改為統一存為 `\n` 分隔（與 `keys` 一致，不保留舊版逗號寫入驗證與向後相容），並在前後端同步強制每家供應商最多 999 個不重複模型；供應商編輯器除 `API Keys` 與 `API Base URL` 外，其餘欄位標題統一改為中文（「`介面格式`」、「`模型`」、「`額外請求體`」、「`請求標頭`」、「`最大併發`」），應用設定的「`代理轉發密碼`」同步改稱「`代理轉發金鑰`」。

---

## 十四、介面佈局收斂、表格換頁與請求紀錄 9,990 筆上限（2026-11-30）

- **表格改為換頁分頁、每頁最多 10 筆、移除內部捲軸**：
  - 「失效金鑰」與「請求紀錄」表格不再以容器 `max-height` 配內部垂直捲軸瀏覽，改由表格下方的換頁鈕（`<StepperPagination>`，包在 `.table-pager`，靠右對齊 `justify-content: flex-end`）分頁，每頁最多 10 筆；篩選條件一變即自動回到第一頁，失效金鑰的「編號」欄以全清單序號遞增（第 2 頁第一列為 11），不因換頁重計。
  - 換頁鈕僅在超過 10 筆（`totalPages > 1`）時顯示，未滿一頁時隱藏；間距由 `.table-pager` 的 `margin-top: 1rem` 提供，`.table-pager .proxy-pagination`（`margin-top: 0; justify-content: flex-end`）歸零自身 margin 並靠右，與內容區塊右緣切齊。
  - **內部換頁不干預捲動（以瀏覽器自然行為為準）**：換頁重繪時不做任何 scrollTop 讀寫——等高滿頁瀏覽器本就自然保持位置（實測 scrollTop 243 換頁後仍 243），切到不滿 10 筆的短末頁時內容變短，自然 clamp 到可捲動最大值（實測 118/118），屬物理上無法避免的必然。切換頂部分頁（`handleTabChange`）拉回頂端的既有行為不變。曾短暫引入 `useWorkspaceScroll` 在換頁前後紀錄還原 scrollTop，後紵實測發現其唯一可觀察效果只是掩蓋「程式化點選畫面外按鈕觸發 focus 捲動」的測試假象（真實點選時換頁鈕必在可視區內，不會發生），故移除，回歸零干預。
  - 移除 `#dk-table-wrap`／`#logs-table-wrap` 的 `thead`／`tbody` `display: block` 切分、`max-height: calc(20 * 2.65rem)` 與 `scrollbar-gutter: stable` 等捲軸樣式，表格回復正常 table 佈局；窄螢幕時僅保留橫向捲動（`overflow-x: auto`）供 `min-width` 表格使用。
- **請求紀錄上限收斂為 9,990 筆與前端換頁**：
  - 將 D1 `proxy_logs` 總筆數上限由 999 筆擴充至 9,990 筆（`PROXY_LOGS_CAP = 9990`），背景清理改為 `DELETE ... OFFSET 9990`（每滿 50 筆順帶執行）；9,990 刻意對齊前端每頁 10 筆 × 換頁頁碼輸入 3 位數上限的 999 頁，輸入框打字可直達任何一頁，不需按下一頁或滾輪補位。
  - 列表一次回傳全部最新 9,990 筆（`PROXY_LOGS_PAGE_SIZE = 9990`、單頁），「請求紀錄」前端以 `LOGS_PAGE_SIZE = 10` 分頁渲染（描述文字同步為「最多保留 9990 筆」），換頁鈕位於表格下方靠右，與「失效金鑰」一致。
- **輪詢轉發控制列收進工具列與分頁按鈕下移（2026-12-04）**：
  - 「測試有效金鑰」、「測試無效金鑰」、「恢復所有金鑰」按鈕移入工具列第二行（`.proxy-toolbar-row--model`）內、位於「金鑰狀態」右側並靠右對齊（`margin-left: auto`），取消原先獨立的 `.proxy-actions-bar` 橫條；分頁按鈕移至卡片網格下方靠右（包在 `.table-pager`，id 為 `proxy-pagination-wrap`），僅當該供應商之有效／無效金鑰總數達到 10 支以上（`sortedKeys.length >= 10`）時才顯示，未滿 10 支時隱藏；末頁只顯示實際卡片，不補佔位卡。
  - 請求紀錄列表與詳情彈窗的「串流」欄統一改為綠勾 `✓`（`.ok`）／灰叉 `✗`（`.na`）與「測試結果」的「答案驗證」一致；狀態碼（列表 `.log-status` 與詳情 `.logdetail-meta-val`）僅以語意色區分成功／失敗，不額外加粗，讓同區塊字重保持一致。
  - 浮動回到頂部按鈕（`.btn-scroll-top`）微調至更靠內側與上方位置（手機端避開底部換頁鈕），並於捲動停止 `2.2s` 後自動淡出隱藏，再次捲動即重現（滑鼠懸停／鍵盤聚焦時暫停隱藏，觸控點選不卡住懸停狀態）。
- **細節語意與樣式全面同步**：
  - 失效金鑰 KEY 欄位包裝回 `<code class="dk-key-cell">`，空錯誤訊息顯示為語意化 `<span class="na">(none)</span>`。
  - 供應商格式全域統一為 `供應商 (格式)`（如 `dashscope (openai)`），涵蓋失效金鑰與請求紀錄之下拉選單及表格。
  - 測試結果 API Keys 群組固定依狀態碼由小到大排序（`2XX` → `401` → `402` → `429` → 非數字狀態碼 `-`），狀態碼置中對齊（`.inv-group-code`）並以垂直分隔線（`.inv-group-sep`）隔開錯誤訊息；供應商編輯器之「額外請求體」JSON 即時狀態提示簡化為 `有效`／`無效`。
  - 應用設定與供應商儲存維持原版安靜體驗，移除存檔時多餘的 Toast 提示。
  - 應用設定 Discord Webhook 測試改由按鈕切換文字狀態（「傳送中...」／「傳送成功！」），錯誤訊息拋至底部 `#settings-error`，徹底移除破壞排版的行內小字。
  - 日期過濾器嚴格過濾非數字字元，自動正規化與補斜線，避免格式錯誤。
- **頂部分頁按鈕常駐粗體（`font-weight: 600`）**：雅黑 Regular 的「效」字形墨跡天生略高於相鄰字，在 125%/150% 顯示縮放的分數畫素下會現形 1px 跳升（實測 21px 下失效金鑰為 5/4/5/5，請求紀錄落差達 2px）；Bold 輪廓等高（實測分別為 4/4/4/4 與 4/4/5/5，各組落差均不增）。改將 `.tab-btn` 固定為 `font-weight: 600` 並移除 `.tab-btn.active` 的重複宣告，未選／選中改以顏色與背景區分；`text-rendering: geometricPrecision` 實測無效，原因是輪廓差異而非網格適配。

---

## 十五、換頁鈕移至表格／卡片下方靠右，末頁留白補足高度差（2026-12-03）

- **換頁鈕移至內容下方靠右，取代原本「篩選面板與表格中間」與「控制列左側」的位置**：三個分頁（「失效金鑰」、「請求紀錄」表格與「輪詢轉發」卡片網格）的換頁鈕統一移到內容區塊下方，靠右對齊（`justify-content: flex-end`；表格側包在 `.table-pager`；卡片側同包在 `.table-pager`、`id="proxy-pagination-wrap"`，與右側批次操作按鈕同一條右緣線）。理由：翻到最後一頁時使用者視線已落在內容底部，操作目標（下一頁／回上一頁）就在剛讀完的內容正下方，比先捲回表格上方的換頁鈕更近；靠右與同頁其他操作（批次按鈕、卡片上的操作鈕）視覺動線一致，也讓三個分頁的操作位置統一。窄螢幕（≤640px）時沿用既有置中規則（`.table-pager .proxy-pagination { justify-content: center }`）。
- **末頁只顯示實際內容，以量測留白維持換頁鈕位置**：表格／卡片在末頁只包實際列數／張數，不塞任何假的空列或佔位卡；表格（卡片網格）與換頁鈕之間補一塊純留白的 `<div class="table-pager-spacer" aria-hidden="true">`，高度由 DOM 實測，讓換頁鈕在滿頁與短末頁的位置完全一致：
  - 表格（`DeadKeysTab`／`LogsTab`）：留白 = （`DEAD_KEYS_PAGE_SIZE／LOGS_PAGE_SIZE` − 當頁列數）× 標準列高，列高取首列（非末列）實測——`tr:last-child td` 免下邊框使末列稍矮（實測 0.5px），以平均列高估算會把這個折扣攤進每列而差 0.5px，取標準列高才與滿頁逐畫素一致；單列的末頁（如 11 答資料的第 2 頁）沿用前一頁量到的標準列高（第 1 頁必為滿頁，必先量到）；
  - 卡片（`ProxyTab`）：留白 = 滿頁網格高度 − 當頁網格高度，欄數取 `getComputedStyle(grid).gridTemplateColumns` 實測，列數 = ceil(9／欄數)、ceil(當頁張數／欄數)，滿頁高度 = max(當頁網格框高, 滿頁自然高度)——當頁被 `min-height: 480px` 撐開時兩頁同高、留白為 0，不需另外讀取該常數；
  - `.proxy-key-grid` 的 `margin-bottom` 歸零，網格與換頁鈕的間距一律由換頁鈕自身的 `margin-top: 1rem` 提供，滿頁／短末頁的間距計算才會完全對稱；
  - 留白在 render 期以 ref 快取的量測值同步算出，useLayoutEffect 只負責量測與修正，並以 `ResizeObserver` 在視窗縮放、字型變動後重測；環境不支援（Node 測試 mock）時安全歸零。曾把留白寫在 useLayoutEffect 量測後才補：換頁瞬間會先出現「短內容＋無留白」的中間佈局，量測的 getBoundingClientRect 強制 reflow 時瀏覽器把捲動位置 clamp 上拉（實測切到末頁焦點往上跳）；改為 render 期就帶上正確的留白後，換頁前後內容等高，捲動自然不動。
  - 曾實作「末頁以 `visibility: hidden` 佔位列（`.table-row-filler`）／佔位卡（`.proxy-key-card--filler`）補滿整頁高度」，因需求「只顯示有紀錄的內容、不塞空欄位」而改為本留白作法：表格外框與卡片網格緊包實際內容，不殘留「看得到框、看不到內容」的空白區域，DOM 也不多出假的列／卡；留白是純粹的背景空白，兼顧換頁鈕位置固定。
