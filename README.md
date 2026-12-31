# astra-relay

极简 OpenAI 兼容多源中转 + 管理后台（单文件 Node 服务，无第三方依赖），给 Altare 等 Docker 应用托管用。

## 服务地址

- 主域名（自定义绑定）：`https://momy.us.ci`
- OpenAI 兼容接口 Base URL：`https://momy.us.ci/v1`
- 管理后台：`https://momy.us.ci/admin`
- 平台原始域名（备用，仍可用）：`https://sub2api-nsrm.go.altare.global`

## 功能

- OpenAI 兼容接口：`GET /v1/models`、`POST /v1/chat/completions`、`/v1/responses`、`/v1/embeddings`、`/v1/completions`（非流式和 SSE 流式都支持）
- **按模型配置多个上游源**：每个模型下可以加多个厂家的源（名称、Base URL、API Key、可选模型映射、启用/停用、上下调整顺序）
- **自动切换**：请求按顺序尝试源，某个源连接失败 / 超时 / 返回非 2xx / 返回 error JSON 时，自动切到下一个源；失败的源进入冷却期（60s 起，指数退避，最长 600s），冷却期内优先走其它源；全部源都在冷却时仍按顺序兜底尝试
- 用户前台（控制台式布局）：左侧边栏导航，包含「概览」「在线对话」「模型广场」「费用账单」「API 密钥」「账户设置」「接入文档」，hash 路由无刷新切换；新密钥只在创建时显示一次并自动设为当前对话密钥；前台不提供未登录直接填写/设置密钥的入口
- **模型费率与按量计费**：后台可设置全局默认输入/输出单价（每百万 Token）和按次附加费、结算币种（CNY ¥ / USD $），也可为每个模型单独覆盖费率；仅对模型推理接口（chat/completions、responses、completions、embeddings）且 HTTP 2xx 成功的请求计费，拉取 `/v1/models` 和失败请求不计费；账单记录当时的费率快照，改费率不影响历史账单
- **个人中心与费用账单**：用户个人页展示累计/今日/近 24h 调用次数、Token、费用与近 14 天趋势图；「费用账单」页支持按时间范围（24h/7d/30d/90d/全部）与模型筛选、分页查询逐笔费用明细、导出 CSV；「账户设置」支持自助修改密码
- **持久化用量与账单**：用户用量聚合保存在 `users.json`（按日/按模型分桶），逐笔计费流水独立保存在 `<DATA_DIR>/ledger.json`（默认最多 20000 条，可用 `LEDGER_MAX` 调整），清空后台「调用记录」不会清除历史账单；流式 `/chat/completions` 自动注入 `stream_options.include_usage` 以统计 Token（上游不支持时会自动回退重试）
- **管理后台（侧边栏布局）**：包含「运营总览」「账号与审核」「模型费率设置」「费用与账单」「模型与源管理」「源连通率」「调用记录与风控」「接入文档」，账号列表展示各账号累计用量与费用并支持重置用量
- **账号管理系统**：用户名 + 密码注册申请，**需管理员审核通过后**才能登录和创建密钥（HttpOnly cookie 会话 30 天），每账号最多 10 个有效 API 密钥；`/v1/*` 同时校验账号密钥和原有 `API_KEYS`（账号待审核返回 403，账号被停用返回 403 `account_disabled`，密钥被撤销返回 401）；数据保存在 `<DATA_DIR>/users.json`，密码使用 scrypt 哈希、密钥只保存 SHA-256 指纹和掩码
- 管理后台「账号管理」：查看账号与密钥掩码、审核通过/拒绝待审核申请、停用/启用/删除账号、直接新建已启用账号、撤销密钥、开关前台注册申请入口
- 管理后台：浏览器打开 `/admin`，输入 `ADMIN_PASSWORD` 登录后可增删模型、增删改源、拖动顺序（↑/↓）、逐源测试、查看状态
- **调用记录**：记录每次 `/v1` 请求的时间、状态、模型/源、Key 掩码、来源 IP、耗时、Token 和错误摘要（不保存对话内容和完整 Key），后台「调用记录」页支持按状态/关键词筛选、清空；持久化到 `<DATA_DIR>/calls.json`（最多保留 2000 条，可用 `CALL_LOG_MAX` 调整）
- **防恶意调用**：按客户端 Key / 来源 IP 的每分钟限流 + 最大并发限制，支持封禁 IP / Key（立即返回 403 `blocked_ip` / `blocked_key`）并在后台一键解封；默认启用（每 Key 300 次/分钟、每 IP 600 次/分钟、每 Key 16 并发、每 IP 32 并发），后台修改立即生效并持久化到 `<DATA_DIR>/abuse.json`
- 数据持久化：`<DATA_DIR>/config.json`（模型与源）、`users.json`（账号与密钥）、`stats.json`、`calls.json`、`abuse.json`

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `PORT` | 监听端口，默认 `8080` |
| `API_KEYS` | 允许调用 `/v1` 的客户端密钥，逗号分隔 |
| `ADMIN_PASSWORD` | 管理后台 `/admin` 的登录密码 |
| `DATA_DIR` | 数据目录，默认优先 `/data`，不可写则用 `./data` |
| `UPSTREAM_BASE_URL` / `UPSTREAM_API_KEY` / `MODELS` | 仅**首次启动**（还没有 `config.json` 时）用于生成初始模型和默认源；之后以配置文件为准 |
| `FAILOVER_COOLDOWN_SEC` | 源失败后的基础冷却秒数，默认 `60` |
| `FAILOVER_MAX_COOLDOWN_SEC` | 冷却上限秒数，默认 `600` |
| `UPSTREAM_TIMEOUT_MS` | 非流式请求超时毫秒，默认 `300000` |
| `STREAM_TIMEOUT_MS` | 流式请求等待响应头的超时毫秒，默认 `120000` |
| `CALL_LOG_MAX` | 调用记录最多保留条数，默认 `2000`（范围 100–10000） |

## 管理后台 API（`/admin/api/*`，需 `x-admin-key: <ADMIN_PASSWORD>` 或登录 cookie）

- `POST /admin/api/login` `{password}`
- `POST /admin/api/logout` 用于撤销当前浏览器管理员会话
- `GET  /admin/api/state`
- `POST /admin/api/model/add` `{id}` / `model/update` `{id, enabled}` / `model/delete` `{id}` / `model/merge` `{fromId, toId}`（源并入 `toId` 并去重，旧 ID 保留为兼容别名）
- `POST /admin/api/source/add` `{modelId, name, baseUrl, apiKey, model, headers?}`（`headers` 为可选对象，如 `{"origin":"https://example.com","referer":"https://example.com/"}`，用于需要浏览器来源头的上游）
- `POST /admin/api/source/update` `{modelId, sourceId, name?, baseUrl?, apiKey?, model?, headers?, enabled?}`
- `POST /admin/api/source/delete` `{modelId, sourceId}`
- `POST /admin/api/source/move` `{modelId, sourceId, dir: "up" | "down"}`
- `POST /admin/api/source/test` `{modelId, sourceId}`
- `GET  /admin/api/calls?limit=200`：最近调用记录、近 24 小时汇总和防滥用配置/封禁名单
- `POST /admin/api/calls/clear`：清空调用记录
- `POST /admin/api/abuse/settings` `{enabled, perKeyRpm, perIpRpm, maxConcurrentPerKey, maxConcurrentPerIp}`：保存限流/并发设置（0 表示不限制）
- `POST /admin/api/abuse/block-ip` `{ip, note?}` / `abuse/unblock-ip` `{ip}`
- `POST /admin/api/abuse/block-key` `{key}` 或 `{keyHash, keyMask}` / `abuse/unblock-key` `{id}`
- `GET  /admin/api/accounts`：账号列表、密钥掩码、有效密钥数与注册开关
- `POST /admin/api/account/status` `{userId, status: "pending" | "active" | "disabled"}`（`active` 即审核通过）
- `POST /admin/api/account/create` `{username, password}`（管理员直接新建已启用账号）
- `POST /admin/api/account/delete` `{userId}`
- `POST /admin/api/account/key/revoke` `{userId, keyId}`
- `POST /admin/api/account/settings` `{allowRegistration}`
- `POST /admin/api/account/usage/reset` `{userId}`：清零指定账号的累计用量与账单流水
- `POST /admin/api/pricing/save` `{currency: "CNY"|"USD", defaultInput, defaultOutput, defaultPerCall, rates: { [modelId]: {input, output, perCall} }}`：保存全局默认费率与各模型独立费率（rates 中未列出的模型使用默认费率）
- `GET  /admin/api/billing?days=30&userId=&limit=200`：全站费用统计、按模型费用汇总与最近计费流水

## 用户账号 API（`/account/api/*`，浏览器 cookie 会话）

- `POST /account/api/register` `{username, password}`：提交注册申请，账号状态为 `pending`，不创建密钥也不写入登录 cookie；需管理员审核通过后才能登录
- `POST /account/api/login` `{username, password}` / `POST /account/api/logout`
- `GET  /account/api/me`：当前账号、密钥掩码、调用量/费用汇总、近 14 天趋势与公开模型费率
- `GET  /account/api/billing?days=30&model=&limit=20&offset=0`：当前登录用户自己的费用明细与筛选汇总（`format=csv` 导出带 BOM 的 CSV）
- `GET  /account/api/pricing`：公开模型费率表
- `POST /account/api/password` `{currentPassword, newPassword}`：修改登录密码
- `POST /account/api/keys/create` `{name}`：创建密钥（返回一次完整 `createdKey.token`）
- `POST /account/api/keys/revoke` `{id}`：撤销密钥，立即失效
- 账号密钥直接作为 `Authorization: Bearer sk-astra-...`（或 `x-api-key`）调用 `/v1/models`、`/v1/chat/completions` 等接口

## 本地运行

```bash
PORT=8080 API_KEYS=sk-test ADMIN_PASSWORD=admin \
UPSTREAM_BASE_URL=https://arcabox.org/v1 UPSTREAM_API_KEY=sk-xxx MODELS=gpt-6.3-astra \
node server.js
```

镜像：`ghcr.io/ly194589/astra-relay:latest`（GitHub Actions 自动构建，linux/amd64）。

## 调用记录风控、异常检测与 Codex 本地智能体接入

- 账号级调用记录：每个账号独立持久化最近 300 次 `/v1/*` 请求元数据（`user.recentCalls`，含来源 IP、客户端 UA、模型、状态与 Token，不受全站 `callLog` 2000 条滚动或清空影响）。封禁/停用拦截的请求也会归因记录到对应账号。
- 用户接口：`GET /account/api/calls`（支持 `days/status/ip/model/limit/offset` 过滤，`format=csv` 导出含 IP 的 CSV），仅返回当前登录账号自己的记录，不暴露 Key 指纹。
- 管理接口：`GET /admin/api/calls?userId=...`（按账号下钻查询，返回 `account`、`ips` 与记录）、`/admin/api/anomalies`、`POST /admin/api/anomalies/dismiss`、`POST /admin/api/anomalies/restore`；解封 Key 支持按 `id` 或 `keyHash`。
- 异常检测规则：鉴权爆破（10 分钟 ≥12 次 401）、频繁限流（10 分钟 ≥8 次 429）、单账号多 IP（30 分钟 ≥5 个 IP）、费用激增、高错误率与封禁后持续重试；告警自带封禁/停用/忽略等一键处置入口，不自动误封。
- Responses 双向桥接：`/v1/responses` 在上游不支持（404/405/接口停用等）时自动转换为 `/v1/chat/completions`，请求、非流式 JSON 与流式 SSE 事件、工具调用与 usage 统计均双向转换。
- 工具脚本下载（静态模板，浏览器本地替换密钥）：`GET /tools/install-codex.ps1`、`GET /tools/install-codex.sh`、`GET /tools/astra-local-bridge.mjs`（本地 127.0.0.1 OpenAI 兼容转发桥）。
