# 決策說明

> 最後更新：2026-12-09
> 維護狀態：持續維護

**本檔案持續維護**，按主題紀錄各項設計的**取捨理由、實作陷阱與承受代價**（機制的完整運作方式見 [architecture.md](./architecture.md)）。修改錯誤分組、失效金鑰、單一 Key 重跑、樣本裁切或認證等行為時，請同步更新對應章節並更新檔頭日期。

---

## 一、測試結果的錯誤訊息

### 1.1 以供應商原文取代人工歸類文字

- **問題**：人工分類標題會讓未預先對應的狀態碼（如 402 餘額不足）全數落入 `Unknown Error`。
- **決策**：由 `parse_error_body()` ＋ `pick_error_message()` 擷取供應商原文作為 `error_reason`，僅在完全取不到回應本文（如連線失敗）時退回系統說明；同時移除冗餘的逐模型 `failed_models_details`。

### 1.2 解析時機：截斷之前

- **陷阱**：早期先執行 `error_body = err[:512]` 再解析，導致超過 512 字元的 JSON（如 OpenAI 401 回應）被切斷而解析失敗、畫面只剩半截原始字串。
- **決策**：在錯誤本文仍完整時先解析成結構化 `error_detail`，再將其中**每個欄位**限制上限 512 字元；讀取舊版 checkpoint 缺 `error_detail` 時退回解析 `error_body`／`error`。

### 1.3 分組與去重鍵：`error_code` ＋ 正規化訊息

- **問題**：供應商常在錯誤訊息的括號附註嵌入每次不同的追蹤資訊（如 `Insufficient Balance (request_id: 2a00...)`），逐字比對會讓每把 Key 各自成組；只比 `error_code` 又會把同狀態碼的不同原因誤併。早期針對 Key 片段與 8 位以上 hex ID 的特例規則無法涵蓋帶連字號的 UUID 等常見格式。
- **決策**：由 `async_test_keys.py` 的 `normalize_message()` 於寫入前計算分組鍵——先忽略 ASCII 括號片段 `(...)`（支援巢狀；移除後無剩餘文字則保留原文，避免整段都在括號內的不同原因誤併），再將 ASCII 數字 `[0-9]+` 換為 `<n>`（明確不用 `\d`，避免誤處理全形數字）、轉小寫並摺疊空白後比對；移除特例遮蔽規則。
- **不採「取前 X 字元」的原因**：動態片段位置不固定，縮短 X 又會誤併開頭相同的不同原因（如 `deactivated` 與 `suspended`）。
- **可接受副作用**：僅差在括號附註或數字的兩種原因（如 `100/min` 與 `1000/min`）會合併為同一組。

### 1.4 寫入期直接整合為 `invalid_groups`，移除雙語同步負擔

- **問題**：早期採「Python 僅去重、前端再以同套規則對扁平 `invalid_records` 分組」的兩段式設計，儲存中仍為每把失敗 Key 重複儲存 `error_reason`（前端實務上只展示每組代表訊息），且須長期在 Python 與 JS 兩端手動維護逐位元組一致的正則。
- **決策**：`async_test_keys.py` 直接輸出預先整合好的 `invalid_groups: [{ error_code, error_reason, error_detail, api_keys }]`：
  - 落入相同 `(error_code, normalize_message(error_reason))` 的第 2 把以後 Key 僅加入該組 `api_keys`，不再重複儲存各自的 `error_reason`／`error_detail`（若首筆 Key 無 `error_detail` 而同組後續 Key 有，自動補上）。
  - 不同狀態碼或正規化後不同的錯誤各自成為獨立群組，完整保留各自欄位。
  - **單一真相來源**：移除前端 `normalizeMessage()`；Worker 與前端皆直接採用 `invalid_groups`，不保留舊版扁平 `invalid_records` 相容路徑。
- **承受代價**：調整 `normalize_message()` 規則後，已儲存的舊 `invalid_groups` 須待下次重跑才會重新分組；同組內第 2 把以後 Key 各自的括號附註（如個別 `request_id`）不再留存。

### 1.5 顯示截斷與 `error_code` 來源對齊

- 群組標題採「`{error_code} {error_reason}`」，截斷至 120 字元（完整原文置於 `title` 與詳情視窗）；Python 端將 `error_reason` 壓在 200 字元並去除換行。
- **陷阱**：進入備援說明分支時，`error_code` 必須取該備援文字自身的狀態碼，避免併發下先 429 後 401 時顯示成 `429 ... 401`。
- 若群組無結構化 `error_detail` 但標題因超長被截斷，前端仍以 `{ message: fullReason }` 呈現詳情視窗。

---

## 二、單一 Key 連跑兩輪、純非串流與狀態簡易化

- **單金鑰連跑兩輪**：單一 Key 的供應商缺乏交叉驗證，故設 `runs_per_pair = 2`（間隔 2.0 秒）。**不採「佇列塞入兩次」**：併發 ≥ 2 時兩輪會同時發出而使間隔失效，須在單一 worker 迴圈內依序執行。
- **純非串流與二分法判定**：串流模式下不支援串流的端點常回報與總耗時相同的假性 TTFT，失去辨別意義。改採純非串流（`stream=False`、Google 改打 `:generateContent`，維持 `TOTAL_TIMEOUT = 20s`），移除 `TTFT_TIMEOUT`、串流降級與 `429`/`408` 重試，嚴格以 **HTTP `200..299` 且含正文／思考內容為成功**，本機逾時主動切斷統一記為 **`499`**（與 Worker 轉發／手動探測一致），結果頁移除 `avg TTFT` 欄。
- **熔斷僅限 `HTTP 401`**：為避免單一模型權限或配額誤殺整把金鑰，熔斷僅限明確 401（取消 `403`／`balance`／`quota` 判死），觸發後立即跳過第二輪與後續模型。
- **全域執行狀態取代逐筆寫檔**：移除每 200 筆寫檔與 `/api/checkpoint`，改由單一全域 `/api/run-status` 呈現 `⏳ 執行中`（GHA 結束一律以 `if: always()` 清除，附 `GET` 90 分鐘惰性過期保底）；本機執行僅在 **`Ctrl+C` 中斷**時將未完進度存至 `checkpoint.json` 供手動續跑，且從 checkpoint 恢復時同步保留該供應商的 401 死 Key 集合、僅清除吻合目前供應商的暫存檔，避免續跑後遺失錯誤碼或誤刪其他供應商中斷檔。

---

## 三、樣本長度上限

`MAX_OUTPUT_TOKENS = 512` 無法約束忽略該參數或另計推理 Token 的供應商，故採 `SAMPLE_MAX_LEN = 2048`（`content` 與 `thinking` 分開計算）作為安全網：

- **保留頭尾各 1024 字元**：推理模型結論常落在結尾，只留前段會裁掉最終答案。
- **不放寬 `MAX_OUTPUT_TOKENS` 的原因**：放寬會讓長輸出模型轉為觸發 `TOTAL_TIMEOUT = 20s`，由內容被截斷惡化為整筆逾時失敗。
- **驗證與冪等順序**：`answer_verified` 必須於截斷前以完整回應判斷（先對完整文字檢核 `"323"`）；帶 `CLIP_MARK` 字串直接原樣回傳，防止舊 checkpoint 恢復匯總時被二次截斷。

---

## 四、自訂請求標頭（Custom Headers）

- **陣列格式 `[{ key, value }]`**：維持 UI 輸入順序，避免編輯同名或特殊字元時發生 JSON 鍵衝突。
- **後置覆蓋**：於預設標頭（含協定認證標頭）建立完成後注入，使特殊供應商能覆蓋預設 `User-Agent` 或認證標頭。
- **RFC 7230 與 CRLF 消毒**：前端阻擋不合規範的標頭名稱並移除值內 `\r\n`；Python 端再次過濾，僅略過非法項而不中斷整輪測試。

---

## 五、失效金鑰分頁（由 `results:{fp}` 衍生的唯讀檢視）

### 5.1 不存、不刪：單一事實來源

- **決策**：不儲存獨立的 `dead_keys` 鍵，也沒有 `DELETE /api/dead-keys`。`GET /api/dead-keys` 每次讀取 `app_settings` 與各卡片（以 `fp` 去重）的 `results:{fp}`，把 `invalid_groups` 攤平成清單，僅保留仍存在於該卡片 Key 清單內的 Key。
- **舊作法的代價**：每次巡檢上傳都要在 `results:{fp}` 之外再讀改寫一包 `dead_keys`（每筆帶 UUID `id`、同組僅一筆持有 `error_detail`、離組時靠交棒），設定存檔還要再修剪一次；兩份資料可能脫節，單一鍵讀改寫也有 lost update 風險。
- **手動刪除被移除的原因**：使用頻率極低，且刪了之後只要「來源管理」沒有同步移除該 Key，下一輪巡檢就會讓它復活，操作與結果矛盾。要丟棄一把 Key 的唯一正確做法是到「來源管理」刪除，此後巡檢不再探測、檢視自然不再列出。
- **連動清理零程式碼**：刪卡時 `POST /api/settings` 本來就刪 `results:{fp}`；刪 Key 由讀取時的「仍已設定」過濾處理。
- **欄位**：`id` 為 `${fp}:${api_key}`（供前端 React key）；`error_message` 取群組 `error_reason`；`expired_at`／`created_at` 取自 `results.invalid_since[api_key]`；每筆都帶完整 `error_detail`。
- **失效時間＝首次失效日（`invalid_since`）**：若失效時間隨每日巡檢更新，「時間早於」永遠只剩一天、失去意義。因此把首次失效日存進**同一份** `results:{fp}` 的 `invalid_since`，不另建第二份 JSON、寫入次數不變；`POST /api/results` 於覆寫前多讀同一鍵一次（讀取量 +1），由伺服器重算：上一輪已失效的 Key 沿用舊日期、新失效的記當天 00:00 UTC、已恢復的自動移除。上傳內容中的 `invalid_since` 一律被覆寫；部署後第一輪無舊 map 時從該日起算（不做歷史相容，舊 `dead_keys` 日期不遷移——一次性遷移已於 2026-12-05 完成，遷移指令碼已移除）。
- **邊界行為**：尚未巡檢的卡片不出現；`valid_keys` 恢復的 Key 於下次上傳後消失；報告中不在卡片清單的 Key 不顯示。
- **代價**：讀取從 1 次變成 1 次設定加 N 次結果（N 為供應商數）；寫入端從每次上傳 2 次降為 1 次，對 KV 每日 1,000 次寫入上限較友善。
- **嚴禁重複供應商**：前端與後端存檔皆拒絕相同 `(provider_type, api_base)` 的重複卡片（`400`），保證 `fp` 與卡片一一對應。

### 5.2 前端：純唯讀診斷清單

- **常駐四篩選**：「供應商」「狀態碼」「KEY 搜尋」「時間早於」（`table-layout: fixed`）；首欄固定為「編號」序號，無勾選、無刪除鈕、無確認彈窗；每筆必帶整數狀態碼（上游 HTTP 狀態碼、逾時 `499` 或連線異常 `500`）。
- **遮罩**：桌機 `maskKey()`（左 6＋1～3 `*`＋後 3）、手機 `maskKeyMobile()`（左 6＋1～3 `*`＋後 1）；篩選下拉依 `fp` 呈現「`名稱 - 格式`」，表格欄位維持 `providerDisplayName()`（`別名 || host`）。
- **桌機平面下拉增強**：`enhanceSelect()` 於桌機漸進強化為自繪選單（依實測寬度鎖定），手機與觸控端退回原生 `<select>`。

---

## 六、儲存後端與供應商資料模型

### 6.1 KV → D1 演進與雙後端取捨

- **預設 D1 ＋ `db.batch()` 原子同步**：設定儲存（`app_settings`）、過時 `results:{fp}` 清除與 `key_state` 增刪透過單一原子交易一次完成，失敗直接回滾；`STORAGE_BACKEND` 未填時預設 `d1`。
- **為什麼設定／結果用整包 JSON、不全面正規化為 SQL**：
  - `store` 模擬 KV 的四個操作，雙模式共用 100% 設定／結果邏輯，可隨時靠環境變數切回 KV（寫死 JOIN／區域性 UPDATE 後 KV 模式就得重寫或放棄）。
  - 資料量僅數 KB～數十 KB，整包讀寫極單純；跨分頁同時存檔靠單一 `version` 樂觀鎖（`409 Conflict`）即可擋掉靜默覆蓋，不需欄位級鎖定與刪供應商時的關聯清理。
  - 唯 `key_state` 需要高頻原子計數，才獨立抽成 SQL 表；僅在多管理員同時高頻編輯、或單站金鑰破萬筆導致 JSON 解析逼近 CPU 10ms 上限時才值得全面重構。
- **供應商型別收斂**：`PROVIDER_TYPES` 前後端與 Python 統一為 `openai`、`google`、`anthropic`（移除 `ollama`）；`google` 自動補全 `/v1beta/models/{model}:generateContent`，`openai`／`anthropic` 必填相對路徑 `test_path`。

### 6.2 模型欄位格式與上限

- **`models` 改採 `\n` 儲存**：編輯器仍接受逗號或換行輸入，但前後端正規化後統一存為 `\n` 分隔（與 `keys` 一致，不保留舊版逗號寫入的向後相容）。
- **999 上限**：每家供應商最多 999 把金鑰與 999 個不重複模型，前後端同步強制；儲存時自動清理空白與重複項。

### 6.3 KV 用量稽核（免費額度內運作）

- **寫入（上限 1,000／日）**：單一供應商 600 任務約 5～6 次寫入，10 個供應商每日排程約 60 次（穩定無異動時約 50 次）。
- **讀取（上限 100,000／日）**：KV 模式無任何背景自動輪詢（無 `setInterval`／`visibilitychange` 更新），僅使用者主動切換／重讀與排程對帳時讀取，10 個供應商每次瀏覽結果頁約 20 次讀取。

---

## 七、輪詢轉發

### 7.1 移除 Cloudflare AI Gateway，改採 Worker 直連上游

- **問題**：原架構強制轉發與手動測試先繞經 AI Gateway（`custom-{alias}`），每新增一家供應商都必須在網頁與 Dashboard 兩邊重複設定 `base_url` 與 `slug`，多一跳中繼延遲，AI Gateway Logs 又有查詢筆數與欄位限制。
- **決策**：移除 `ai_gateway_logs_url`、`ai_gateway_token`、`cf-aig-*` 標頭與「Gateway 紀錄 ↗」外連，由 Worker 直接請求供應商 `api_base`，並在 D1 自建 `proxy_logs` 與「請求紀錄」分頁。`GET /api/settings` 主動剝除殘留的 `ai_gateway_*`，下次存檔自動清乾淨。

### 7.2 安全邊界

- **`api_base` 與路徑驗證**：前後端同步攔截非 `https://`（僅允許本機 `http://127.0.0.1`、`http://localhost`、`http://[::1]`），禁止 userinfo、`?query`、`#fragment`、路徑穿越（`..`／`%2e`）、內網保留 IP 字面量及指向代理站台自身的網域（防遞迴扇出）；`test_path` 與 `/proxy/{alias}/...` 子路徑同樣阻擋路徑穿越。
- **禁止自動跟隨 3xx 重新導向**：標準 `fetch` 跟隨 301/302 時可能將 `Authorization` 洩漏給第三方主機或導向內網，故一律 `redirect: "manual"`，3xx 視為失敗計數並換下一把金鑰，同時剝除 `location` 標頭。
- **在途 2xx 不覆蓋併發禁用**：若某把金鑰在請求飛行途中被管理員按「禁用」，該筆請求完成 2xx 時底層 SQL（`CASE WHEN disabled = 0 THEN 0 ELSE fail_count END`）只會在未禁用時歸零 `fail_count`，**絕不將 `disabled` 清回 `0`**，避免吃掉管理員的手動禁用。
- **「輪詢轉發」只看 `alias`**：未設 `alias` 的供應商不進轉發清單；已設 `alias` 者 `enabled: false` 僅跳過每日排程，仍可正常轉發與手動測試。
- **非 2xx 單一失敗規則與手動探測**：不同供應商對無效金鑰的回傳碼不一（Google 常回 400），轉發重試維持非 2xx 即換金鑰；手動「測試」採最小非串流探測（提示詞與參數契約見 [architecture.md](./architecture.md) API 端點表），收到 2xx 即歸零失敗次數並解除禁用。

### 7.3 記憶體快照（Soft/Hard TTL）與秒級「最近使用」

- **問題**：過往每筆 `/proxy/*` 都要先查 `store('app_settings')` 再跑 `UPDATE key_state ... RETURNING`，固定消耗多次同步 D1 讀寫與邊緣往返延遲。
- **決策**：以 `WeakMap(env.DB)` 維護單一執行體記憶體快照，消除熱路徑的同步 D1 往返；10 秒軟過期／60 秒硬過期、游標輪詢與節流寫回的完整機制見 [architecture.md](./architecture.md) 6.1。
- **抗競態**：`localMutatedAt` 防止舊列覆寫本機新狀態；遞增 `epoch` 防止快照作廢期間在途舊查詢回寫過期設定。
- **秒級跳動與原地 DOM 同步**：「最近使用」改為 `1 秒前`～`59 秒前` 即時倒數（前端 1000ms 按需更新，滿 1 分鐘降頻、全「從未」時零重繪），搭配每 5 秒 `GET /api/proxy/state?since_seq=<seq>`（附防重入鎖）；`state_seq` 未變則 Worker 以 0 次 D1 查詢回 `{ unchanged: true }`，前端僅在現有節點原地更新文字，不重建 `innerHTML`。
- **承受代價**：多邊緣節點間 `last_used_at` 與禁用狀態最多有 10 秒軟同步窗，換取熱路徑零同步 D1 查詢；`last_used_at` 寫回 D1 採 60 秒節流。

### 7.4 `proxy_test_models` 獨立拆鍵與批次測試單次提交

- **獨立拆鍵**：過往儲存測試模型會改寫整包 `app_settings` 並遞增 `version`，與另一分頁的「來源管理」編輯無故撞上 `409 Conflict`。拆為獨立鍵並以 SQLite JSON1（`json_set`／`json_remove`）單鍵原子更新後，不遞增 `version`，跨執行體併發修改不同供應商也不互相覆寫。
- **批次測試不先單跑首把**：直接以併發池平行探測全部目標金鑰（各帶 `defer_write: true`，僅回傳預估計數、不寫 D1；本機網路或前置驗證錯誤未實際發出探測者標記 `probeSkipped` 不計入扣點），整批完成後由 `POST /api/proxy/test-commit` 以單一 `db.batch()`（每 90 個 ID 分塊）一次寫入並同步快照。

### 7.5 `proxy_logs` 設計取捨

- **零次要索引 ＋ 主鍵直掃**：D1 計費模型下每多一個次要索引，每次 `INSERT` 與清理 `DELETE` 都額外計入索引列寫入，故僅保留 `id INTEGER PRIMARY KEY`；無篩選條件時以主鍵倒序直接讀取最新 9,990 列。
- **9,990 筆定額上限**：刻意對齊前端每頁 10 筆 × 頁碼輸入 3 位數上限的 999 頁，輸入框打字可直達任何一頁；每滿 50 筆在同一個背景批次順帶清理（不設手動清空按鈕）。
- **列表遮罩最小揭露**：列表回應只含 `key_masked` 不回明文；點選複製時前端優先從已載入設定匹配明文，該金鑰已自設定刪除時才以 `?id=` 單筆按需取回歷史明文。
- **二進位直通與 SSE `tee()` 重組**：二進位與非 SSE 回應設讀取上限、SSE 於背景重組並附累積長度軟上限，防超長串流或大型回應撐爆 Worker 記憶體（保護細節見 [architecture.md](./architecture.md) 6.3）。
- **承受代價**：首位元組零阻塞，但客戶端中途斷流時僅紀錄已產出片段；超長回應與大型 Base64 不保留完整原文（去敏與頭尾裁切規則見 [architecture.md 6.3](./architecture.md)）。

---

## 八、API 認證與權限隔離

### 8.1 `GET /api/results` 需認證

`results` 含明文 Key，且查詢鍵 `fp = SHA-256(api_base + provider_type)` 皆為公開可窮舉資訊；頁面載入本就須先驗證 `/api/settings`，補上 `requireAuth` 屬零功能損失的安全修正。

### 8.2 瀏覽器憑證採無狀態 HttpOnly Session Cookie

| 候選方案                           | 不採用或採用理由                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `localStorage` ＋ Bearer           | 直接存放 `ADMIN_PASSWORD`，一次 XSS 即永久外洩且無法在網址列直開 API                                                                                                                                         |
| HTTP Basic Auth                    | 缺乏標準登出語意，憑證會被快取至關閉瀏覽器且無法用 `SameSite`                                                                                                                                                |
| 簽章 Query Token                   | 暴露於瀏覽器歷史、Referer 與存取日誌                                                                                                                                                                         |
| Cloudflare Access                  | 強綁 Dashboard 額外設定，GHA 端須改用 Service Token                                                                                                                                                          |
| **無狀態 HttpOnly Cookie（採用）** | XSS 無法竊取、支援即時登出與網址列直開 JSON；採 `<到期毫秒>.<HMAC>` 避免每次請求多讀一次 KV（及受最終一致性影響）。代價：無法個別撤銷單一 cookie，全域撤銷須更換 `ADMIN_PASSWORD` 或調升 `SESSION_VERSION`。 |

`localStorage` 僅保留不具認證效力的 `atk_signed_in` 旗標，供首次繪製前預先隱藏登入遮罩避免閃爍；真正驗證於 `bootstrap()` 請求 `/api/settings` 完成。供指令碼與 GHA 的 Bearer 路徑不變。

### 8.3 CSRF 防護：`SameSite=Strict`

寫入端點 `request.json()` 不檢查 `Content-Type`（跨站 `<form enctype="text/plain">` 仍可送出 JSON 並帶上 cookie），系統完全依賴 `SameSite=Strict; Path=/api` 阻擋跨站請求攜帶 cookie。代價：從外部站台點連結跳轉 `/api/...` 會見 401，重新整理即可。

### 8.4 獨立轉發金鑰與設定集中管理

- 「代理轉發金鑰」（`proxy_password`）是**轉發機器客戶端的憑證**：`/proxy/*` 轉發端點，以及 codex-proxy 本機代理打 codex 機器端點（`GET /api/codex/sync` 含明文 token、`/api/codex/status`／`logs`／`refresh`／`oauth`）。外流等同上游金鑰與 Codex 帳號可被任意取用；止損為輪換金鑰（已外流的 Codex token 需另行 OAuth 撤銷）。codex-proxy 本機 `config.json` 對應鍵為 `proxy_password`。
- `ADMIN_PASSWORD` 用於面板登入（Cookie 簽章）、其餘管理 API（`Bearer`，如 `/api/settings`、`/api/proxy/logs` 檢視）與 GHA 巡檢（`codex_check.py` 以 admin Bearer 打 `/api/codex/*`，是管理的復原通道，也讓 KV 模式先通認證、收 `503 CODEX_DISABLED` 優雅跳過——KV 部署沒有代理轉發金鑰，admin Bearer 是唯一零額外設定且橫跨兩種後端的機器憑證）。兩者嚴格不可同值（存入與執行期皆拒絕同值）：不讓散布面最大的憑證攜帶管理權，外流時保有止損能力。
- `proxy_password`、`proxy_fail_threshold`、`proxy_max_retries` 統一於前端「設定」彈窗管理並存於 `app_settings`；「失敗禁用門檻」（`proxy_fail_threshold`）同時規範 API Key 與 Codex 帳號兩個資源池（兩者皆為連續失敗達門檻即停用、成功歸零、可恢復），由 `GET /api/codex/sync` 一併帶出、隨帳號同把鎖原子套用（含啟動時自動同步；面板與本機代理同倉同版，缺欄即同步失敗不回退），本機 `config.json` 不再存放門檻；上游逾時固定為系統常數 60 秒，**不使用任何 `PROXY_*` 或 `AI_GATEWAY_*` 環境變數**（舊版殘留欄位於 `GET` 剝除、下次存檔清除）。
- 入站驗證支援的標頭與兩端出站認證的比對見 [architecture.md](./architecture.md) 7.2。

---

## 九、瀏覽器端防護與設定並發

### 9.1 安全標頭寫入 Worker 出口

Cloudflare `_headers` 檔案不套用於 Pages Functions 回應（且 `env.ASSETS.fetch()` 行為於官方文件有衝突），故於 Worker 出口統一以 `withSecurityHeaders()` 附加 CSP、`nosniff`、`X-Frame-Options`、`Referrer-Policy` 與 `Permissions-Policy`。

### 9.2 嚴格 CSP 的實作陷阱

- **主題預載指令碼**：防閃爍 inline script 獨立至 `public/boot.js`，避免每改一行就得重算 CSP hash。
- **禁用 `style=""`**：所有行內樣式改為 class（CSSOM 操作不受 CSP 限制）。轉換後曾因宣告順序造成特異性回歸（`.topbar-menu-close` 退回有框按鈕），須提升選擇器特異性（`.btn-ghost.topbar-menu-close`）才穩定生效。
- **白名單例外**：`connect-src` 僅放行 `discord.com`／`discordapp.com`（瀏覽器端測試通知）；`img-src` 保留 `data:` 以載入 SVG favicon 與下拉箭頭。

### 9.3 設定並發控制與不設登入限流

- **`app_settings` 樂觀鎖**：以 `version` 欄位將跨分頁同時存檔的靜默覆蓋轉為看得見的 `409 Conflict`（前端收到後重拉最新設定）；刻意放行不帶 `version` 的請求以利 `curl` 手動搶修；「設定」彈窗僅回傳自身管理的欄位，避免夾帶過時 `providers[]`。`canonicalProviderForCompare()` 已納入 `test_path`，確保單獨修改 `test_path` 不被誤判為 `unchanged`。
- **失效清單規模**：因採唯讀衍生設計（見 5.1），上限等於來源管理不重複 Key 總數，不隨天數膨脹，不需截斷。
- **登入不設速率限制**：WAF 免費版只有 1 條 10 秒窗規則效果極弱，而 KV 計數反而會讓攻擊者用幾百次錯誤登入耗盡每日 1,000 次寫入額度（把認證問題變為可用性故障），故依賴高熵密碼防護。

---

## 十、開發環境注意

專案遵守 `AGENTS.md` 約束，不建立 `wrangler.toml`，所有正式設定皆走 Dashboard。本機執行 `npm run dev` 若遇 `workerd` 支援日期比當天慢一天，須手動補 `--compatibility-date`；若受 `.wrangler/` 殘留快取影響，曾觀察到 `/api/*` 未進 worker 而落入靜態 404（乾淨目錄下正常），異常時清理本機狀態後重試。
