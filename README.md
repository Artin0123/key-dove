# KEY DOVE

多 Provider、多 Key × 多 Model 并发测试与代理转发工具。

Cloudflare Pages（管理界面、API 与转发网关）+ GitHub Actions（每日定时测试）+ `async_test_keys.py`（并发测试脚本）。

完整项目架构与整体流程见 [docs/architecture.md](./docs/architecture.md)；设计决策、取舍与实作注意事项见 [docs/decision.md](./docs/decision.md)。

<img src="https://iili.io/oxGY3Gt.png" alt="key dove.pages.dev " border="0">

---

## 核心功能

- **多服务商管理**：支持 OpenAI / Gemini / Anthropic 架构端点，支持启用 / 停用切换与批量勾选。
- **灵活测试路径**：OpenAI / Anthropic 服务商可配置相对「测试路径」（如 `/v1/chat/completions`、`/v1/messages`），Google 格式自动补全 `/v1beta/models/{model}:generateContent`，兼容官方与各类兼容中转端点。
- **并发矩阵检测**：独立执行多 Key × 多 Model 测试，判定有效密钥、失败原因、模型健康度、性能指标与思考（Thinking）能力。
- **代理转发与请求记录**：通过 `/proxy/{别名}/...` 直接向上游端点代理转发，自动轮用密钥、失败换钥重试、连续失败达上限自动禁用，并在后台以零首字节阻塞方式记录完整请求／SSE 重组响应至「请求记录」分页（需启用 D1）。
- **定时巡检与通知**：每日定时执行测试并将结果存至 Cloudflare KV 或 D1，完成后自动发送 Discord 通知。

## 系统流程

```text
前端设定 providers（keys / models / api_base / alias）与「设定」（代理密码 / 重试门槛 / 排程网址）
      ↓  POST /api/settings → KV 或 D1（D1 模式以 db.batch() 原子同步 key_state）
GitHub Actions 定时或手动触发
      ├─ POST /api/run-status → 标记全局执行中（结束或 if: always() 清除，90 分钟自动过期）
      ├─ GET  /api/settings   → 读取所有启用中 providers
      └─ async_test_keys.py 逐一非流式并发测试每个 provider
            └─ POST /api/results → 按 fingerprint 保存报告并恢复有效密钥
前端展示各 provider 测试结果（GET /api/results?fp=... ＋ GET /api/run-status）

调用方软件
      ↓  POST /proxy/{别名}/v1/chat/completions
key-dove 从内存快照按游标轮选未禁用密钥（秒级实时刷新最近使用）
      ↓  直连服务商 api_base（非 2xx 换钥重试最多 3 次 ＋ 失败计数／达上限禁用）
      └─ 背景批量写入 key_state 与 proxy_logs（SSE 流自动重组正文／思考／工具调用）
```

## 目录结构

```text
shared/
  types.ts              前后端共用 TypeScript 資料模型（ProviderConfig、AppSettings、DeadKeyRecord 等）
  utils.ts              前后端共用工具（maskKey、sha256Hex、providerFingerprint）
frontend/
  main.tsx              Preact 前端應用入口與狀態管理
  api.ts                型別化 API 客戶端（封裝 /api/* 呼叫）
  components/           Preact TSX 元件（Dialog 原生彈窗、Tooltip、ConfigTab、ProxyTab、LogsTab 等）
src/
  index.ts              Cloudflare Pages Worker 入口（Hono 路由、安全標頭、ASSETS 回退）
  auth.ts               Cookie / Bearer 認證與管理員驗證
  dead-keys.ts          失效金鑰唯讀檢視（由 results:{fp} 即時衍生）
  proxy.ts              直連輪詢轉發核心、重試與標頭處理
  proxy-handlers.ts     轉發管理端點（狀態查詢、測試探測、恢復、禁用、模型保存）
  proxy-logs.ts         基於 eventsource-parser 之 SSE 重組與請求紀錄
  proxy-state.ts        記憶體快照生命週期、游標輪轉與防競態帳本
  results.ts            測試結果儲存與對帳
  run-status.ts         全域執行狀態追蹤
  schemas.ts            Zod 請求資料驗證綱要
  settings.ts           服務商與全域設定規格驗證
  settings-handlers.ts  設定儲存與原子批次更新
  storage.ts            D1 / KV 儲存層抽象（含 codex_accounts 表）
  codex.ts              Codex 上游常數、JWT claims、CPA JSON 與 token 刷新純邏輯
  codex-handlers.ts     Codex 帳號管理 API（D1 限定：集中刷新／狀態回寫／日誌上報）
  utils.ts              後端共用工具函式
public/
  _worker.js            Cloudflare Pages 邊緣閘道（由 esbuild 從 src/index.ts 打包生成，不入庫）
  dist/bundle.js        Preact 前端應用產物（由 esbuild 從 frontend/ 打包生成，不入庫）
  index.html            前端頁面入口
  404.html              未匹配靜態路徑錯誤頁
  style*.css            現代模組化樣式檔
scripts/
  build.mjs             統籌前後端 esbuild 構建任務
  build-worker.mjs      以 esbuild 打包 src/index.ts 至 public/_worker.js
  build-frontend.mjs    以 esbuild 打包 frontend/main.tsx 至 public/dist/bundle.js
  check-syntax.mjs      語法檢查腳本
tests/                  全離線回歸測試套件（Node.js + Python，含 codex-proxy 的 mock 測試）
codex-proxy/           本地零依賴 Codex 多帳號合併代理（Tkinter 視窗 + /v1/responses 轉發，見其 README.md）
async_test_keys.py      每日批量並發檢測腳本
codex_check.py          Codex 帳號每日巡檢腳本（GHA 用，零第三方依賴）
.github/workflows/      GitHub Actions 定時工作流（main.yml 統一執行 Codex 巡檢與 API Key 測試並發送通知）
docs/                   規範快照、擴充計畫與架構決策紀錄（ADR）
```

> **修改程式碼與構建**：
> - Worker 後端：編輯 `src/*.ts`。
> - 前端介面：編輯 `frontend/*.tsx` 或 `public/` 樣式。
> - 構建產物：執行 `npm run build`（呼叫 `scripts/build.mjs`，由 `esbuild` 於毫秒內生成 `public/_worker.js` 與 `public/dist/bundle.js`）。
> - 型別檢驗：執行 `npm run check`（`tsc --noEmit` 搭配構建檢查）。
> - 完整测试：執行 `npm test`（111 項單元與整合測試；另有 `python -m unittest discover -s tests -p "test_*.py"` 驗證 51 項 Python 測試——涵蓋 API Key 並發引擎、Codex 巡檢腳本與本地代理，全部離線 mock，不碰真實帳號）。

## 快速开始

### 1. 部署 Cloudflare Pages

1. 将仓库连接至 Cloudflare Pages：**Build command 填 `npm run build`**，构建输出目录填 `public`（Pages 会先 `npm install` 再执行 `scripts/build.mjs`，以 `esbuild` 打包 `src/index.ts` 与 `frontend/main.tsx` 生成部署用的 `public/_worker.js` 与 `public/dist/bundle.js`）。
2. Dashboard → Environment Variables → 添加 `ADMIN_PASSWORD`。
3. Dashboard → Functions → 绑定存储后端（二选一）：
   - **D1 模式（默认，支持代理转发）**：D1 database bindings → 绑定名称填 `DB`（`STORAGE_BACKEND` 留空或设为 `d1`）。
   - **KV 模式（仅每日测试，隐藏代理转发）**：KV namespace bindings → 绑定名称填 `KV_STORE`，并设置环境变量 `STORAGE_BACKEND=kv`。

### 1.1 存储后端说明（D1 / KV）

`STORAGE_BACKEND` 可设为 `d1`（默认）或 `kv`；填写其他值或未绑定对应的 `DB` / `KV_STORE` 时，`/api/*` 请求会直接返回 500 提示错误原因。

若需备份、还原或跨账号／跨平台搬移数据，可直接使用本项目 `devDependencies` 已附带的 `wrangler`（执行 `npm install` 后即可使用，首次需 `npx wrangler login` 或配置 `CLOUDFLARE_API_TOKEN`）：

- **D1 备份与还原／跨平台搬移**：可在 Cloudflare Dashboard 使用 **Time Travel** 回溯时间点，或通过 CLI 导出与还原（导出为标准 SQLite `.sql`，亦可直接 `sqlite3 local.db < backup.sql` 导入其他 SQLite 平台；若包含 `_cf_KV` 等系统表，在外部平台执行前删去相关语句、保留 `store`、`key_state`、`proxy_logs` 与 `codex_accounts` 即可）：
  ```bash
  # 导出
  npx wrangler d1 export <DB名称> --remote --output=backup.sql
  # 导入／还原
  npx wrangler d1 execute <目标DB名称> --remote --file=backup.sql
  ```
- **KV 查看、单笔导出与批次导入**：Dashboard 支持单笔查看与修改；Wrangler 无单行整库导出指令，导出需先列出键名再逐笔读取，整包导入则使用 `bulk put`：
  ```bash
  # 列出键名与单笔导出
  npx wrangler kv key list --namespace-id=<KV_ID> --remote
  npx wrangler kv key get "<KEY>" --namespace-id=<KV_ID> --remote --text
  # 整包批次导入（JSON 数组格式：[{"key":"...","value":"..."}]）
  npx wrangler kv bulk put kv-backup.json --namespace-id=<KV_ID> --remote
  ```

### 1.2 代理转发与请求记录

转发功能由 Worker **直接向各服务商 `api_base` 发起连接**（无需配置 Cloudflare AI Gateway），外部调用参数全部在网页右上角「设定」中保存，无需额外配置 Cloudflare 环境变量：

| 网页「设定」栏位       | 用途                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| `代理转发密钥`         | 外部客户端调用 `/proxy/{别名}` 的认证密钥；须与 `ADMIN_PASSWORD` 不同 |
| `失败禁用门槛`         | 连续失败几次后禁用密钥，默认为 3                                      |
| `API Key 最多重试次数` | API Key 失败后最多换几把密钥重试（上限 3），默认为 3                  |

> 上游首字节响应超时固定为系统常数 **60 秒**。

使用步骤：

1. **配置服务商与转发别名**：在「来源管理」编辑服务商，填入 `https://` 开头的 `api_base`（仅本机调试允许 `http://127.0.0.1` 或 `http://localhost`；禁止带账号密码、`?query` 或 `#fragment`）并填写「转发别名」（仅限小写英文字母、数字与连字号，全站不可重复；同一 `provider_type + api_base` 不可重复建卡）。设置后卡片标题显示别名；未设别名的服务商不会显示在「代理转发」清单中，也无法转发或手动测试。只要已设别名，即使在「来源管理」停用该服务商（仅跳过每日自动测试），仍可正常使用「代理转发」与 `/proxy/{别名}`。
2. **管理与即时测试（「代理转发」分页）**：
   - 工具列可切换服务商（一般服务商显示为「别名 (格式)」，Codex 显示为 `codex`）、用网址右侧复制按钮复制转发网址、查看「密钥状态」／「账号状态」独立绿/红半透明胶囊（每家服务商上限共 999 支密钥，悬停显示有效/无效数量）、从下拉选单（读取自来源管理的 Models）选择探测模型，并在工具列第二行右侧提供「测试有效密钥」／「测试无效密钥」／「恢复所有密钥」批量操作按钮。分页控件（`<`／页码输入框（支持滚轮）／`>`）位于卡片网格下方靠右，仅在该服务商拥有 10 支以上密钥时显示；末页只显示实际的密钥卡片、不补占位卡，换页钮位置固定不随末页上移（以留白补足高度差）。
   - 按下测试按钮时，所选测试模型会以 SQLite JSON1 原子写入独立键 `proxy_test_models`（仅切换下拉选单不写库，且不改动 `app_settings` 版本号）；批量测试并发执行探测后统一以单次批量交易写回 D1。
   - 下方每把密钥一张卡片（每页最多 9 把），实时显示秒级「最近使用」（`1 秒前`～`59 秒前`，之后按分钟／小时／天累计）与连续失败次数，并支持单把「测试」（非流式探测 `"only reply 1."`，失败会计数并可能禁用，**成功会立即归零失败次数并解除禁用**；点击进行中提示的 `×` 或切换分页会立即中止测试）、手动「禁用」或「恢复」。
3. **查看与筛选转发日志（「请求记录」分页）**：
   - 自动记录所有通过 `/proxy/{别名}/...` 与本地 `codex-proxy`（`POST /v1/responses`）的每笔请求（每次换钥重试皆独立记为一笔；最多保留 9990 笔，超出自动清除；手动探测 `/api/proxy/test` 不记入）。表格每页最多 10 笔，表格下方靠右提供换页钮（支持滚轮与输入页码）；末页只显示有记录的列、不补占位列，换页钮位置固定不随末页上移（以留白补足高度差）；超出宽度的表格内容在窄屏时横向滑动；切换顶部页面时才会回到顶部。
   - 支援按服务商别名、状态码（全部／成功／失败／指定状态码，主动切断超时记为 `499`、连线失败记为 `502`）、「密钥或账号」（支持 API Key 明文／遮罩片段或 Codex 账号 Email）、模型名称与「时间早于」日期过滤；Codex 记录在表格「密钥或账号」栏直接显示完整账号且不显示复制按钮。
   - 点击任意列「查看」可打开详情弹窗，检视请求格式（`/proxy/{别名}...` 或 `POST /v1/responses`）、请求上游完整网址（Codex 自动解析为 `https://chatgpt.com/backend-api/codex/responses`）、User Agent、时间、来源 IP、供应商 (格式)（Codex 显示 `codex`）、状态码、密钥／账号、耗时（TTFB / 总耗时，非串流 TTFB 显示为 `-`）、串流状态（`✓`/`✗`）、边缘节点、自动去敏后的请求内容（自动省略超长 Base64 数据并做头尾裁切）与响应内容（SSE 流式请求自动重组 `content`、`thinking`、`tool_calls` 与 `usage`）。
4. **接入调用端**：在「来源管理」添加 `openai` 或 `anthropic` 服务商时需填写「测试路径」（如 `/v1/chat/completions`、`/v1/messages`，供每日与轮询测试使用）；`google` 格式不显示测试路径，固定自动补全 `/v1beta/models/{model}:generateContent`。外部调用客户端请将 API 网址设为 `https://<站点域名>.pages.dev/proxy/{别名}`（若客户端 SDK 默认自动附加 `/chat/completions`，则设为 `.../proxy/{别名}/v1`），Worker 会将后续路径原样拼接到服务商 `api_base` 后方：

| Provider 类型 | `api_base` 示例                             | `测试路径` 示例        | 客户端调用 `/proxy/{别名}` 后续路径示例                |
| ------------- | ------------------------------------------- | ---------------------- | ------------------------------------------------------ |
| openai        | `https://api.openai.com`                    | `/v1/chat/completions` | `/v1/chat/completions`                                 |
| google        | `https://generativelanguage.googleapis.com` | （自动补全）           | `/v1beta/models/{model}:streamGenerateContent?alt=sse` |
| anthropic     | `https://api.anthropic.com`                 | `/v1/messages`         | `/v1/messages`                                         |

转发密码支持通过 `Authorization: Bearer`、`x-api-key` 或 `x-goog-api-key` 传递；携带 `ADMIN_PASSWORD` 一律返回 401。

> 必须已在网页「设定」填好 `代理转发密钥`（且 `STORAGE_BACKEND=d1`），`/proxy/*`、「代理转发」与「请求记录」才会启用，否则回传 503 提示所缺配置。

### 1.3 来源管理的密钥工具

编辑服务商弹窗的密钥框上方提供四项辅助操作：

- **搜索高亮与跳转**：输入关键字时在框内标出所有符合片段（不区分大小写）并在右侧显示 `X / Y` 匹配计数，点击箭头按钮（或按 `Enter`）循环跳转并将该行滚动到第一行（无法置顶时滚到底部）；搜索框留空时改标出在密钥框内反白选取的片段。
- **导出 `.txt`**：导出清理空白后的密钥文件（每行一把，可直接贴回）。
- **三段排序**：循环切换「默认顺序 → ASCII 递增 → ASCII 递减」，保存时不会自动重排。
- **删除确认**：保存时若密钥数量减少，操作区会展开待删除数量与遮罩清单，确认后才会写入。

### 1.4 Codex 帐号管理（需 D1）

仅于 `STORAGE_BACKEND=d1` 时显示，通过顶部栏「设定」左侧的 `API Key` / `Codex 账号` 切换器在「来源管理」「测试结果」之间切换（在「失效密钥」「代理转发」「请求记录」页切换器两边均不选且禁用），完整设计见 `docs/codex-integration-plan.md`：

1. **来源管理（Codex 账号）**：卡片布局管理账号启用状态（`enabled`）与到期时间；右上角提供「启用选中」「停用选中」「导入账号」（CPA 格式 `.json`，单笔物件或阵列皆可，以 `account_id` 去重 upsert），下方工具列提供可编辑的每日巡检「测试模型」（默认 `gpt-6-luna`）与「全部导出」。也可由本地代理 OAuth 登入后自动上传。另为防止冲突，一般 API Key 供应商禁止将转发别名设为保留名 `codex`。
2. **每日巡检与测试结果**：合并进 `.github/workflows/main.yml` 每日 UTC 00:00（及手动 `workflow_dispatch`）统一执行 `codex_check.py` 与 `async_test_keys.py`（无需额外 secrets，沿用 `PAGES_URL` / `ADMIN_PASSWORD`；KV 模式或无启用账号时自动跳过）：查额度 → 窗口未开始倒数才用已设定的测试模型发送极简保活讯息（与 API Key 探测统一使用 `"only reply 1."`）→ 结果写回面板，最后由 `main.yml` 统一发送一则极简 Discord 通知（`✅ 测试完成` / `❌ 测试失败或被取消`）。token 刷新一律由云端集中执行（`POST /api/codex/accounts/:id/refresh`，20 秒原子租约互斥），避免并发刷新导致 refresh token 失效。
3. **两层独立状态与代理转发整合**：来源管理的 `enabled` 决定是否纳入每日巡检与转发池；「代理转发」与「请求记录」跨模式共用供应商清单——只要有至少 1 个启用账号，供应商下拉就会出现 `codex` 并固定排在首位（「请求记录」中排在「全部」正下方并直接显示为 `codex`；「代理转发」选中后工具列第二行显示可编辑的「本地端口」，默认 `8787`，实时联动显示 `http://127.0.0.1:<port>/v1/responses`，并支持单卡禁用／恢复及一键恢复全部）。该本地端点由本仓库 `codex-proxy/` 子目录的零依赖本地代理工具提供（双击 `codex-proxy.exe` 即可启动，设定与操作说明见 `codex-proxy/README.md`）。本地代理每次转发会顺带通过 `POST /api/codex/logs` 上报账号 ID 与客户端 `User-Agent`，云端对齐 API Key 的 **60 秒写库节流**与共用 `state_seq` 5 秒轮询机制，实时更新「代理转发」卡片的「最近使用」；遇 `429`（单次即触发）或连续失败达门槛时仅标为转发禁用（`proxy_disabled = true`），不动来源启用状态；次日 GHA 巡检成功且仍有可用额度时会自动恢复禁用状态，巡检失败则不禁用（与 API Key 逻辑完全一致）。

### 2. 配置 GitHub Actions 与填写设定

1. 在仓库 Settings → Secrets 添加 `PAGES_URL`（如 `https://xxx.pages.dev`）与 `ADMIN_PASSWORD`。
2. 登录网页后，在「来源管理」添加 Provider：填入 `API Base URL`（例如 `https://api.openai.com`）、`测试路径`（`openai` / `anthropic` 必填，例如 `/v1/chat/completions`）、`API Keys`（每行一把，上限 999 把）与 `模型`（一行一个或英文逗号分隔，上限 999 个；系统保存时会自动转为一行一个并清理多余空白与重复项）。可选填 `额外请求体`、`请求头`（同名覆盖默认标头）与 `最大并发`。
3. 点击顶部栏「设定」填入 Discord Webhook URL（浏览器端测试通知受 CSP `connect-src` 限制仅放行 `discord.com` 与 `discordapp.com`，使用自架代理域名需同步更新 `_worker.js`）、GitHub Actions URL（设定后启用「测试结果」右上角「立即执行 / 查看记录 ↗」按钮），以及代理转发密钥与重试参数。
4. 在「测试结果」点击「立即执行 / 查看记录 ↗」手动触发 GitHub Actions workflow，或等待每日定时任务（UTC 00:00）完成（执行期间全局标题旁显示 `⏳ 执行中`）；完成后至「测试结果」与「失效密钥」查看自动汇总与对账结果。

## 认证与环境变量一览

所有 `/api/*` 端点均须认证，支持 `Authorization: Bearer <ADMIN_PASSWORD>`（供脚本与 GHA 使用）或登录后签发的 30 天 HttpOnly `atk_session` cookie（`SameSite=Strict; Path=/api`）。更换 `ADMIN_PASSWORD` 或调升 `_worker.js` 中的 `SESSION_VERSION` 会使所有已签发 cookie 失效。

> 登录后直接在地址栏访问 `https://<站点域名>/api/results?fp=...` 可查看原始 JSON；若从外部页面跳转过来被拦截 401，刷新页面即可。

| Secret / 配置项                         | 存放位置                     | 说明                                         |
| --------------------------------------- | ---------------------------- | -------------------------------------------- |
| `ADMIN_PASSWORD`                        | Cloudflare Pages + GHA       | 管理门禁密码与 session cookie 签章密钥       |
| `STORAGE_BACKEND`                       | Cloudflare Pages             | `d1`（默认）或 `kv`                          |
| `DB` / `KV_STORE`                       | Cloudflare Pages 绑定        | D1 数据库绑定（默认）与 KV 命名空间绑定      |
| `PAGES_URL`                             | 仅 GitHub Actions            | GHA 启动与结束时请求站点读写设定、状态与结果 |
| 转发密码 / 重试门槛 / Webhook / GHA URL | D1 或 KV（前端「设定」填入） | 无需配置为 Cloudflare 环境变量               |

## 本地开发与测试

```bash
# 1. 本地运行单服务商检测（不上传 Pages，结果写至 async_test_results.json；Ctrl+C 可保存 checkpoint.json 续跑）
pip install aiohttp && python async_test_keys.py

# 2. 本地启动 Pages（KV 模式）或带本地 D1 调试代理转发
npm run dev       # 默认绑定 STORAGE_BACKEND=kv
npm run dev:d1    # 本地 D1（需在根目录 .dev.vars 配置 ADMIN_PASSWORD；代理转发密钥在前端「设定」中填写）

# 3. 离线开发 UI（免登录，读取 public/mock.json）
# 浏览器打开 http://127.0.0.1:8788/?mock

# 4. 类型检查、构建与离线回归测试（使用模拟 KV/D1 与本地 mock 上游，不请求真实密钥）
#    check 会先执行 tsc --noEmit，再以 esbuild 打包前端与 Worker 并做语法校验
npm run check
npm test
python -m unittest discover -s tests -p "test_*.py"
```
