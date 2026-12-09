# 账号体系与跨端中继 — 设计与运维手册

> 更新日期：2026-12-07  
> 对应模块：`apps/cloud-relay` · `packages/protocol-sdk/src/cloud.ts` · `packages/agent-daemon/src/transport/cloud-link.ts` · Web「账号与设备」页

---

## 一、三个核心决策

| 问题 | 决策 | 理由 |
| :--- | :--- | :--- |
| 数据存哪 | **Supabase 云 Postgres**（生产）；开发期内嵌 **PGlite** 自动兜底 | 同一份 `migrations/001_init.sql` 驱动两种环境，零外部依赖即可本地跑通；后续迁自建 Postgres 只改 `DATABASE_URL`，业务代码零改动 |
| 用什么注册登录 | **邮箱验证码免密登录**（未注册邮箱自动建号）+ **GitHub / Google OAuth** | 无密码体系，邮箱通道零成本先行（开发期验证码打控制台，上线接 SMTP/Resend）；OAuth 走标准授权码流程，凭证配好即生效。旧密码接口仅为历史客户端兼容保留 |
| 手机怎么与桌面打通 | **云端 WebSocket 中继**：桌面 Daemon 主动出站连接，手机经同一中继按账号路由 | 出站连接彻底绕过 NAT，无需公网 IP / Tailscale；业务消息复用既有 JSON-RPC 契约，中继只转发信封不解析业务 |

本地 personal 模式（本机访问密码 + Tailscale 直连）**原样保留**，Web「账号与设备」页可一键切换两种连接模式。

## 二、账号与凭证设计

### 数据表（`apps/cloud-relay/migrations/001_init.sql`）
- `users`：邮箱唯一；新账号一律免密（历史密码列为 scrypt 加盐哈希，仅供旧客户端兼容）
- `oauth_accounts`：GitHub / Google 身份绑定（同邮箱自动合并账号）
- `auth_sessions`：refreshToken 只存 **SHA-256 摘要**；旋转式刷新，旧 token 重放 → **吊销该用户全部会话**
- `email_codes`：验证码哈希 + 10 分钟时效 + 5 次试错上限
- `oauth_flows`：state 防 CSRF；回调后签发**一次性兑换码 otc**（Token 不进 URL）
- `devices`：桌面设备接入凭证 deviceToken 只存哈希，**仅创建时展示一次**
- `push_settings`：个人离线推送渠道（Bark / Telegram / 飞书）

### 双 Token 会话
- `accessToken`：JWT（HS256，jose 签发），默认 **15 分钟**，客户端临期自动静默续期
- `refreshToken`：不透明随机串，默认 **30 天**，每次刷新旋转作废旧值
- 登录限流：单 IP 滑动窗口（默认 60s / 20 次）

### REST 接口（前缀 `/v1`）
`auth/email-code/send` · `auth/email-code/login` · `auth/refresh` · `auth/logout` · `auth/me` · `auth/oauth/:provider/start|callback` · `auth/oauth/exchange` · `devices`(GET/POST/DELETE) · `push`(GET/PUT)

历史客户端兼容（Web / 桌面端已不再调用）：`auth/register` · `auth/verify-email` · `auth/resend-code` · `auth/login` · `auth/forgot-password` · `auth/reset-password`

错误码统一沉淀在 `protocol-sdk` 的 `CLOUD_ERRORS`（-33001 ~ -33010）。

## 三、手机 ↔ 桌面消息链路

```
桌面 Daemon ──出站 WSS(deviceToken)──▶ ┌────────────┐ ◀──WSS(accessToken)── 手机浏览器 / 远端 Web
  cloud-link.ts                       │  RelayHub  │
  （回环复用本机全部业务处理器）        └────────────┘
                                      按 userId 硬隔离
```

1. **桌面侧**：`cloud-link.ts` 检测到 `CLOUD_RELAY_URL + CLOUD_DEVICE_TOKEN` 后自动出站接入；云端请求经**进程内回环客户端**（可信会话过 auth.verify）交给现有 ws-server 处理——鉴权门禁、事件广播、审批锁、对话流归属全部复用，业务处理器零改动。
2. **手机侧**：登录云端账号后连 `/v1/relay/client`，业务 RPC 包装 `{kind:"rpc", deviceId, request}` 信封；中继分配 `rid` 路由到目标设备，响应按 `rid` 回程。
3. **事件**：Daemon 广播（DAG 进度 / 审批 / 对话流）经 `{kind:"event"}` 信封推给该用户全部在线客户端；断线补拉复用 Daemon 的 `task.events(seq)` / `approval.list` 持久化回放，**中继无需自建离线队列**。
4. **离线唤醒**：`approval.required` 挂起且该用户无任何在线客户端 → 推送 Bark / Telegram / 飞书，点击直达审批中心。
5. **安全边界**：客户端只能触达自己名下设备；deviceToken / refreshToken / 密码全部只存哈希；同设备重复接入踢旧保新；rid 120s 超时兜底。

## 四、本地跑通（5 分钟）

```bash
pnpm install
pnpm relay:dev          # 启动 cloud-relay（PGlite + 控制台验证码，端口 9600）
pnpm daemon:dev         # 启动桌面 Daemon（端口 9527）
pnpm --filter @myagent/web dev   # Web 工作台（端口 3000）
```

1. 打开 Web →「账号与设备」→ 注册（验证码看 cloud-relay 控制台）→ 自动登录
2. 「添加设备」→ 复制生成的 `CLOUD_RELAY_URL` / `CLOUD_DEVICE_TOKEN`
3. 带这两个环境变量重启 Daemon → 设备显示在线
4. 「连接模式」切到**云端中继** → 对话台 / 桌面控制 / 审批全部走云端链路（手机浏览器同一地址同样操作）

端到端验证：`pnpm relay:smoke`（注册/登录/会话安全/真实 Daemon 接入/中继 RPC 往返，全绿）。

## 五、生产部署清单

部署资产已备齐：`apps/cloud-relay/Dockerfile`（多阶段构建 + `pnpm deploy` 自包含产物，产物已本机验证可运行）、`apps/cloud-relay/deploy/Caddyfile.example`（自动 HTTPS + WSS 透传）、`scripts/preflight.mjs` 上线预检。

**第一步：需要你账号操作的部分（约 20 分钟）**
1. **Supabase**：supabase.com 建项目 → SQL Editor 执行 `migrations/001_init.sql`（或留空由服务启动自动迁移）→ Connect 复制连接串（Transaction Pooler 6543 已兼容）
2. **GitHub OAuth**：Settings → Developer settings → OAuth Apps → New，回调填 `https://relay.你的域名/v1/auth/oauth/github/callback`
3. **Google OAuth**：console.cloud.google.com → APIs & Services → Credentials → OAuth Client（Web），回调填 `https://relay.你的域名/v1/auth/oauth/google/callback`
4. **Resend**：resend.com 建 API Key + 验证发信域名

**第二步：服务器配置**
1. 复制 `apps/cloud-relay/.env.example` 为 `.env`，填入上一步拿到的一切；生成密钥：`openssl rand -hex 48` → `AUTH_JWT_SECRET`
2. 必配：`DATABASE_URL`、`AUTH_JWT_SECRET`、`CLOUD_RELAY_PUBLIC_URL=https://relay.你的域名`、`WEB_APP_URL=https://app.你的域名`
3. **预检**：`pnpm --filter @myagent/cloud-relay check:prod` —— 必须项全绿才继续（会实测数据库连通与表结构）

**第三步：构建与启动**
```bash
docker build -f apps/cloud-relay/Dockerfile -t myagent-cloud-relay .
docker run -d --name cloud-relay -p 9600:9600 --env-file apps/cloud-relay/.env myagent-cloud-relay
# 反代：deploy/Caddyfile.example 替换域名后 caddy reload
# Web 构建注入 NEXT_PUBLIC_CLOUD_API_URL=https://relay.你的域名
```

## 六、已知边界

- 中继当前单实例（内存路由表）；横向扩展需引入 Redis Pub/Sub 做跨实例路由（契约不变）
- 对话流事件经中继广播给同账号全部客户端（同用户多端可见，属预期行为）
- 手机号短信登录、微信扫码登录未实现（需服务商资质，契约层预留扩展位）