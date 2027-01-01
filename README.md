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
- 用户前台（控制台式布局）：左侧边栏导航，包含「概览」「在线对话」「模型广场」「钱包与邀请」「费用账单」「API 密钥」「账户设置」「接入文档」，hash 路由无刷新切换；新密钥只在创建时显示一次并自动设为当前对话密钥；前台不提供未登录直接填写/设置密钥的入口
- **系统主题适配**：用户前台和管理后台自动跟随操作系统日间 / 夜间外观，系统主题更改时页面即时切换
- **模型费率与按量计费**：后台可设置全局默认输入/输出单价（每百万 Token）和按次附加费、结算币种（CNY ¥ / USD $），也可为每个模型单独覆盖费率；仅对模型推理接口（chat/completions、responses、completions、embeddings）且 HTTP 2xx 成功的请求计费，拉取 `/v1/models` 和失败请求不计费；账单记录当时的费率快照，改费率不影响历史账单
- **个人中心与费用账单**：用户个人页展示累计/今日/近 24h 调用次数、Token、费用与近 14 天趋势图；「费用账单」页支持按时间范围（24h/7d/30d/90d/全部）与模型筛选、分页查询逐笔费用明细、导出 CSV；「账户设置」支持自助修改密码
- **持久化用量与账单**：用户用量聚合保存在 `users.json`（按日/按模型分桶），逐笔计费流水独立保存在 `<DATA_DIR>/ledger.json`（默认最多 20000 条，可用 `LEDGER_MAX` 调整），清空后台「调用记录」不会清除历史账单；流式 `/chat/completions` 自动注入 `stream_options.include_usage` 以统计 Token（上游不支持时会自动回退重试）
- **管理后台（侧边栏布局）**：包含「运营总览」「账号与审核」「模型费率设置」「费用与账单」「模型与源管理」「源连通率」「调用记录与风控」「接入文档」，账号列表展示各账号累计用量与费用并支持重置用量
- **账号管理系统**：用户名 + 密码注册申请，需先验证邮箱，**需管理员审核通过后**才能登录和创建密钥（HttpOnly cookie 会话 30 天），每账号最多 10 个有效 API 密钥；`/v1/*` 同时校验账号密钥和原有 `API_KEYS`（账号待审核返回 403，账号被停用返回 403 `account_disabled`，密钥被撤销返回 401）；数据保存在 `<DATA_DIR>/users.json`，密码使用 scrypt 哈希、密钥只保存 SHA-256 指纹和掩码
- **拉新钱包**：注册奖励分期发放、首次调用奖励、邀请奖励和邀请充值返利统一记入 CNY 奖励钱包，可按最早到期顺序抵扣成功 API 调用费用；用户账单显示抵扣前费用、抵扣金额和抵扣后金额
- 管理后台「账号管理」：查看账号与密钥掩码、审核通过/拒绝待审核申请、停用/启用/删除账号、直接新建已启用账号、撤销密钥、开关前台注册申请入口
- 管理后台：浏览器打开 `/admin`，输入 `ADMIN_PASSWORD` 登录后可增删模型、增删改源、拖动顺序（↑/↓）、逐源测试、查看状态
- **调用记录**：记录每次 `/v1` 请求的时间、状态、模型/源、Key 掩码、来源 IP、耗时、Token 和错误摘要（不保存对话内容和完整 Key），后台「调用记录」页支持按状态/关键词筛选、清空；持久化到 `<DATA_DIR>/calls.json`（最多保留 2000 条，可用 `CALL_LOG_MAX` 调整）
- **防恶意调用**：按客户端 Key / 来源 IP 的每分钟限流 + 最大并发限制，支持封禁 IP / Key（立即返回 403 `blocked_ip` / `blocked_key`）并在后台一键解封；默认启用（每 Key 300 次/分钟、每 IP 600 次/分钟、每 Key 16 并发、每 IP 32 并发），后台修改立即生效并持久化到 `<DATA_DIR>/abuse.json`
- 数据持久化：`<DATA_DIR>/config.json`（模型与源）、`users.json`（账号与密钥）、`growth.json`（邀请、奖励与充值订单）、`ledger.json`（账单）、`stats.json`、`calls.json`、`abuse.json`
- **Altare KV 云备份**：配置 `KV_URL` / `KV_NAMESPACE` / `KV_TOKEN` 后，上述状态文件在修改后自动备份到 Altare KV；启动时会从 KV 恢复缺失或较旧的本地文件。若 KV 恢复校验失败，服务会停止启动以保护云端备份。该备份适用于节点重建和单活动写入实例，多活动副本之间尚无冲突锁或合并能力。后台可用 `GET /admin/api/storage` 查看同步状态、`POST /admin/api/storage/sync` 手动全量同步

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `PORT` | 监听端口，默认 `8080` |
| `API_KEYS` | 允许调用 `/v1` 的客户端密钥，逗号分隔 |
| `ADMIN_PASSWORD` | 管理后台 `/admin` 的登录密码 |
| `DATA_DIR` | 数据目录，默认优先 `/data`，不可写则用 `./data` |
| `KV_URL` / `KV_NAMESPACE` / `KV_TOKEN` | Altare KV 云备份地址、命名空间 ID 与读写令牌（`altr kv attach` 自动注入）；未配置时仅本地持久化 |
| `KV_PREFIX` | KV 中状态键前缀，默认 `state` |
| `UPSTREAM_BASE_URL` / `UPSTREAM_API_KEY` / `MODELS` | 仅**首次启动**（还没有 `config.json` 时）用于生成初始模型和默认源；之后以配置文件为准 |
| `FAILOVER_COOLDOWN_SEC` | 源失败后的基础冷却秒数，默认 `60` |
| `FAILOVER_MAX_COOLDOWN_SEC` | 冷却上限秒数，默认 `600` |
| `UPSTREAM_TIMEOUT_MS` | 非流式请求超时毫秒，默认 `300000` |
| `STREAM_TIMEOUT_MS` | 流式请求等待响应头的超时毫秒，默认 `120000` |
| `CALL_LOG_MAX` | 调用记录最多保留条数，默认 `2000`（范围 100–10000） |
| `TRUST_PROXY` | 是否信任反向代理提供的客户端 IP 头，默认 `true` 以兼容现有反向代理部署。仅在代理会清理并重写这些头时保持开启；直接暴露服务端口时设为 `false` |
| `PUBLIC_BASE_URL` | 对外 HTTPS 网站根地址，例如 `https://momy.us.ci`。mPay 充值必填，回调地址为 `/mpay/notify` |
| `MPAY_BASE_URL` | mPay API 根地址，默认 `https://mpay.loyin.de5.net` |
| `MPAY_MERCHANT_KEY` / `MPAY_MERCHANT_SECRET` | mPay 商户凭证。仅放在部署环境变量或密钥管理器，不写入 Git、配置文件或前端 |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | 邮箱验证码 SMTP 配置。端口默认直连 TLS 465，`SMTP_SECURE=false` 时默认 STARTTLS 587 |
| `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | SMTP 用户名、密码和发件邮箱。`SMTP_FROM` 填单个邮箱地址 |
| `EMAIL_DOMAIN_BLACKLIST` / `EMAIL_BLACKLIST` | 逗号分隔的邮箱域名或完整邮箱黑名单，另有内置一次性邮箱域名拦截 |
| `INVITE_DAILY_LIMIT` | 每位邀请人每天可获得邀请奖励的人数，默认 `10` |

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
- `GET /admin/api/growth`：充值订单摘要、钱包余额和注册黑名单
- `POST /admin/api/growth/blacklist/add` / `growth/blacklist/remove` `{kind: "email"|"domain"|"username"|"ip", value}`：管理注册黑名单
- `POST /admin/api/pricing/save` `{currency: "CNY"|"USD", defaultInput, defaultOutput, defaultPerCall, rates: { [modelId]: {input, output, perCall} }}`：保存全局默认费率与各模型独立费率（rates 中未列出的模型使用默认费率）
- `GET  /admin/api/billing?days=30&userId=&limit=200`：全站费用统计、按模型费用汇总与最近计费流水

## 用户账号 API（`/account/api/*`，浏览器 cookie 会话）

- `POST /account/api/verification/email/send` `{email, username?}` / `verification/email/confirm` `{email, code}`：邮箱验证码发送与确认
- `POST /account/api/register` `{username, password, email, inviteCode?, deviceId}`：邮箱验证后提交注册申请，账号状态为 `pending`，需管理员审核通过后才能登录
- `POST /account/api/login` `{username, password}` / `POST /account/api/logout`
- `GET  /account/api/me`：当前账号、密钥掩码、调用量/费用汇总、近 14 天趋势与公开模型费率
- `GET  /account/api/billing?days=30&model=&limit=20&offset=0`：当前登录用户自己的费用明细与筛选汇总（`format=csv` 导出带 BOM 的 CSV）
- `GET  /account/api/pricing`：公开模型费率表
- `POST /account/api/password` `{currentPassword, newPassword}`：修改登录密码
- `POST /account/api/keys/create` `{name}`：创建密钥（返回一次完整 `createdKey.token`）
- `POST /account/api/keys/revoke` `{id}`：撤销密钥，立即失效
- `GET /account/api/growth`：钱包余额、邀请链接、奖励流水和规则
- `POST /account/api/recharge` `{amount, channel: 1|2}`：通过 mPay 创建微信/支付宝充值订单，返回 `paymentUrl` 和 `outTradeNo`
- `GET /account/api/recharge/status?outTradeNo=...`：查询当前账号的充值订单状态
- 账号密钥直接作为 `Authorization: Bearer sk-astra-...`（或 `x-api-key`）调用 `/v1/models`、`/v1/chat/completions` 等接口

## 拉新钱包和 mPay 充值

- 新账号完成邮箱验证后获得 ¥3 注册奖励，分为 ¥1 即时、¥1 第 3 天、¥1 第 7 天到账；首次成功推理调用奖励 ¥2。好友完成验证并首次成功调用后，邀请双方各得 ¥1；每位邀请人每日最多 10 人。
- 被邀请人首次充值返 15%、后续充值返 8%，返利发放给邀请人；充值本金在 mPay 签名回调确认后立即记入充值账号，返利延迟 7 天到账并于到账后 14 天过期。其他奖励每期到账后 14 天过期。
- 钱包按最早到期优先抵扣成功 API 调用费用。账单展示抵扣前模型费用、钱包抵扣和抵扣后金额，现有调用仍按原账单方式记录。
- IP 和浏览器设备标识以 SHA-256 指纹保存。相同 IP 或设备仅允许一个账号获得奖励。内置一次性邮箱域名、环境变量黑名单及管理员后台的邮箱/域名/用户名/IP 黑名单会拦截注册。
- mPay 回调使用原始请求体验 HMAC-SHA256，校验 5 分钟时间戳、nonce 重放、金额/渠道/订单匹配并做幂等入账。钱包以 CNY 记账，当前 API 费率币种设为 USD 时会停用充值与抵扣，避免无汇率配置时误算。
- 邮箱验证需要部署者配置 SMTP，mPay 需要商户凭证。没有配置时，系统会返回明确错误。短信服务按用户要求暂不接入。
- 钱包和订单写入 `<DATA_DIR>/growth.json`。配置项 `PUBLIC_BASE_URL`、`MPAY_MERCHANT_KEY`、`MPAY_MERCHANT_SECRET`、`SMTP_*` 需设置在部署环境，不要提交到仓库。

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
