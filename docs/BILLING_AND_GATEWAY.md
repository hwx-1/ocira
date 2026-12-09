# 商业化计费与 official-cloud 云网关 — 运营与部署手册

> 更新日期：2026-12-08
> 对应模块：`apps/cloud-relay/src/billing` · `apps/cloud-relay/src/ai/gateway.ts` · `packages/protocol-sdk/src/billing.ts` · Web「账单与订阅」页

---

## 一、计费模型

| 概念 | 口径 |
| :--- | :--- |
| 算力点（credits） | 统一计量单位（整数）。模型费率 = 每 1K 输入/输出 token 折算的算力点 |
| 套餐 | free（10 万点/30 天）· pro（200 万点/30 天，¥49）· team（1000 万点/30 天，¥199），目录在 `src/billing/plans.ts` |
| 周期发放 | 惰性结算：访问账单或发起请求时，跨周期自动发放当期点数；付费到期自动降回 free |
| 扣减 | 请求前预检余额（免费模型放行）→ 请求后按上游 usage 原子扣减；允许小幅透支，下一次请求 402 拦截 |
| usage 缺失兜底 | 上游不返回 usage 时按输出字符数 ≈4 字符/token 估算，宁可粗估不可漏计 |
| BYOK | 用户自带 Key 走本地 Daemon 直连厂商，**不经云网关、永远免费** |
| 收款 | 当前兑换码运营；`billing_orders` 表与下单/确认接口已预留，接 Stripe/微信/支付宝时由支付回调触发同一 `adminCompleteOrder` 发放逻辑 |

安全红线：**平台厂商 Key 只存云服务器**（`official-models.json`），绝不下发；用户侧只持有平台签发的 accessToken。兑换码与 refreshToken 服务端只存 SHA-256 摘要。

## 二、接口清单

### 用户端（Bearer accessToken）
- `GET /v1/billing/plans` 套餐目录（无需登录）
- `GET /v1/billing/overview` 套餐 + 余额 + 30 天用量 + 模型费率公示
- `GET /v1/billing/usage?limit=50` 请求级用量明细
- `GET /v1/billing/ledger?limit=30` 算力点账本（发放/兑换/扣减/调账）
- `POST /v1/billing/redeem` `{ code }` 兑换码核销
- `POST /v1/billing/orders` `{ productId }` 下单（预留，返回 paymentEnabled=false）
- `GET /v1/billing/orders` 我的订单

### 云网关（OpenAI 兼容；Bearer accessToken）
- `GET /v1/ai/models` 模型目录（含费率）
- `POST /v1/ai/chat/completions` 对话（支持 SSE 流式，自动注入 `stream_options.include_usage`）

### 管理端（`x-admin-key: <ADMIN_API_KEY>`；未配置密钥则整体关闭）
- `POST /v1/admin/redeem-codes` 批量生成兑换码（明文仅本次返回）
- `GET /v1/admin/redeem-codes` 兑换码列表与核销进度
- `POST /v1/admin/users/:id/balance` `{ amount, note }` 人工调账（正负整数）
- `POST /v1/admin/orders/:id/complete` 人工确认收款 → 发放套餐权益

错误码：`BILLING_ERRORS`（-33011 ~ -33017），与账号 `CLOUD_ERRORS` 同区间延续。

## 三、兑换码运营示例

```bash
RELAY=https://relay.你的域名
ADMIN=<ADMIN_API_KEY>

# 生成 10 张专业版月卡（一码一用）
curl -sX POST $RELAY/v1/admin/redeem-codes -H "x-admin-key: $ADMIN" -H 'Content-Type: application/json' \
  -d '{"kind":"plan","planId":"pro","durationDays":30,"count":10,"note":"首发售卖"}'

# 生成 1 张 50 万点充值码，可供 100 个账号兑换（活动发放）
curl -sX POST $RELAY/v1/admin/redeem-codes -H "x-admin-key: $ADMIN" -H 'Content-Type: application/json' \
  -d '{"kind":"credits","credits":500000,"maxRedemptions":100,"note":"拉新活动"}'

# 用户侧：Web「账单与订阅」页输入 MYA-XXXX-XXXX-XXXX，或
curl -sX POST $RELAY/v1/billing/redeem -H "Authorization: Bearer <accessToken>" -H 'Content-Type: application/json' \
  -d '{"code":"MYA-XXXX-XXXX-XXXX"}'
```

## 四、云网关供给配置

复制 `apps/cloud-relay/official-models.example.json` 为服务器上的 `official-models.json`。默认位置是 `CLOUD_RELAY_HOME`，也可用 `OFFICIAL_MODELS_CONFIG` 指定路径。配置完成后重启 Cloud Relay。

三端接入方式：
- **Web / 手机端**：登录云账号后直接请求 `https://relay.你的域名/v1/ai/models` 与 `/v1/ai/chat/completions`（Bearer accessToken）
- **桌面端**：登录云账号后由桌面端通过 `cloud.session` RPC 把会话推给本机 Agent 引擎，引擎自动续期并调用云网关；模型池「新增通道」选 official-cloud 预设时 `baseUrl` = `https://relay.你的域名/v1/ai`，`apiKey` 固定 `cloud-session`（由引擎注入当前 accessToken）
- 熔断降级 / 加权轮询等模型池能力全部复用，Daemon 零改动。

官方目录配置要点：
- 填写每款模型各自的真实 `upstreamModel`、OpenAI 兼容 `baseUrl`、每千输入和输出 token 的算力点费率。用 `apiKeyEnv` 指向服务端环境变量，也可沿用现有配置文件里的 `apiKey`。
- 公开 `id` 决定用户选中的型号。同一 ID 下的 `channels` 可接入多个等价通道。相同上游账号的并发和冷却状态共享，首个有效 SSE 事件前可切换备用通道。旧版单通道配置仍可读取。
- 官方模型上桌面 Agent 菜单前，按实际测试结果填写 `tool_use`、`structured_output` 和 `vision` 能力。自动选择使用有可用通道且匹配任务能力的非旗舰模型。
- 桌面端登录云账号后通过 `cloud.session` 同步官方目录；自带模型（BYOK）在桌面「设置 → 模型」测试并添加，推理通过引擎直连供应商。

## 五、部署增量（在既有账号部署之上）

1. 代码更新后重新构建镜像（`apps/cloud-relay/Dockerfile` 不变）；`002_billing.sql` 随服务启动**自动迁移**，无需手工执行
2. `.env` 新增：`ADMIN_API_KEY`（`openssl rand -hex 32`）、`OFFICIAL_MODELS_CONFIG`（可选）
3. 服务器上放置 `official-models.json`（平台 Key），注意文件权限 600
4. Web 重新构建发布（新增「账单与订阅」页，`NEXT_PUBLIC_CLOUD_API_URL` 不变）
5. 验证：`pnpm --filter @myagent/cloud-relay smoke:billing`（本地 34 项断言）；线上 `curl $RELAY/v1/billing/plans`

## 六、已知边界

- 扣减为单实例原子 UPDATE；横向扩展时账本无需改造，Postgres 行级原子性天然跨实例安全
- 在线支付未接入（需商户资质）；订单表与发放逻辑已预留，接入时只加「创建支付单 + 回调验签」两段
- 流式请求客户端中途断开：上游立即中止，已产生内容按 usage/估算计量，状态记 `aborted`
- 套餐权益按「算力点 + 同账号三端可用」口径展示，不限设备台数
