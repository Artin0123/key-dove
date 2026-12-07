# API Key Tester — SPEC

> 最後更新：2026-08-13
> 維護狀態：已封存（不再更新）

**此文件已停止维护，不再是权威规范。** 描述的是失效密钥功能加入之前的系统状态，已知落后于代码的部分：第 3 节缺 KV key `dead_keys`、第 7 节缺 4 个 `/api/dead-keys` 端点、第 9 节缺「失效密钥」分页。以代码为准。

描述架构、数据模型、API 契约、KV 设计、脚本行为、前端交互和部署流程。

---

## 1. 总体架构

```
[GitHub Actions]  (定时 / 手动触发)
  │
  ├─ 1. GET  /api/settings          ← 从 KV 读取所有 providers 设定
  ├─ 2. 逐 provider 计算 fingerprint，跑 async_test_keys.py 核心逻辑
  ├─ 3. POST /api/results           ← 每个 provider 单独上传结果（覆盖旧值）
  └─ 4. POST Discord Webhook        ← 可选，webhook URL 从 settings 读取

[Cloudflare Pages]  (_worker.js)
  ├─ GET  /api/settings                   ← 读 KV app_settings，需认证
  ├─ POST /api/settings                   ← 写 KV app_settings，需认证
  ├─ GET    /api/results?fp={fingerprint}   ← 读 results:{fp}，公开
  ├─ POST   /api/results                    ← 写 results:{fp}，需认证；同时自动删除对应 checkpoint
  ├─ GET    /api/checkpoint?fp={fp}         ← 读 checkpoint:{fp}，需认证
  ├─ POST   /api/checkpoint                 ← 写 checkpoint:{fp}，需认证
  ├─ DELETE /api/checkpoint?fp={fp}         ← 删 checkpoint:{fp}，需认证
  └─ /*                                     ← 静态前端

[前端]  (index.html / app.js)
  ├─ 来源管理 Tab（首页）
  │   └─ 各 provider 卡片（新增 / 编辑 / 删除）
  └─ 测试结果 Tab
      └─ 各 provider 折叠区块
          ├─ Checkpoint 进度摘要（若正在执行中）
          ├─ 有效 Key（复制）
          ├─ 有效模型（复制）
          ├─ 模型性能列表
          ├─ 无效 Key（按死因分组折叠）
          └─ 失效模型列表
```

---

## 2. 多 Provider 设计

### 2.1 什么是 Provider

一个 Provider 代表**一个 API 服务商节点**，由以下两个字段唯一确定：

- `provider_type`：`openai` | `ollama` | `gemini` | `anthropic`
- `api_base`：API 根地址（如 `https://api.openai.com/v1`）

> 旧系统的 `mode`（thinking / vision）字段已移除，视觉模式不再支援。

### 2.2 Provider 数据结构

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

| 字段 | 类型 | 说明 |
|---|---|---|
| `enabled` | boolean | 是否启用测试（`true` 或 `false`），设为 `false` 时脚本直接跳过 |
| `provider_type` | string | `openai` / `ollama` / `gemini` / `anthropic` |
| `api_base` | string | API 根地址，trailing slash 会被 trim。测试脚本会自动根据类型补齐后缀路由（如 `/chat/completions` 等）。 |
| `keys` | string | 多个 API Key，**换行分隔**，原始字符串存储，由脚本 `splitlines()` 拆分 |
| `models` | string | 多个模型名，**逗号分隔**，原始字符串存储，由脚本 `split(",")` 拆分 |
| `extra_body` | string | 选填，JSON 字符串（原样存储）。测试时 `json.loads` 后合并覆盖请求体同名键，用于传递特定参数（如 `{"enable_thinking": true}`）。留空字符串代表不注入。 |
| `max_concurrency` | int \| null | 选填，正整数，覆盖全局 `MAX_CONCURRENCY` 默认值（`2`）。为 `null` 时使用全局值。 |

`keys` 和 `models` 均以字符串原样存储。前端按下保存时会执行 `normalize`（移除 API Key 的多余空行与前后空白、合并或移除 Models 间多余的逗号与空白），再存入后端，解析核心逻辑由脚本处理。

### 2.3 Provider Fingerprint

```
fingerprint = SHA-256( JSON.stringify({ api_base, provider_type })  // key 按字母排序
```

**只依赖 `provider_type` + `api_base`**，不含 `keys` / `models`，确保 keys 或 models 变动不会产生新 fingerprint，旧结果仍可被正确覆盖。

Fingerprint 是系统内部路由用的标识符，**不在任何 JSON 内容中存储，也不在前端展示**。前端识别 provider 用 `api_base` 主域名 + `provider_type`。

---

## 3. KV 键位设计

| KV key | 内容 | 说明 |
|---|---|---|
| `app_settings` | `app_settings` 对象（见第 4 节） | 前端写，GHA 读 |
| `results:{fingerprint}` | 单 provider 最新测试结果（见第 5 节） | GHA 写，前端读 |
| `checkpoint:{fingerprint}` | 单 provider 进行中 checkpoint（见第 6 节） | GHA 读写，前端只读摘要 |

`ADMIN_PASSWORD` 留在 Cloudflare Secrets（门禁，不可存 KV 自举）。

`PAGES_URL` 留在 GHA Secrets（鸡生蛋：读 KV 之前必须知道 KV 所在的 Pages URL）。`pages_url` 字段从 `app_settings` 中移除，因为 GHA 已经通过 Secret 知道，前端也知道自己的域名（`window.location.origin`），不需要再从 KV 读。

---

## 4. `app_settings` 结构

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

`POST /api/settings` 全量替换整个对象。`providers[]` 顺序由前端维护，后端不排序。

---

## 5. 测试结果结构（KV key: `results:{fingerprint}`）

`async_test_keys.py` 完成一个 provider 测试后 POST 上传，由 worker 写入 `results:{fingerprint}`。

```json
{
  "provider_type": "openai",
  "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "uploaded_at": "2026-05-20T02:15:00Z",
  "valid_keys": ["sk-aaa", "sk-bbb"],
  "invalid_records": [
    {
      "api_key": "sk-ccc",
      "error_reason": "Key 专属硬伤 (Hard Failure - 401)",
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
- JSON 内容中**不存储 fingerprint**，fingerprint 已体现在 KV key 名称中
- `provider_type` 和 `api_base` 必须保留，前端展示时需要用来匹配对应 provider
- `uploaded_at` 由 `_worker.js` 在写入时附加，Python 脚本本身不生成此字段
- `model_performance.sample` 含 `has_thinking`（布尔值）、`thinking`、`content` 三个字段
- 每次上传**覆盖**旧值，始终只保留最新一次结果

---

## 6. Checkpoint 结构（KV key: `checkpoint:{fingerprint}`）

脚本执行中途每 N 个任务写一次，用于中断后续跑。续跑完成并成功上传结果后删除。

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
- JSON 内容中**不存储 fingerprint**，fingerprint 已体现在 KV key 名称中
- `dead_keys` 是完整列表（续跑时需要恢复为 `set`）
- `results` 是完整半成品 dict（续跑时恢复，跑完后直接用来生成最终报告，不是"接在一起"而是**本来就是同一份**）
- 前端只读 `provider_type` / `api_base` / `saved_at` / `total_tasks` / `completed_tasks` / `dead_keys`（取 `.length`）显示进度摘要，不展示 `results` 内容

前端 Checkpoint 摘要显示示例：

```
dashscope.aliyuncs.com  [openai]  ⏳ 执行中
进度：87 / 150 任务
已判死 Key：2 个
最后存档：02:10:33
```

---

## 7. API 契约

### 公开端点（无需认证）

| Method | Path | 说明 |
|---|---|---|
| `GET` | `/api/results?fp={fingerprint}` | 读取单 provider 最新结果 |

返回：
```json
{ "exists": true, "results": { /* 第5节结构 */ } }
// 或
{ "exists": false }
```

### 管理端点（需 `Authorization: Bearer <ADMIN_PASSWORD>`）

| Method | Path | 说明 |
|---|---|---|
| `GET` | `/api/settings` | 读取完整 app_settings（含明文 keys） |
| `POST` | `/api/settings` | 全量写入 app_settings；同时清理不再存在的 provider 的 checkpoint |
| `POST` | `/api/results` | GHA 上传单 provider 结果，body 须含 `provider_type` + `api_base` 以计算 fingerprint |
| `GET` | `/api/checkpoint?fp={fingerprint}` | 读取单 provider checkpoint 摘要（前端用） |
| `POST` | `/api/checkpoint` | 写入单 provider checkpoint（body 须含 `provider_type` + `api_base`） |
| `DELETE` | `/api/checkpoint?fp={fingerprint}` | 删除单 provider checkpoint |

`POST /api/results` 处理逻辑：
1. 从 body 的 `provider_type` + `api_base` 计算 fingerprint
2. 写入 `results:{fingerprint}`，附加 `uploaded_at` 时间戳
3. 自动删除 `checkpoint:{fingerprint}`（防止前端继续显示「执行中」）

`POST /api/settings` 附加副作用：
- 比对新旧 `providers[]`，对 identity（`api_base` / `provider_type`）已变更或被删除的旧 provider 自动执行 `kv.delete("checkpoint:{fp}")`
- 仍存在的 provider 的 checkpoint 保持不变

---

## 8. `async_test_keys.py` 行为

### 8.1 本地模式（不设 `PAGES_URL` 环境变量）

- 只测试代码顶部配置区固定的单一 provider（`API_BASE` / `PROVIDER_TYPE`）
- 从本地文件读 keys / models（配置区 `INPUT_FILE_PATH` / `MODELS_FILE_PATH`）
- 支持 `EXTRA_BODY_JSON` 配置项（JSON 字符串，留空则不注入）
- Checkpoint 写本地 `checkpoint.json`（固定路径，非 fingerprint 命名）
- 结果写本地 `async_test_results.json`，不上传

### 8.2 GHA 模式（设有 `PAGES_URL` + `ADMIN_PASSWORD`）

```
1. GET /api/settings
2. 对 providers[] 逐个：
   a. 计算 fingerprint
   b. GET /api/checkpoint?fp=... 尝试恢复进度
   c. 执行多 Key × 多 Model 矩阵测试
      - 测试时根据 `provider_type` 自动拼接端点后缀。
      - Checkpoint 每 N 任务写一次（`POST /api/checkpoint` 推送给 KV，同时可存本地）。
   d. 完成后 POST /api/results（worker 接收时自动删除 KV checkpoint）
   e. 删除本地 checkpoint 文件（`checkpoint.json`）
3. 所有 provider 跑完后通知 Discord（由 GHA workflow YAML 负责）
```

GHA log 中所有涉及 API Key 的输出均使用 `masked = f"{key[:6]}...{key[-4:]}"` 格式，明文 key 不出现在日志里。

### 8.3 核心测试逻辑摘要（不因多 provider 改变）

- 多 Key × 多 Model → asyncio 并发队列（全局默认 `MAX_CONCURRENCY = 2`，可被 provider 的 `max_concurrency` 字段覆盖）
- 单次请求超时 `TOTAL_TIMEOUT = 20s`（纯非流式请求）
- 严格以 HTTP 2xx 且有正文/思考内容判定成功，超时切断记为 499
- 429 / 408 触发一次重试（+2s 等待，惩罚时间叠加）
- 401 / 403，或错误信息含 `balance` / `quota` 字符串 → Key 熔断，加入 `dead_keys`，跳过剩余模型
- 成功判定：`has_content or has_thinking`（有正文或有思考内容均视为成功）
- 交叉验证：`proven_working_models` 决定软失效判断

---

## 9. 前端行为

### 9.1 来源管理 Tab（首页，默认 Tab）

- 展示所有 provider 卡片，每张卡片显示：
  - 左上角**勾选框**，用于批量操作
  - `provider_type` badge；若 `enabled: false` 则卡片加 `provider-card--disabled` 样式，最后一行最左侧以纯文本（与数字同字号、同字重，不加底色边框）显示「已停用」（2026-11-10 修订：原本是标头里的一颗警告色徽章）
  - 设了别名就显示别名、没设就显示 `api_base` 主域名（截取，过长加省略号；原始 `api_base` 留在 `title` 提示里）
  - Key 数量（行数统计）、Model 数量（逗号分隔计数），整组靠卡片右侧对齐，数字变宽时往左长、右侧与间距都不动
  - 若 `max_concurrency` 不为 `null`，额外显示「并发: N」
- 卡片区上方有**批量操作按钮**「批次启用」/「批次停用」：选中任意卡片后激活，点击后对所有已选 provider 批量更新 `enabled` 状态并清空选取
- **新增 / 编辑**弹出 modal（`enabled` 状态**不在**此 modal 中修改，通过卡片勾选框 + 批量操作完成）：
  - `provider_type`：带箭头下拉选择（选项：`openai` / `ollama` / `gemini` / `anthropic`，附加各自端点后缀的 Tooltip 提示）
  - `api_base`：文字输入
  - `API Keys`：多行 lined-editor（带行号），定高带内部滚动
  - `Models`：多行 lined-editor（带行号），定高带内部滚动（保存时自动清理多余逗号）
  - `Extra Body`：多行 lined-editor（带行号），选填 JSON，带实时格式验证状态提示
  - `Max Concurrency`：数字输入，选填，留空则使用全局默认值
- **删除**：卡片删除按钮
- 所有变动 → `POST /api/settings`（全量提交整个 `providers[]`）
- 登录后展示完整明文 key（无需掩码，因为已认证）

### 9.2 测试结果 Tab

- 从 `GET /api/settings` 取 providers 列表
- 对每个 provider 计算 fingerprint，并发调用：
  - `GET /api/results?fp=...`
  - `GET /api/checkpoint?fp=...`
- 区块按「执行中」优先排序：有 usable checkpoint（checkpoint 比结果更新或无结果）的 provider 排最前
- 每个 provider 显示一个**可折叠区块**，header 显示主域名 + `provider_type`
- 若 checkpoint 存在，在区块顶部显示进度摘要（`completed/total`、死 key 数、最后存档时间）
- 区块展开内容（来自 results）：
  - **有效 Key**：带行号的 lined-editor 只读框（一行一个，明文）+ 一键复制
  - **有效模型**：带行号的 lined-editor 只读框（逗号分隔，自动换行）+ 一键复制
  - **模型性能列表**：表格，每行一个模型，含 sample 弹窗按钮
  - **无效 Key**：按 `error_reason` 分组折叠，含 `failed_models_details`
  - **失效模型**：逗号分隔纯文本

### 9.3 应用设定（topbar modal）

- GitHub Actions URL（「立即执行」按钮跳转目标）
- Discord Webhook URL（附带一键「测试」按钮，点击直接从前端 POST 测试消息）
- `pages_url` 字段已移除（GHA 从 Secret 读，前端从 `window.location.origin` 得到）
- 变动 → `POST /api/settings`（merge 更新，不覆盖 providers）

### 9.4 深浅色模式

- topbar 提供切换开关（🌙 / ☀️ 图标）
- 状态优先读 `localStorage`，初始 fallback `prefers-color-scheme`
- CSS 通过 `data-theme="dark" / "light"` 切换

### 9.5 Mock 数据（开发用）

通过在 URL 附加 `?mock` 进入开发模式（例：`http://127.0.0.1:8788/?mock`）。
此时系统会跳过登入验证，并直接读取本地的 `public/mock.json` 档案来渲染全套设定、进度及结果资料，无需发送真实 API 请求。

---

## 10. 前端 UI 规范

- **字体**：正文 16px，辅助文字 14px，代码 / key 使用等宽字体，最小不低于 13px
- **间距**：区块间 `gap: 1.5rem`，表单字段间 `gap: 1rem`，label 与 input 间 `gap: 0.5rem`
- **弹窗设计**：所有 Modal 在电脑版和手机版均采取「屏幕正中央置中（并保留 padding）」设计，内容过长时自动出现内部滚轮，且只在 footer 保留取消/储存按钮。
- **过长文字**：非关键区块（api_base 主域名展示、模型名列表等）超长时用 `text-overflow: ellipsis` 截断，不让布局撑破
- **RWD (手机版)**：断点 `640px`。Topbar 转为汉堡抽屉选单（从右侧滑出，点击外部可关闭）。表单变为单列。
- **登录防闪烁**：运用 App Shell 骨架屏架构与 `<head>` 的 inline-script 检查 `localStorage`，若已有 Token 会利用纯 CSS 瞬间隐藏登入画面，无缝等待接口验证。

---

## 11. GitHub Actions Workflow

GHA Secrets（仅需两个）：
- `PAGES_URL`：Pages 域名（如 `https://xxx.pages.dev`）
- `ADMIN_PASSWORD`：与 Cloudflare Pages 一致

Discord 通知由 GHA workflow YAML 的独立 step 负责，从 `GET /api/settings` 读取 `discord_webhook_url` 后 POST。消息中的 Pages 链接直接用 `$PAGES_URL`（来自 Secret），不需要从 KV 读。

---

## 12. 部署流程

### Cloudflare Pages

1. Pages 项目输出目录：`public`
2. Environment Variables → `ADMIN_PASSWORD`
3. Functions → KV namespace bindings → 变量名 `KV_STORE`

### GitHub Actions

Repo Secrets：`PAGES_URL`、`ADMIN_PASSWORD`

### 首次完整验证顺序

```
1. 部署 Pages
2. 前端登录 → 来源管理 → 添加至少一个 provider（填 keys + models）
3. Topbar 设定 → 填 GitHub Actions URL（可选 Discord Webhook）
4. GitHub Actions 手动触发
5. 测试结果 Tab → 确认结果已上传
```

---

## 13. 不在范围内的内容

- 视觉模式（vision）：已移除
- Tester / Benchmark 分离：已合并为单次执行
- `runner.py`：已废弃
- `wrangler.toml`：不使用
- `pages_url` KV 字段：已移除（GHA 用 Secret，前端用 `window.location.origin`）
- Fingerprint 在任何 JSON 内容中存储或前端展示：不做
