# 跨编辑器 Git 协同管理 · 验收记录与人工放行清单

- 依据：`docs/git-collaboration-prd.md`（AC-01～AC-31）、`docs/git-collaboration-rfc.md`、`design/git-collaboration-ux.md`
- 证据来源：上游公开回执（独立审查 `task_96be5a01`、真实 daemon 联调 `task_51991539`、构建回归与交付核验 `task_de229541`）及本工作树源码核对（仅读取，未运行终端）
- 结论：**`DELIVERY_GATE: BLOCKED` —— 当前禁止放行。** 详见第 7 节。

---

## 1. 验收范围与判定口径

- 状态仅用三种：**通过**（有自动化测试或真实联调证据）、**失败**（有反证或阻断性缺陷）、**未验证**（缺少真实运行/界面证据，不以单测替代）。
- 「通过（自动化）」表示服务端/组件自动化测试或代码核对通过，但对应真实 daemon + 浏览器整链未实测；整链项另列第 5 节，不计为通过。
- 验收环境：含主工作树 + 至少一个 Orica 任务工作树 + 一个外部工具工作树（独立 `git worktree add`）的测试仓库；远端使用本地 bare 仓库或不可达地址模拟。

---

## 2. 验收总表（AC-01～AC-31）

### A. 发现与状态

| 编号 | 结论 | 证据与说明 |
| --- | --- | --- |
| AC-01 | 通过（自动化） | `collab.status/branches` 扫描工作树与分支、路径、来源、可访问性；桌面组件测试覆盖列表渲染。真实浏览器整链见第 5 节 U-1 |
| AC-02 | 通过（自动化） | 未跟踪不计入未提交；`collab-service` 与组件测试覆盖 |
| AC-03 | 通过（自动化） | 无上游返回 `ahead: null`，前端显示「未设上游」 |
| AC-04 | 通过（自动化） | `alreadyMerged` / 「无新改动」，合并入口禁用 |
| AC-05 | 通过（自动化） | `access=missing/permission/not_a_worktree` 时写入口禁用，其他工作树不受影响 |
| AC-06 | 通过（自动化） | 隔离仓库 `isolated=true`，`registry.test.ts` 覆盖 `collab.plan` 返回 `ISOLATED_REPO` |
| AC-07 | 通过（自动化） | 未跟踪由 `git status --porcelain` 判定，忽略文件不计入，系统不改 `.gitignore` |

### B. 自然语言与确认

| 编号 | 结论 | 证据与说明 |
| --- | --- | --- |
| AC-08 | 通过（自动化，限固定句式） | 宽泛句返回澄清指引 + 状态摘要，说明不自动推送、仅提交不合并；**不生成带逐项勾选的完整确认卡**，自由表述能力有限。真实对话界面确认卡见 U-1 |
| AC-09 | 通过（自动化） | `collab.plan` 缺 `cwd/projectPath` 返回 `INVALID_PARAMS`，不默认选项目；多项目选择器 UI 未实测 |
| AC-10 | 通过（自动化） | 推送计划含远端名、远端分支、提交列表，不含合并动作 |
| AC-11 | 通过（自动化） | 合并计划含源→目标、提交列表、冲突预检；执行只做合并，不推送、不建 PR。实际成功执行受门禁阻断，见 AC-21 |
| AC-12 | 通过（自动化） | 确认后对象变化返回 `PLAN_STALE`，旧审批失效 |
| AC-13 | 通过（自动化） | 取消（`git.approvalCancel` / 不执行）后 HEAD、分支、暂存区、远端无变化 |

### C. 统一提交

| 编号 | 结论 | 证据与说明 |
| --- | --- | --- |
| AC-14 | 通过（自动化） | 跨工作树逐项按选中字面路径提交，未勾选未跟踪不纳入；`collab-service.test.ts` 覆盖保留无关暂存 `.env` |
| AC-15 | 未验证 | 提交钩子失败路径代码为逐目标 `try/catch` 并保留暂存区，但无专项自动化用例，也无真实联调记录 |
| AC-16 | 通过（自动化） | 冲突路径存在时 `CONFLICT_PRESENT` 阻断提交 |
| AC-17 | 通过（自动化） | 提交不触发推送，远端不变 |
| AC-18 | 通过（自动化 + 真实联调） | 缺 `user.name/user.email` 返回 `IDENTITY_MISSING`；真实 daemon 联调确认仅设 `GIT_AUTHOR_NAME` 不放行 |

### D. 合并

| 编号 | 结论 | 证据与说明 |
| --- | --- | --- |
| AC-19 | 通过（自动化） | 目标工作树脏时 `BLOCKED_DIRTY`，HEAD 与文件不变 |
| AC-20 | 通过（自动化） | 预检冲突列文件；执行返回 `MERGE_CONFLICT_ABORTED`，目标 HEAD 不变，门禁未被调用 |
| AC-21 | **失败（默认运行时）** | 真实 daemon 未配置 `OCIRA_GIT_BUILD_GATE` / `OCIRA_GIT_TEST_GATE` 时，`configuredGate` 对 build 门禁直接返回 `UNSUPPORTED_BY_SOURCE: 未配置 build 门禁`，所有 `git.mergeExecute` 必败；单元测试通过注入 mock gate 掩盖了默认行为。配置门禁后的真实合并仍未验证 |
| AC-22 | 通过（自动化） | 不同克隆 `repoId` 不同，不列为可合并对象，给出跨克隆提示 |

### E. 推送与审批

| 编号 | 结论 | 证据与说明 |
| --- | --- | --- |
| AC-23 | 通过（自动化） | 本地 bare 远端测试：仅推送目标分支与所列提交，其他分支未推送 |
| AC-24 | 通过（自动化） | 执行层硬拒绝 `--force/-f/+/--all/--mirror/--delete` 等；远端拒绝不转强推，保留本地提交。真实远端服务拒绝场景未验证 |
| AC-25 | 通过（自动化） | 受保护目标 `requiresSecondConfirm`，缺令牌 `SECOND_CONFIRM_REQUIRED`，取消无变化 |
| AC-26 | 通过（自动化） | `allowGitWrite=false` 时远端写返回 `REMOTE_WRITE_DISABLED`，`git.discardExecute` 远端永拒；Web 组件测试覆盖只读态。真实 `/remote` 手机视口验收见 U-2 |
| AC-27 | 通过（自动化） | Bot 发起必须生成人工审批记录，审批前无分支/远端变化 |
| AC-28 | 通过（自动化） | 审批过期/篡改绑定返回 `APPROVAL_EXPIRED`/`APPROVAL_SCOPE_MISMATCH`；重启后 `resolved_by=daemon-restart` 视为过期，不重放 |
| AC-29 | 通过（自动化，含限制） | 推送超时/中断进入 `uncertain`，`collab.reconcile` 仅对 push 核对 `ls-remote` 后补记，不重推。已知限制：远端为第三方 SHA 时只返回未决回执、无差异摘要；真实断网未验证 |

### F. 权限与隔离

| 编号 | 结论 | 证据与说明 |
| --- | --- | --- |
| AC-30 | 通过（自动化） | 非白名单项目/未授权目录返回 `PROJECT_OUT_OF_SCOPE`，路径守卫拒绝绝对路径、`..`、NUL 与符号链接逃逸 |
| AC-31 | 通过（自动化） | 隔离仓库、不可访问工作树写操作返回 `ISOLATED_REPO` / 明确拒绝原因，不修改文件；敏感文件（`.env`、凭据、私钥）在快照、历史范围与 NLQ 输出三处过滤 |

**小计**：通过（自动化）28 项；失败 1 项（AC-21）；未验证 1 项（AC-15）；另有第 5 节 4 组整链/实机项未验证。

---

## 3. 任务交付恢复验收项（补充）

| 编号 | 验收项 | 结论 | 证据 |
| --- | --- | --- | --- |
| DR-01 | 单任务仅允许一次应用记录（`worktree_applications` 一任务一行 + `operation_id` 幂等） | 通过（自动化） | `worktree-delivery.ts` 与回归测试（1,374/1,374 通过） |
| DR-02 | 失败仅在目标指纹（branch/HEAD/index/mergeHead/dirty）未变时允许清理重试 | 通过（自动化） | 同上 |
| DR-03 | 重启恢复仅对 `round` 一致且目标指纹一致的记录补记回执，不重新应用、不改写暂存区 | 通过（自动化） | `prepareApplicationRecovery` 及相关测试 |
| DR-04 | 历史失败任务 `task_6ca6ec83`、`task_c9641401` 未取得相对基线的新提交，不补造交付凭据 | 记录（不适用通过判定） | 交付核验回执 |
| DR-05 | 自然语言与人工审批成果已进入候选历史（`d5b6ac0`） | 通过 | 提交可达性核验回执 |

---

## 4. 候选提交

以下提交经上游核验在当前候选历史中可达（非本轮新建）：

| 内容 | 提交 SHA |
| --- | --- |
| 产品需求 | `a727147` |
| 架构设计 | `737af3e` |
| 前端 UX 设计 | `1e92da9` |
| RFC 技术契约 | `c4af20f` |
| 初版协议与 Git 地基 | `c0dc60e` |
| 初版后端协同服务 | `02d3cc5` |
| 初版桌面与 Web 前端 | `119dc33` |
| 初始 UX 提案 | `15aef6e` |
| Git 协同历史集成 | `91e77dd` |
| 设计资料集成 | `21d9bb4` |
| Desktop 协同 UX 调整 | `9aa123c` |
| 上游原始基线 | `1c4c8a7` |
| 任务交付诊断与恢复修复 | `a61f758` |
| 地基工程成果 | `2dfcd88` |
| 自然语言与人工审批 | `d5b6ac0` |
| 前端真实契约对齐 | `7ac66f4` |
| 跨编辑器集成测试 | `3d3eb42` |

中间集成提交 `6f4dcb2`、`74d717f`、`5c92796` 亦可达。

构建与回归结果（上游回执）：SDK 构建与声明生成 PASS；daemon 类型检查 PASS；全仓 typecheck / build PASS；指定回归测试 PASS（1,374/1,374）。

---

## 5. 未验证的整链与实机项

| 编号 | 项目 | 状态 | 说明 |
| --- | --- | --- | --- |
| U-1 | Desktop 浏览器完整交互与布局 | 未验证 | 项目对话中发送自然语言并操作 `DecisionCard` 拒绝/批准/发送执行命令；`GitCollabWorkspace` 宽栏（≥840px）/窄栏（<560px）/窄窗（820×720）无溢出、Diff 预览、`GitSecondaryConfirmModal` 默认聚焦「取消」、`GitPlanOverlay`、`GitResultReport`、`PLAN_STALE` 重规划，以及控制台/网络异常清零 |
| U-2 | Web `/remote` 手机远控 | 未验证 | 真实 E2EE v2 配对后默认只读态、轻量 Diff 抽屉、`git_` 审批卡 `gitDesktopOnly` 禁用、远程直调写 RPC 拒绝、主机离线降级 |
| U-3 | 原生桌面壳与物理真机 | 未验证 | Tauri 原生 WKWebView 桌面壳、物理手机端浏览器未运行 |
| U-4 | 配置门禁后的真实合并与真实远端推送 | 未验证 | 仅验证了未配置门禁时的拒绝行为；真实主分支合并、真实远端推送与发布均未执行 |
| U-5 | 真实断网/重启后的推送待核实恢复 | 未验证 | 仅有单元/集成级模拟 |

环境限制备注（上游联调记录）：默认 PATH 的 Node 24 与 `better-sqlite3` ABI 不匹配，需 Node 22；沙箱工作树路径含 `.git/myagent-worktrees/...` 命中 Vite `server.fs.deny` 返回 403，需改用构建产物托管验证；Desktop 首次进入默认停在「新建任务」页，验证自然语言需先进入项目对话线程。

---

## 6. 遗留风险与缺陷

来自独立审查与联调回执（尚未确认全部修复，按现状记录）：

| 编号 | 风险 | 影响 |
| --- | --- | --- |
| R-1 | 默认未配置 build/test 门禁，合并必败（`UNSUPPORTED_BY_SOURCE`） | 阻断合并功能默认可用性（AC-21 失败） |
| R-2 | 桌面端携带 `taskId` 的请求在 `collab-service` 中不发审批票据，返回无 `approvalId` 的 `APPROVAL_REQUIRED` | 任务关联场景的审批流可能进入无法继续的死路 |
| R-3 | 桌面客户端模型保留 `executeDiscard` 调用通道（后端默认拒绝、UI 已隐藏） | 冗余入口，存在误接风险，建议删除 |
| R-4 | NLQ `pending` 仅存内存，daemon 重启后需重新生成计划 | 使用不便，无安全影响 |
| R-5 | `collab.reconcile` 遇第三方 SHA 仅返回未决回执、无差异摘要；push 计划阶段 `ls-remote` 失败直接报错而非降级提示 | 可诊断性不足 |
| R-6 | `truncated` 映射为 `TARGET_BUSY`；`nothing to commit` 归类为 `FAILED` | 文案/错误码语义不精确 |
| R-7 | 自然语言仅支持固定整句句式，宽泛指令只给澄清指引 | 与 PRD「意图确认卡」体验存在差距 |
| R-8 | 提交钩子失败跨工作树隔离（AC-15）缺专项自动化与实测 | 回归风险 |

---

## 7. 阻断问题与放行判定

**当前 `DELIVERY_GATE: BLOCKED`，禁止人工放行。** 阻断项：

1. **可信门禁未配置**：`OCIRA_GIT_BUILD_GATE`、`OCIRA_GIT_TEST_GATE` 均未配置，实测 `configuredGate` 对 build/test 返回 `UNSUPPORTED_BY_SOURCE`，所有真实合并失败（AC-21）。本轮手动运行的构建和测试不能替代正式交付门禁。
2. **真实主分支合并与真实远端推送未执行**：尚未取得真实合并、推送及发布的放行依据。
3. **整链界面验收缺失**：U-1、U-2、U-3 未验证，无法确认桌面端与远控端的实际交互、布局与权限门禁表现。
4. **未验证项不得记为通过**：AC-15、U-1～U-5 保持未验证；AC-21 保持失败。

---

## 8. 人工放行步骤

按顺序执行，任一步未满足即继续禁止放行：

1. **裁决并配置合并门禁**：由管理员/架构师确认生产环境的 build/test 门禁策略，配置 `OCIRA_GIT_BUILD_GATE` 与 `OCIRA_GIT_TEST_GATE` 为绝对路径可执行文件，重启 daemon；核对配置后真实 `git.mergeExecute` 成功且门禁失败时目标分支不变（关闭 AC-21）。
2. **修复或书面接受遗留缺陷**：至少处理 R-2（审批死路）与 R-3（冗余丢弃通道）；R-4～R-8 需形成书面接受记录。
3. **补齐 AC-15**：为提交钩子失败补充自动化用例或在隔离仓库实测，确认失败工作树保留暂存区且不影响其他目标。
4. **完成 U-1、U-2 浏览器实测**：沿用隔离 `cloud-relay` + `stdio` daemon + Chrome CDP 方案，核验桌面端布局/审批/重规划与 Web `/remote` 只读态/远程写门禁/离线降级，控制台与网络异常清零。
5. **完成 U-4 真实合并与推送演练**：在隔离测试仓库配置门禁后，执行一次受保护分支合并与一次真实远端推送（含一次非快进拒绝），核对回执与远端状态。
6. **重跑全量构建与回归**：全仓 typecheck/build、SDK 构建、指定回归测试（不少于 1,374 项）全部通过，并保存日志路径。
7. **确认交付物齐备**：`docs/git-collaboration-guide.md`、`docs/git-collaboration-acceptance.md` 与既有 PRD/RFC/UX 一致，验收表无未解释的失败或未验证项。
8. **人工签核**：由所有者或授权人逐项确认上述 1～7 完成，在验收表中将对应项改为「通过」并注明日期与证据位置，方可解除 `BLOCKED`。

---

## 9. 环境依赖清单

- Node 22（daemon 与 `better-sqlite3` ABI）；pnpm 9.15.0
- Git 身份 `user.name` / `user.email`（仓库或全局）
- `OCIRA_GIT_BUILD_GATE`、`OCIRA_GIT_TEST_GATE`（绝对路径可执行文件，未配置则合并阻断）
- 已登记项目根（`project.add`）；隔离前缀与临时目录默认不可写
- 远端仓库与凭据（推送时）；Web `/remote` 需隔离 `cloud-relay` 与 E2EE v2 配对；浏览器验收需 Chrome CDP
- 临时验证目录 `/var/folders/29/gs47xs5d43b32z_stbtsvvvh0000gn/T/tmp.X57iVX5M6T/`（上游记录，含 `daemon.log`、`typecheck.log`、`build.log`、`sdk.log`、`git.log`、`registry.log`、`recovery.log`、`retry.log`、`cross.log`、`desktop.log`、`web.log`，非交付源码，长期留存不作保证）

---

## 10. 交接

- **@总控**：当前 `DELIVERY_GATE: BLOCKED`，请按第 8 节顺序推进，优先裁决门禁配置（R-1）与审批死路（R-2）。
- **@测试**：按第 5 节 U-1～U-5 与 AC-15 补测，不将未验证项记为通过。
- **@架构/后端**：确认 R-1、R-2、R-3、R-5 的修复归属与验收口径。

ACCEPTANCE_STATUS: BLOCKED
