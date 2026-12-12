# 移动端完整 Agent 远程操控 - Independent Review

- [ ] CP-R1: 旧客户端与能力协商不回归，远程写接口不能绕过 dispatch/approval/project 范围
  - **Type**: `rule`
  - **Covers**: AC-1, AC-10
  - **Evidence**: Pending

- [ ] CP-R2: 任务事件分页、去重、实时输出与审批状态在长任务/重连下正确
  - **Type**: `rule`
  - **Covers**: AC-2, AC-3, AC-12
  - **Evidence**: Pending

- [ ] CP-R3: 计划批准前无专家执行、无工作树/环境准备副作用；取消、驳回、重启语义正确
  - **Type**: `rule`
  - **Covers**: AC-4, AC-5
  - **Evidence**: Pending

- [ ] CP-R4: 队列顺序、任务/工作树状态迁移、附件上传与图片限制可靠
  - **Type**: `rule`
  - **Covers**: AC-6, AC-7, AC-8
  - **Evidence**: Pending

- [ ] CP-R5: 电脑操控复用桌面开关/白名单，逐次强制人工审批，坐标映射与响应大小安全
  - **Type**: `rule`
  - **Covers**: AC-9, AC-10
  - **Evidence**: Pending

- [ ] CP-U1: 移动端会话与计划/审批信息层级清晰，核心操作可达，错误与离线状态明确
  - **Type**: `rubric`
  - **Covers**: AC-11, AC-12
  - **Scale**: 1-5
  - **Anchors**: 1 = 原始事件堆砌且核心操作难找；3 = 能完成主流程但状态/排版有明显缺陷；5 = 会话清晰、计划与审批突出、长输出受控、键盘/离线/错误状态完整
  - **Pass Threshold**: >= 4
  - **Evidence**: Pending

## Review History

### Review R2
- **Result**: `fail`（R1 九项中六项确认闭环；新增 2 项 P1、1 项 P2，无 P0）
- **Findings**:
  1. P1: `task.enqueue` 缺省目录在范围检查中误用 homedir，而 RPC 实际使用 `process.cwd()`；词法路径校验也未解析 symlink。
  2. P1: 补拉在最初 `gapTo` 停止；暂停期间更高 seq 已被宿主丢弃，可能形成永久实时缺口。
  3. P2: 任务详情 queue/jobs 请求缺少任务代次 guard，旧响应可覆盖新任务。

### Review R3
- **Result**: `pass`（定向复核 R2 三项，未见本次新增 P1/P2）
- **Evidence**:
  - 项目范围：`task.enqueue` 缺省值与 RPC 统一为 `process.cwd()`；workspace、extraRoots、任务归属与审批路径均通过 `fs.realpathSync.native` 校验。`remote-scope.test.ts` 覆盖 cwd 差异、白名单内 symlink 指向外部和不存在目录。
  - 事件缺口：`drainEventGap` 不再以初始 `gapTo` 为完成条件，只有短页/空页才结束，整页后继续读取并逐页 ack；新增 600 条（初始 gapTo=500）及整页后空页确认测试。
  - 竞态：queue、jobs、job output 均使用 viewingTaskId + historyGeneration guard；R3 指出的同类 changes/diff 请求也已补 guard，并在切换时清空旧数据。
  - 最终验证：移动端 typecheck 通过、25/25 lib 测试通过；daemon typecheck 通过、8 个专项文件 13/13 测试通过；`git diff --check` 通过。
- **Remaining Limits**: 真实手机、macOS 屏幕录制/辅助功能下的看屏触控、真实网络断开/宿主重启和完整 E2EE 回环未执行；APNs 真机推送未验证。因此 R3 的 pass 仅表示代码审查发现闭环，不代替现场 AC 验收。

### Review R1
- **Result**: `fail`
- **Evidence**: 独立只读审查发现 6 项 P1、3 项 P2；无 P0。移动端 typecheck 与 19 项 lib 测试通过，daemon 4 个专项文件 6 项测试通过。CP-R5 pass；CP-R1~R4 fail；CP-U1 3/5。真实手机、macOS 看屏触控与断网/重启 E2E 未执行。
- **Findings**:
  1. P1: `approval.resolve`、`task.enqueue`、`extraRoots` 未完整执行 allowedProjects 校验。
  2. P1: 视觉分析与 MCP sync 仍发生在计划批准前。
  3. P1: Bot/worker 路径在计划批准前创建 worktree。
  4. P1: `remote.stream_gap` 只补拉一页，大缺口可能永久 paused。
  5. P1: 任务列表计划拒绝传空 feedback，必填理由弹窗不可达。
  6. P2: 重启后历史计划仍显示待批准，缺少 expired/interrupted 事件与降级。
  7. P2: 快速切换任务时旧历史响应可写入新任务。
  8. P2: 服务端未强制附件数量、规范 Base64 与 magic bytes。
  9. P2: 节点运行/完成状态变化后不会自动展开或收起。
