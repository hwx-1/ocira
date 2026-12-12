# Orca 式 Bots 本地执行闭环 - Independent Review

- [x] CP-R1: Bot 文件、旧数据迁移、自动化 CRUD 与调度幂等
  - **Type**: `rule`
  - **Covers**: AC-1, AC-2, AC-3
  - **Evidence**: PASS。旧 Bot/旧 delivery 表迁移、SOUL/MEMORY、CRUD、调度唯一键、跨日/闰年/DST 回归均有测试；R4 独立验证 Santiago、月度、闰日计算快速返回。

- [x] CP-R2: Webhook 签名、时间窗、过滤、限流、请求体限制、幂等与停用
  - **Type**: `rule`
  - **Covers**: AC-4, AC-7
  - **Evidence**: PASS。真实 HTTP 测试覆盖错误/过期签名、过滤、413、停用、delivery 幂等、换 delivery ID 的 requestHash 重放、无 ID 未签名事件；R2/R3 复审未发现阻断。

- [x] CP-R3: 自动派发、强制审批、运行状态、取消/重试、重启恢复与不可信事件记忆隔离
  - **Type**: `rule`
  - **Covers**: AC-5, AC-7
  - **Evidence**: PASS。真实 spawnSubTask 继承安全字段；manual/policy 审批语义明确；运行终态幂等；重启递归中断关联任务及后代；不可信事件任务禁止自动记忆。真实 Daemon 冒烟验证 Webhook→worker→waiting_approval。

- [x] CP-U1: 桌面 Bot Home 的完整任务闭环与视觉一致性
  - **Type**: `rubric`
  - **Covers**: AC-6
  - **Scale**: 1-5
  - **Anchors**: 1 = 静态占位或关键操作不可用；3 = 主要 CRUD 可用但记忆/密钥/历史/任务接管有缺口；5 = 档案、记忆、自动化、密钥、运行和任务接管完整，反馈清晰且中英文可用。
  - **Pass Threshold**: >= 4
  - **Evidence**: PASS，4/5。浏览器实测 Bot Home、创建 Webhook 自动化、密钥、立即运行、状态推进；桌面 typecheck 与生产构建通过；R2/R3 维持 4/5。扣分项：运行中的完整结果依赖事件/重新打开刷新，未做真实桌面外壳与全部深浅色截图。

- [x] CP-R4: 既有群聊、Worker、任务和桌面能力不回归
  - **Type**: `rule`
  - **Covers**: AC-8
  - **Evidence**: PASS（Bots 相关定向范围）。群聊仍走原 Worker 派发并接入 SOUL/MEMORY；task-control、startup-recovery、approval-feedback 定向测试通过；protocol 26 tests、desktop typecheck/build 通过。全量 daemon 测试存在与本次无关的既有 plugin/expert/dist 基线失败，因此不宣称全仓全绿。

## Review History

### Review R1
- **Result**: `fail`
- **Findings**: 子任务安全上下文丢失；重启后 queued Bot 任务恢复；cron 跨日漏跑；无 ID 误去重与换 delivery ID 重放；policy 审批无效。
- **Resolution**: 安全继承、递归中断前身、cron 跳日、requestHash 独立指纹、policy 语义均修复并加回归。

### Review R2
- **Result**: `fail`
- **Findings**: 旧 delivery 表缺 request_hash 迁移；派生 queued 子任务重启后可恢复；闰年搜索窗口过短；缺 missed skipped 与临时指令入口。
- **Resolution**: ALTER 迁移、递归 CTE 后代中断、8 年搜索、skipped 审计和 Bot Home 临时指令均补齐。

### Review R3
- **Result**: `fail`
- **Findings**: America/Santiago 缺失零点时跳日不前进，可能导致 cron 同步计算死循环。
- **Resolution**: 跳日严格递增 + 200,000 次防御上限；新增 DST 回归，Bots 27 tests passed。

### Review R4
- **Result**: `pass`
- **Evidence**: 新审查者只读复核确认两个分支均严格增大 t，内层换算最多 3 次；Vitest 6/6 通过；10 秒保护下 Santiago 8.2ms、月度 1.1ms、闰日 20.5ms 返回，未发现其他不前进/死循环路径。

## Final Verification Notes
- Bots 源码测试：5 files / 27 tests passed。
- protocol-sdk：26 tests passed，typecheck/build 通过。
- desktop：typecheck、`vite build` 通过。
- 真实隔离 Daemon RPC + Webhook 冒烟通过，临时 HOME/端口/脚本已清理；9557、9538、1421 均已释放。
- 全仓 `pnpm typecheck` 剩余 `plugin-panels/load.test.ts` 等并行插件改动错误；`pnpm test` 的 dist 旧产物 fixture 缺失与 expert-rpc 删除顺序失败不属于 Bots 改动。未修改这些无关模块。
