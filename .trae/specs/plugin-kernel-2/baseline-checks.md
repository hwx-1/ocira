# Task 1 初始检查记录（2026-12-10）

## 协议与数据库基线

- 命令：`node scripts/plugin-kernel-baseline.mjs`
- 结果：写入 `protocol-baseline.json`。
- 数量：159 RPC 方法、55 DaemonEvent 类型、17 个 EngineSettings 分区、30 张 SQLite 表、184 个 protocol-sdk 导出。
- 命令：`node scripts/plugin-kernel-baseline.mjs --check`
- 结果：`removed: {}`、`added` 全为空；基线可重复生成和校验。
- 说明：最初人工估计 153 是只读取了 RPC 枚举的前一段；以 TypeScript AST 提取的 159 为准。

## 隔离测试环境

- 新增 `packages/agent-daemon/src/testing/isolated-daemon.ts` 与 `isolated-daemon.test.ts`。
- 每个实例使用临时 `MYAGENT_HOME`、独立 DB/experts、`127.0.0.1` 随机端口、独立子进程和最小环境；不读取真实 `~/.myagent` 云会话。
- 命令：`pnpm --filter @myagent/daemon exec vitest run src/testing/isolated-daemon.test.ts`
- 结果：1 个测试通过，包含 `/health`、`settings.get` 路径隔离和 `auth.status`。
- 测试结束后子进程及临时目录由 `stop()` 清理。

## 现有检查

- `pnpm test`：通过。protocol-sdk 18、desktop 23、daemon 28（含新增隔离测试），共 69 个测试；Turbo 报告 4 个 test 任务成功。
- `pnpm --filter @myagent/desktop build`：通过，Vite 成功构建；仅有既有 chunk size 警告。
- `pnpm --filter @myagent/daemon typecheck`：通过。
- `pnpm typecheck`：首次运行时 daemon `dag-engine.ts:196` 出现 Zod optional/default 类型错误；单独复跑 daemon typecheck 通过，未修改该文件，视为一次性/缓存相关现象，Task 17 继续全量验证。
- `pnpm typecheck` 后续运行：desktop 出现 `Workspace.tsx:778` 向 `RightRail` 传递 `filesActive` 等不存在 props 的错误。检查期间 `RightRail.tsx`、`Workspace.tsx` 的修改时间发生变化，且二者在任务开始前均已有未提交修改，判断为另一进行中的工作树变更，不由本任务回滚或修复。该错误与插件内核改动无关，后续桌面验证需区分此既有/外部活跃变更。

## 注意

- 任务开始时 `git status --short` 已显示大量云网关、桌面、移动端、协议和 Daemon 未提交修改。
- 本任务只新增/修改：基线提取脚本、spec 目录内计划与证据、Daemon 测试夹具；没有回滚或格式化无关文件。
