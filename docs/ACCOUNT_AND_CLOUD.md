# 账号体系与三端互通 — 设计与运维手册

> 更新日期：2026-12-09
> 对应模块：`apps/cloud-relay` · `packages/protocol-sdk/src/cloud.ts` · `packages/agent-daemon/src/system/cloud-session.ts` · Web `/login` 与 `/app`

---

## 一、三个核心决策

| 问题 | 决策 | 理由 |
| :--- | :--- | :--- |
| 数据存哪 | **Supabase 云 Postgres**（生产）；开发期内嵌 **PGlite** 自动兜底 | 同一份 `migrations/*.sql` 驱动两种环境，零外部依赖即可本地跑通；后续迁自建 Postgres 只改 `DATABASE_URL`，业务代码零改动 |
| 用什么注册登录 | **邮箱验证码 + 手机号短信验证码免密登录**（未注册自动建号）+ **GitHub / Google OAuth** | 无密码体系，邮箱通道支持 SMTP/Resend，短信通道支持阿里云短信 / 通用 Webhook（开发期验证码均打控制台）；OAuth 走标准授权码流程，桌面端同时支持应用内验证码与 Web 浏览器统一回传 |
| 三端怎么打通 | **只共享账号，不接入设备**：一个账号在 Web / 桌面端 / 手机端各自登录，各自直连云网关 `/v1/ai/*` | 账号与额度互通即可；读写本机文件只有桌面端能做，不需要任何设备注册、设备凭证或云端路由 |

云端**没有**「设备」概念：没有设备注册表、没有 deviceToken、没有跨端消息中继、没有离线推送。

| 端 | 能力 | 连接方式 |
| :--- | :--- | :--- |
| Web（`/app`） | 纯对话（对齐 ChatGPT 网页版） | 浏览器直连 cloud-relay `/v1/ai/*` |
| 手机端（iOS） | 纯对话 | App 直连 cloud-relay `/v1/ai/*` |
| 桌面端 | 对话 + 读写本机文件 / 跑任务 / 审批 | 本机 Agent 引擎（`ws://127.0.0.1:9527`）；引擎持云账号会话调用云网关官方模型 |

本地 personal 模式（本机访问密码）**原样保留**，与云账号互不依赖。

## 二、账号与凭证设计

### 数据表（`apps/cloud-relay/migrations/`）
- `users`：邮箱唯一；新账号一律免密（历史密码列为 scrypt 加盐哈希，仅供旧客户端兼容）
- `oauth_accounts`：GitHub / Google 身份绑定（同邮箱自动合并账号）
- `auth_sessions`：refreshToken 只存 **SHA-256 摘要**；旋转式刷新，旧 token 重放 → **吊销该用户全部会话**；`device_name` 仅作为会话客户端标签（Web / 桌面端 / 手机端），不构成设备身份
- `email_codes`：验证码哈希 + 10 分钟时效 + 5 次试错上限
- `oauth_flows`：state 防 CSRF；回调后签发**一次性兑换码 otc**（Token 不进 URL）
- `devices` / `push_settings`：已由 `004_drop_devices.sql` 删除（`ai_usage_logs.device_id` 一并去掉）

### 双 Token 会话
- `accessToken`：JWT（HS256，jose 签发），默认 **15 分钟**，客户端临期自动静默续期
- `refreshToken`：不透明随机串，默认 **30 天**，每次刷新旋转作废旧值
- 登录限流：单 IP 滑动窗口（默认 60s / 20 次）

### REST 接口（前缀 `/v1`）
`auth/email-code/send` · `auth/email-code/login` · `auth/phone-code/send` · `auth/phone-code/login` · `auth/refresh` · `auth/logout` · `auth/me` · `auth/oauth/providers` · `auth/oauth/:provider/start|callback` · `auth/oauth/exchange` · `auth/desktop-flow/start|complete` · `auth/oauth/desktop-start|desktop-poll|desktop-cancel`（桌面端浏览器授权）

历史客户端兼容（Web / 桌面端已不再调用）：`auth/register` · `auth/verify-email` · `auth/resend-code` · `auth/login` · `auth/forgot-password` · `auth/reset-password`

错误码统一沉淀在 `protocol-sdk` 的 `CLOUD_ERRORS`（-33001 ~ -33009）。

## 三、三端链路

```
Web 浏览器 ──HTTPS Bearer accessToken──▶ ┌───────────────────┐
手机 App   ──HTTPS Bearer accessToken──▶ │  cloud-relay      │──▶ 平台厂商模型（Key 只存服务端）
                                         │  /v1/ai/* 云网关   │
桌面端 ──ws://127.0.0.1:9527──▶ 本机引擎 ─┘                   │
                              （cloud.session 注入云账号会话）  └──────────────────
```

1. **Web / 手机**：登录拿到 accessToken（+refreshToken）后，直接 `GET /v1/ai/models` 取模型目录、`POST /v1/ai/chat/completions` 流式对话；用量按账号计费。
2. **桌面端**：
   - Tauri 外壳启动时探测 `127.0.0.1:9527`，未运行则拉起 Sidecar `agent-daemon`（单实例，端口占用即复用）。
   - 前端经本机 WebSocket JSON-RPC 与引擎通信（对话、文件、任务、审批全部在本机闭环）。
   - 登录云账号后，桌面端通过 `cloud.session { cloudUrl, session }` 把会话推给引擎；引擎落盘 `~/.myagent/cloud-session.json`（0600）并在 accessToken 临期时自动 `/v1/auth/refresh` 续期。
   - 引擎用该会话调用云网关官方模型；BYOK 通道仍走本机直连厂商，不经云网关、永远免费。
3. **安全边界**：平台厂商 Key 只存服务端（`official-models.json`），绝不下发；客户端只持有平台签发的 accessToken；refreshToken 服务端只存摘要。

### 桌面 Bot 备份与换机

自托管时先升级 cloud-relay，启动时会应用 `014_account_bots.sql`。两台电脑都要使用包含新引擎的桌面版。旧网关不提供备份接口时，桌面端仍能使用本机 Bot。旧电脑至少要成功备份一次，才能在新电脑恢复。

- **归属。** 登录后创建和导入的 Bot 绑定到当前网关和用户。升级时，引擎依据已保存的会话和本机账号历史判断归属。曾使用多个账号、无法确认归属或未登录时创建的 Bot 先留在本机，可在「Bots」中选中并点「添加到账号」。
- **备份内容。** 保留 ID、名称、头像、角色简介、模板、主题色、专家 ID、逻辑模型 ID、推理强度、启用状态、SOUL.md 与专属技能。单个 Markdown 文件最多 64 KiB，最多 32 项技能。网关以可读文本存储配置。检测到疑似凭证等问题会跳过该 Bot，检测无法识别所有敏感文本。
- **本机内容。** 重新生成独立目录和空白记忆。不会复制项目路径、模型密钥、本机 CLI 配置、MCP、连接器、审批授权、自动化、群组或运行环境。对话历史有单独的同步机制，恢复 Bot 不会导入旧机的本地会话。
- **更新与删除。** 引擎在启动、登录、编辑后及每分钟检查一次，点击「Bots」右上角刷新可立即重试。按 ID 补齐缺失的 Bot，同名可共存。已有本机版本与云端版本不一致时，不自动覆盖其他电脑的改动。删除会清除本机 Bot 及其对话，并在联网后清除账号备份。网关保留删除标记，防止旧副本重新上传。其他电脑的本地副本及自动化仍需在各自电脑上管理。

接口使用 Bearer 会话。列表 `GET /v1/bots` 只返回账号 ID、Bot ID 和内容版本。按 ID 使用 `GET`、`PUT`、`DELETE /v1/bots/:id`。写入用 `baseVersion` 检查并发冲突。桌面端通过 `bot.syncStatus`、`bot.syncNow` 查看或触发备份，`bot.bindAccount` 仅在本机桌面端开放。

构建 protocol-sdk 后，运行 `pnpm --filter @myagent/cloud-relay test:bots` 可用临时 PGlite 和独立桌面引擎验证迁移。设置 `BOT_TEST_SIDECAR` 为已编译引擎的绝对路径可复验发行构建。

## 四、本地跑通（5 分钟）

```bash
pnpm install
pnpm relay:dev          # 启动 cloud-relay（PGlite + 控制台验证码，端口 9600）
pnpm daemon:dev         # 启动本机 Agent 引擎（端口 9527）
pnpm --filter @myagent/web dev   # Web（端口 3000）
```

1. 打开 Web → `/login` 注册（验证码看 cloud-relay 控制台）→ 自动进入 `/app` 纯对话工作台
2. 手机端：App 内服务器地址填 `http://127.0.0.1:9600`（模拟器与 Mac 共享回环），同一账号登录即可对话
3. 桌面端：登录云账号 → 本机引擎收到会话 → 可用官方模型 + 本机文件读写

端到端验证：`pnpm relay:smoke`（注册/登录/会话安全，全绿）。

## 五、生产部署清单

部署资产已备齐：`apps/cloud-relay/Dockerfile`（多阶段构建 + `pnpm deploy` 自包含产物，产物已本机验证可运行）、`apps/cloud-relay/deploy/Caddyfile.example`（自动 HTTPS）、`scripts/preflight.mjs` 上线预检。

**第一步：需要你账号操作的部分（约 20 分钟）**
1. **Supabase**：supabase.com 建项目 → SQL Editor 执行 `migrations/*.sql`（或留空由服务启动自动迁移）→ Connect 复制连接串（Transaction Pooler 6543 已兼容）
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

- 云网关当前单实例（用量账本靠 Postgres 行级原子性）；横向扩展无需额外改造
- 桌面端本机引擎只在开机/启动桌面端时可用；本机文件读写能力不跨端
- 微信扫码登录未实现（需服务商资质，契约层预留扩展位）；手机号短信登录已内置阿里云短信、通用 HTTP Webhook 与开发模式控制台通道
