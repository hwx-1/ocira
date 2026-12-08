# MyAgent Cloud Relay — 生产镜像
# 构建上下文必须是仓库根目录：
#   docker build -f apps/cloud-relay/Dockerfile -t myagent-cloud-relay .
# 运行（环境变量见 .env.example）：
#   docker run -d --name cloud-relay -p 9600:9600 --env-file apps/cloud-relay/.env myagent-cloud-relay

FROM node:22-slim AS build
RUN corepack enable
WORKDIR /repo

# 先拷贝全部 workspace 清单，保证 frozen-lockfile 校验一致
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/protocol-sdk/package.json packages/protocol-sdk/
COPY packages/agent-daemon/package.json packages/agent-daemon/
COPY apps/cloud-relay/package.json apps/cloud-relay/
COPY apps/web/package.json apps/web/
COPY apps/cli/package.json apps/cli/
COPY apps/desktop/package.json apps/desktop/

# 只安装 cloud-relay 及其依赖子树（protocol-sdk）
RUN pnpm install --frozen-lockfile --filter "@myagent/cloud-relay..."

COPY packages/protocol-sdk packages/protocol-sdk
COPY apps/cloud-relay apps/cloud-relay
RUN pnpm --filter @myagent/protocol-sdk build \
  && pnpm --filter @myagent/cloud-relay build

# pnpm deploy：产出自包含目录（含注入的 workspace 依赖与 migrations）
RUN pnpm --filter @myagent/cloud-relay deploy /out

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /out ./
EXPOSE 9600
# 数据目录（开发用 PGlite / 开发 JWT 密钥落盘位；生产配 DATABASE_URL 后不写数据）
VOLUME ["/root/.myagent-cloud-relay"]
CMD ["node", "dist/index.js"]