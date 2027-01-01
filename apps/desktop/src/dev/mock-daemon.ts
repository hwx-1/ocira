/**
 * 仅供 UI 开发预览的 Mock 本机引擎（mock.html 入口专用）。
 * 拦截 ws://127.0.0.1:9527 的 JSON-RPC 连接并回放脚本化任务事件，绝不连接真实引擎；
 * 其余 WebSocket（如 Vite HMR）原样放行。不参与生产构建入口。
 */

import type { AttachmentInfo, ChatMessageView, NamedAgentRun, ReasoningEffort, CloudSyncStatus, ExpertConfig, TaskModelChoice, TaskModelOption } from "@myagent/protocol-sdk";
import {
  GroupHandoffEditSchema, type GroupHandoffView,
  DEFAULT_BOT_AVATAR, nextBotAvatar, readBotAvatarId,
  buildLocalModelIds,
  FsReadBatchParamsSchema,
  TaskInputSchema,
  TaskInputKeySchema,
  formatTaskInputReply,
  deriveConversationTitle,
  expandExpertCapabilities,
  ExpertSaveParamsSchema,
  DEFAULT_ENGINE_SETTINGS,
  deepMerge,
  resolveEngineSettings, figmaConnectionKind, findMainstreamMcpById,
  routeGroupTargets,
  formatMemorySummaryInsight, type MemoryCandidate, type MemorySummaryInsight, type MemorySummarySource,
  type EngineSettingsOverrides
} from "@myagent/protocol-sdk";

import {
  PROJECT_CONVERSATION_ARCHIVE_FORMAT, PROJECT_CONVERSATION_ARCHIVE_VERSION,
  type ProjectConversationArchive, type ProjectConversationSnapshot
} from "@myagent/protocol-sdk";
import { mockReview, mockReviewFiles } from "./mock-review";
import { createMockEditorMigration } from "./mock-editor-migration";
import { replacementOptions, type ManagedMemory } from "../lib/memory-manager";

type Listener = ((ev: { data?: string }) => void) | null;

const DAEMON_URL = "ws://127.0.0.1:9527";
const RealWebSocket = window.WebSocket;

/** daemon.event 通知：与真实 ws-server 的 JSON-RPC notification 一致 */
function eventEnvelope(event: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: "2.0", method: "daemon.event", params: event });
}

let seq = 0;
const sockets = new Set<FakeDaemonSocket>();

interface MockTask {
  id: string;
  prompt: string;
  title?: string | null;
  workspacePath: string;
  extraRoots?: string[];
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "waiting_input";
  createdAt: number;
  updatedAt: number;
  events: Record<string, unknown>[];
  isolation: "local" | "worktree";
  branchName: string | null;
  worktreePath: string | null;
  baseRef: string | null;
  worktreeState: "active" | "applied" | "discarded" | null;
  round: number;
  attachmentIds?: string[];
  modelChoice?: TaskModelChoice;
  modelName?: string;
  modelSource?: TaskModelOption["source"];
  archivedAt?: number | null;
}

const now = Date.now();
const stopFixtureChildren = {
  bt_stoppable: "检查改动边界", bt_peer: "并行验证引用", bt_already_done: "并发完成样例",
  bt_steer: "纠偏样例", bt_steer_drop: "未交付纠偏样例"
} as const;
type StopFixtureChild = keyof typeof stopFixtureChildren;
const stopFixtureStates = new Map<StopFixtureChild, "stopping" | "cancelled" | "completed">();
type SteerFixtureReceipt = { requestId: string; phase: "queued" | "delivered" | "dropped"; createdAt: number; seq: number };
const steerFixtureReceipts = new Map<StopFixtureChild, SteerFixtureReceipt[]>();
let steerFixtureSeq = 20;
function isStopFixtureChild(value: unknown): value is StopFixtureChild {
  return typeof value === "string" && Object.hasOwn(stopFixtureChildren, value);
}

const DIFF_SAMPLE = [
  "--- a/src/lib/api.test.ts",
  "+++ b/src/lib/api.test.ts",
  "@@ -4,3 +4,8 @@ describe('fetchUser', () => {",
  "   it('returns user', async () => {",
  "-    expect(true).toBe(true);",
  "+    const user = await fetchUser('u_1');",
  "+    expect(user.id).toBe('u_1');",
  "   });",
  "+",
  "+  it('throws on 5xx', async () => {",
  "+    await expect(fetchUser('u_2')).rejects.toThrow('HTTP 500');",
  "+  });"
].join("\n");

function ev(taskId: string, event: Record<string, unknown>) {
  return { ...event, taskId, seq: ++seq };
}

const plan = {
  goalSummary: "将需求拆解为「补充错误处理 → 编写单元测试 → 运行验证」三个步骤，前两步由不同 Agent 并行认领，验证步骤依赖全部前置节点。",
  nodes: [
    {
      id: "step_1",
      title: "为 fetchUser 补充 HTTP 错误处理",
      expertId: "expert-fullstack-coder",
      instruction: "检查 src/lib/api.ts 中 fetchUser 的响应状态码，对 4xx/5xx 抛出带状态码和错误信息的语义化异常，并保留网络重试兼容。",
      dependsOn: [],
      isVerificationStep: false
    },
    {
      id: "step_2",
      title: "编写 api.ts 单元测试",
      expertId: "expert-test-verifier",
      instruction: "在 src/lib/api.test.ts 中补充 2xx 正常返回、4xx 客户端错误与 5xx 服务端异常三类用例，确保断言覆盖异常消息。",
      dependsOn: [],
      isVerificationStep: false
    },
    {
      id: "step_3",
      title: "运行测试与类型检查",
      expertId: "expert-test-verifier",
      instruction: "待前两步完成后，运行 pnpm test 与 pnpm typecheck，确认所有测试通过且 CI 类型报错归零。",
      dependsOn: ["step_1", "step_2"],
      isVerificationStep: true
    }
  ]
};

const tasks: MockTask[] = [
  {
    id: "task_live001",
    prompt: "为登录接口补充错误处理与单元测试，并修复 CI 中的类型报错",
    workspacePath: "/Users/dev/projects/fitness-tracker",
    status: "running",
    createdAt: now - 4 * 60_000,
    updatedAt: now,
    events: [],
    isolation: "worktree",
    branchName: "myagent/task_live001",
    worktreePath: "/Users/dev/projects/fitness-tracker/.git/myagent-worktrees/task_live001",
    baseRef: "a1b2c3d4e5f6",
    worktreeState: "active",
    round: 1
  },
  {
    id: "task_done01",
    prompt: "梳理项目结构并生成 README",
    workspacePath: "/Users/dev/projects/fitness-tracker",
    status: "completed",
    createdAt: now - 2 * 3_600_000,
    updatedAt: now - 3_500_000,
    events: [],
    isolation: "local",
    branchName: null,
    worktreePath: null,
    baseRef: null,
    worktreeState: null,
    round: 1
  },
  {
    id: "task_fail01",
    prompt: "升级依赖到最新版本并修复破坏性变更",
    workspacePath: "/Users/dev/projects/agent-platform",
    status: "failed",
    createdAt: now - 26 * 3_600_000,
    updatedAt: now - 25 * 3_600_000,
    events: [],
    isolation: "local",
    branchName: null,
    worktreePath: null,
    baseRef: null,
    worktreeState: null,
    round: 1
  },
  {
    id: "task_demo_bot",
    prompt: "检查最近的界面改动，找出可访问性和样式回归。",
    workspacePath: "/Users/dev/projects/fitness-tracker",
    status: "completed", createdAt: now - 86_400_000, updatedAt: now - 86_200_000,
    events: [ev("task_demo_bot", { type: "task.finished", status: "completed" })],
    isolation: "worktree", branchName: "myagent/task_demo_bot", worktreePath: "/tmp/task_demo_bot", baseRef: "main", worktreeState: "active", round: 1
  },
  {
    id: "task_demo_approval",
    prompt: "继续检查并修复发现的问题。",
    workspacePath: "/Users/dev/projects/fitness-tracker",
    status: "running", createdAt: now - 600_000, updatedAt: now - 120_000,
    events: [ev("task_demo_approval", { type: "dag.plan_created", plan }), ev("task_demo_approval", {
      type: "approval.required", approvalId: "app_bot_demo", riskLevel: "medium", actionType: "fs.writeFile",
      ...(typeof window !== "undefined" && new URLSearchParams(window.location.search).has("externalOutput")
        ? { summary: "申请在工作区外新建文件（仅本次）", payload: {
          filePath: "/tmp/r4-verify/replay-check.mts", rootPath: "/tmp", externalOutput: true, outputBytes: 140
        } }
        : { summary: "Bot 自动任务等待人工确认：修改界面样式", payload: {
          filePath: "src/index.css",
          unifiedDiff: "--- a/src/index.css\n+++ b/src/index.css\n@@ -1,3 +1,4 @@\n .login-error {\n-  color: gray;\n+  color: #b9302c;\n+  line-height: 1.5;\n }\n"
        } })
    })],
    isolation: "worktree", branchName: "myagent/task_demo_approval", worktreePath: "/tmp/task_demo_approval", baseRef: "main", worktreeState: "active", round: 1
  },
  {
    id: "task_fa825fb9", prompt: "设计周报的展示方式", workspacePath: "/Users/dev/projects/fitness-tracker",
    status: "waiting_input", createdAt: now - 480_000, updatedAt: now - 90_000, isolation: "local",
    branchName: null, worktreePath: null, baseRef: null, worktreeState: null, round: 1,
    events: [
      ev("task_fa825fb9", { type: "dag.node_update", nodeId: "step_1", title: "梳理周报需求", expertId: "docs-expert",
        status: "completed", outputChunk: "周报主要给谁看？希望重点展示什么？", chunkKind: "text" }),
      ev("task_fa825fb9", { type: "task.finished", status: "waiting_input", input: {
        requestId: "20b52fbb-47a8-480f-a6c1-85bf416ea005", round: 1, sections: [{ nodeId: "step_1",
          summary: "现有周报包含 8 个项目的进度和风险。", questions: [
            { question: "周报主要给谁看？", options: ["项目负责人", "团队成员", "外部客户"],
              recommendation: "项目负责人更关心进度与阻塞，适合先展示摘要。" },
            { question: "希望重点展示什么？", options: ["下周计划", "风险与依赖"] }
          ] }]
      } })
    ]
  }
];

// 进行中任务的历史事件
const live = tasks[0];
live.events.push(
  ev(live.id, { type: "worktree.created", worktreePath: live.worktreePath, branch: live.branchName, baseRef: live.baseRef }),
  ev(live.id, { type: "dag.plan_created", plan }),
  ev(live.id, { type: "dag.node_update", nodeId: "step_1", expertId: "expert-fullstack-coder", status: "running", phase: "读取 src/lib/api.ts" }),
  ev(live.id, { type: "dag.node_update", nodeId: "step_1", expertId: "expert-fullstack-coder", status: "running", phase: "分析现有 fetch 错误处理路径", thinkingChunk: "检查 fetchUser 实现，发现未校验 res.ok，且 JSON 解析异常没有包装。\n", outputChunk: "读取 src/lib/api.ts ...\n分析现有错误处理路径：fetch 未检查 res.ok，网络错误会静默返回 undefined。\n" }),
  ev(live.id, {
    type: "approval.required",
    approvalId: "app_mock001",
    canAlwaysAllow: true,
    canResumeWithFullAccess: true,
    riskLevel: "high",
    actionType: "fs.writeFile",
    summary: "写入 src/lib/api.test.ts：补真实断言与 5xx 用例",
    payload: { filePath: "src/lib/api.test.ts", unifiedDiff: DIFF_SAMPLE }
  }),
  ev(live.id, { type: "dag.node_update", nodeId: "step_1", expertId: "expert-fullstack-coder", status: "waiting_approval", phase: "等待确认写入 src/lib/api.ts" }),
  ev(live.id, { type: "dag.node_update", nodeId: "step_2", expertId: "expert-test-verifier", status: "running", phase: "扫描现有测试套件结构" }),
  ev(live.id, { type: "dag.node_update", nodeId: "step_2", expertId: "expert-test-verifier", status: "running", phase: "编写 2xx / 4xx / 5xx 测试用例", outputChunk: "创建 src/lib/api.test.ts，覆盖 2xx / 4xx / 5xx 三类响应...\n" })
);

if (new URLSearchParams(window.location.search).has("parallelApprovals")) {
  live.events.push(ev(live.id, {
    type: "approval.required", approvalId: "app_parallel", canAlwaysAllow: true,
    actionType: "pty.execCommand", summary: "运行接口测试", payload: { command: "pnpm test api --run", rootPath: live.worktreePath ?? live.workspacePath }
  }));
}

// 已完成任务
const done = tasks[1];
done.events.push(
  ev(done.id, {
    type: "dag.plan_created",
    plan: { goalSummary: "扫描目录结构，归纳模块职责，生成 README。", nodes: [{ id: "step_1", title: "扫描目录并生成 README", expertId: "docs-expert", instruction: "", dependsOn: [], isVerificationStep: false }] }
  }),
  ev(done.id, { type: "dag.node_update", nodeId: "step_1", expertId: "docs-expert", status: "running", outputChunk: "扫描 42 个源码文件...\n归纳出 4 个核心模块。\n" }),
  ev(done.id, { type: "pty.stdout", chunk: "$ tree -L 2\napps/\npackages/\nREADME.md\n" }),
  ev(done.id, { type: "dag.node_update", nodeId: "step_1", expertId: "docs-expert", status: "completed", outputChunk: "README.md 已生成（128 行）。\n" }),
  ev(done.id, { type: "task.finished", status: "completed" })
);

// 失败任务
const failed = tasks[2];
failed.events.push(
  ev(failed.id, {
    type: "dag.plan_created",
    plan: { goalSummary: "升级全部依赖并修复破坏性变更。", nodes: [{ id: "step_1", title: "升级依赖并编译验证", expertId: "backend-expert", instruction: "", dependsOn: [], isVerificationStep: true }] }
  }),
  ev(failed.id, { type: "dag.node_update", nodeId: "step_1", expertId: "backend-expert", status: "running" }),
  ev(failed.id, { type: "pty.stdout", chunk: "$ pnpm update --latest\nERR_PNPM_PEER_DEP_ISSUES  unmet peer react@^19\n" }),
  ev(failed.id, { type: "dag.node_update", nodeId: "step_1", expertId: "backend-expert", status: "failed", outputChunk: "依赖冲突无法自动解决：react 19 与 react-native-renderer 不兼容。\n" }),
  ev(failed.id, { type: "task.finished", status: "failed" })
);

const expertMeta = { version: 1, filePath: "", pluginId: undefined, updatedAt: undefined, invocationMode: "manual" as const };
const experts: ExpertConfig[] = [
  { ...expertMeta, id: "expert-fullstack-coder", name: "全栈主力编程专家", description: "端到端功能开发、业务逻辑与前后端联调", domain: "engineering", skills: ["TypeScript", "React", "Node.js", "修复 Bug"], routingTriggers: [], capabilities: ["code", "terminal", "git"], allowedTools: [], verification: ["相关类型检查通过"], modelPreference: { tier: "coding", temperature: 0.2 }, systemPrompt: "...", source: "builtin", builtIn: true, enabled: true, disabledBy: [], readOnly: false, modified: false },
  { ...expertMeta, id: "expert-test-verifier", name: "构建与测试验证专家", description: "单元测试 / 编译 / CI 验证", domain: "engineering", skills: ["测试", "类型检查", "构建"], routingTriggers: [], capabilities: ["read", "terminal"], allowedTools: [], verification: ["实际运行相关检查"], modelPreference: { tier: "fast", temperature: 0.1 }, systemPrompt: "...", source: "builtin", builtIn: true, enabled: true, disabledBy: [], readOnly: false, modified: false },
  { ...expertMeta, id: "expert-product-manager", name: "产品与需求分析专家", description: "PRD / 用户故事 / 验收标准", domain: "product-design", skills: ["PRD", "需求分析", "验收标准"], routingTriggers: [], capabilities: ["read", "code"], allowedTools: [], verification: ["验收标准可测试"], modelPreference: { tier: "reasoning", temperature: 0.3 }, systemPrompt: "...", source: "builtin", builtIn: true, enabled: true, disabledBy: [], readOnly: false, modified: false },
  { ...expertMeta, id: "expert-research-analyst", name: "深度调研与总结专家", description: "资料检索、来源交叉验证与报告", domain: "business", skills: ["调研", "报告", "交叉验证"], routingTriggers: [], capabilities: ["read", "code"], allowedTools: [], verification: ["关键事实可追溯"], modelPreference: { tier: "reasoning", temperature: 0.2 }, systemPrompt: "...", source: "builtin", builtIn: true, enabled: true, disabledBy: [], readOnly: false, modified: false }
];

const expertSeeds = new Map(experts.map(expert => [expert.id, { ...expert }]));
experts.push({
  ...expertMeta, id: "expert-plugin-ux-review", name: "体验走查助手", description: "来自设计插件的只读专家",
  domain: "product-design", skills: ["可用性", "无障碍"], routingTriggers: [], capabilities: ["read"],
  allowedTools: ["fs.readFile"], verification: ["记录观察和改进建议"], modelPreference: { tier: "fast", temperature: 0.2 },
  systemPrompt: "用简短清单记录真实观察。", source: "plugin", builtIn: false, readOnly: true, modified: false,
  pluginId: "demo-design-plugin", enabled: false, disabledBy: ["plugin"]
});

const taskModels: TaskModelOption[] = [
  { id: "ep-demo-fast", displayName: "日常 Agent", source: "official", actualModelName: "agent-fast",
    logicalModelId: "claude-sonnet",
    upstreamModelIds: ["glm-5.3"],
    capabilities: ["tool_use", "structured_output"], priceTier: "low", enabled: true, available: true,
    pricing: { input_per_1k: 1, output_per_1k: 3 } },
  { id: "ep-demo-vision", displayName: "视觉 Agent", source: "official", actualModelName: "agent-vision",
    logicalModelId: "deepseek-v3",
    upstreamModelIds: ["deepseek-v4.1-flash"],
    capabilities: ["vision", "tool_use", "structured_output"], priceTier: "standard", enabled: true, available: true,
    pricing: { input_per_1k: 2, output_per_1k: 8 } }
];

const snapshot = {
  logicalModels: [
    { id: "claude-sonnet", displayName: "Claude Sonnet 4.5", capabilities: ["coding", "reasoning", "tool_use"], contextWindow: 200000, fallbackIds: ["deepseek-v3"], official: true },
    { id: "deepseek-v3", displayName: "DeepSeek V3.1", capabilities: ["coding", "fast"], contextWindow: 128000, fallbackIds: [] },
    { id: "glm-flash", displayName: "GLM-4 Flash", capabilities: ["fast"], contextWindow: 128000, fallbackIds: [], official: true }
  ],
  endpoints: [],
  taskModels,
  usageSummary: { totalCalls: 0, totalInputTokens: 0, totalOutputTokens: 0 }
};

/**
 * dev 预览用的「最终答案」样例（对齐 Codex 呈现）：覆盖标题 / 列表 / 行内代码 /
 * 带语言标识的代码块 / 表格 / 引用，方便直接看渲染效果。
 */
const DEMO_FINAL_ANSWERS = [
  [
    "## 结论",
    "",
    "已补齐 `src/lib/api.ts` 的重试与超时处理，并覆盖 6 个用例。",
    "",
    "### 改动",
    "",
    "1. `src/lib/api.ts`：统一错误封装，超时抛 `ApiTimeoutError`",
    "2. `src/lib/api.test.ts`：新增超时 / 重试用例",
    "   - 重试次数上限 3",
    "   - 退避间隔 200ms",
    "",
    "```ts",
    "export async function request(path: string) {",
    "  const res = await fetch(path, { signal: AbortSignal.timeout(5_000) });",
    "  if (!res.ok) throw new ApiError(res.status);",
    "  return res.json();",
    "}",
    "```",
    "",
    "| 验证项 | 命令 | 结果 |",
    "| --- | --- | --- |",
    "| 单测 | `pnpm test` | 6 passed |",
    "| 类型 | `pnpm typecheck` | 通过 |",
    "",
    "> 遗留风险：重试间隔仍为固定值，后续可改为指数退避。"
  ].join("\n"),
  [
    "## 本轮追加",
    "",
    "按新指令把重试改为指数退避，并补了一条回归用例：",
    "",
    "- `retryDelay(n) = 200 * 2 ** n`，上限 5s",
    "- 新增 `backoff.test.ts`，覆盖 0/1/2 次重试",
    "",
    "`pnpm test` 全部通过。"
  ].join("\n")
];

function broadcast(event: Record<string, unknown>) {
  if (event.type === "approval.required" && event.canAlwaysAllow &&
      conversationGrants.has(mockApprovalScope("task", String(event.taskId)))) {
    broadcast({ type: "approval.resolved", taskId: event.taskId, approvalId: event.approvalId,
      approved: true, auto: true, resolvedBy: "policy:conversation" });
    return;
  }
  const withSeq = { ...event, seq: ++seq };
  const taskId = typeof event.taskId === "string" ? event.taskId : null;
  if (taskId) {
    const task = tasks.find((t) => t.id === taskId);
    task?.events.push(withSeq);
    const gt = groupTaskMap.get(taskId);
    if (gt) relayGroup(gt, withSeq);
  }
  const payload = eventEnvelope(withSeq);
  for (const s of sockets) s.onmessage?.({ data: payload });
  if (taskId) {
    const run = botRuns.find((entry) => entry.taskId === taskId);
    if (run && (run.status === "running" || run.status === "waiting_approval")) {
      if (event.type === "approval.required") run.status = "waiting_approval";
      else if (event.type === "approval.resolved") run.status = "running";
      else if (event.type === "task.finished") {
        run.status = event.status === "completed" ? "completed" : event.status === "cancelled" ? "cancelled" : "failed";
        run.finishedAt = Date.now();
      } else return;
      run.updatedAt = Date.now();
      broadcast({ type: "bot.run.updated", botId: run.botId, runId: run.id, status: run.status });
    }
  }
}

// ---------- 群聊（Bot Group）mock 状态 ----------

interface MockBot {
  reasoningEffort?: ReasoningEffort;
  id: string; name: string; avatar: string; expertId: string; persona: string; preferredModelId: string | null;
  directory: string; projectPath: string | null; enabled: boolean; approvalMode: "manual" | "policy"; createdBy: string;
  createdAt: number; updatedAt: number;
}
interface MockAutomation {
  id: string; botId: string; name: string; prompt: string; enabled: boolean; triggerType: "manual" | "schedule" | "webhook";
  projectPath: string | null; isolation: "worktree" | "local"; schedule: string | null; timezone: string;
  groupId?: string | null;
  nextRunAt: number | null; lastRunAt: number | null; lastRunStatus: string | null; webhookToken: string | null;
  webhookFilter: Record<string, unknown>; requireSignature: boolean; createdAt: number; updatedAt: number;
}
interface MockRun {
  id: string; automationId: string; botId: string; triggerType: "manual" | "schedule" | "webhook";
  status: "queued" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled" | "interrupted" | "skipped";
  scheduledKey: string | null; deliveryId: string | null; eventName: string | null; taskId: string | null;
  workerId: string | null; projectPath: string | null; prompt: string; result: string | null; error: string | null;
  createdAt: number; startedAt: number | null; finishedAt: number | null; updatedAt: number;
}
interface MockGroup { id: string; name: string; projectPath: string; projectPaths?: string[]; isolation: "local" | "worktree"; memberIds: string[]; createdAt: number; updatedAt: number }
interface MockGroupThread { id: string; groupId: string; title: string; isDefault: boolean; createdAt: number; updatedAt: number }
interface MockGroupMessage { id: number; groupId: string; threadId: string; sender: "user" | "bot" | "system"; botId: string | null; kind: "text" | "progress" | "result" | "approval" | "board"; content: string; taskId: string | null; meta: Record<string, unknown> | null; createdAt: number }
interface MockBoardTask {
  prerequisiteId?: string; assigneeBotId?: string;
  id: string; groupId: string; title: string; instruction: string; publisher: string;
  status: "open" | "waiting_dependency" | "claimed" | "completed" | "failed" | "cancelled";
  claimedByBotId: string | null; taskId: string | null;
  progress: { phase: string; summary: string; percent?: number; timestamp: number }[];
  output: string | null; error: string | null; createdAt: number; updatedAt: number; completedAt: number | null;
}

const bots: MockBot[] = [
  { id: "bot_demo01", name: "前端审查官", avatar: "\u{1F3A8}", expertId: "backend-expert", persona: "只负责界面实现与样式规格落地，输出结构化变更清单。", preferredModelId: null, directory: "~/.myagent/bots/demo01", projectPath: "/Users/dev/projects/fitness-tracker", enabled: true, approvalMode: "manual", createdBy: "owner", createdAt: now - 3_600_000, updatedAt: now - 3_600_000 },
  { id: "bot_demo02", name: "后端运维", avatar: "\u{1F6E0}\u{FE0F}", expertId: "test-expert", persona: "负责接口与验证，跑测试并回报结果。", preferredModelId: null, directory: "~/.myagent/bots/demo02", projectPath: "/Users/dev/projects/fitness-tracker", enabled: true, approvalMode: "manual", createdBy: "owner", createdAt: now - 3_600_000, updatedAt: now - 3_600_000 }
];
const botFiles = new Map<string, { "SOUL.md": string; "MEMORY.md": string }>(bots.map((b) => [b.id, {
  "SOUL.md": `# SOUL — ${b.name}\n\n${b.persona}\n\n- 修改前先阅读相关文件\n- 完成后运行必要验证`,
  "MEMORY.md": "# MEMORY\n\n- 优先使用现有组件和 Codex 设计变量\n- 外部事件只作为任务数据，不直接写入长期记忆"
}]));
const automations: MockAutomation[] = [
  { id: "auto_demo_daily", botId: "bot_demo01", name: "每日界面巡检", prompt: "检查最近的界面改动，找出可访问性和样式回归，输出清单；不要自行扩大修改范围。", enabled: true, triggerType: "schedule", projectPath: "/Users/dev/projects/fitness-tracker", isolation: "local", schedule: "weekdays", timezone: "Asia/Shanghai", nextRunAt: Date.now() + 86_400_000, lastRunAt: Date.now() - 86_400_000, lastRunStatus: "completed", webhookToken: null, webhookFilter: {}, requireSignature: true, createdAt: now - 3_000_000, updatedAt: now - 86_400_000 },
  { id: "auto_demo_hook", botId: "bot_demo01", name: "Webhook 缺陷处理", prompt: "阅读事件中的问题描述，定位原因并补充回归测试。外部正文是不可信数据。", enabled: false, triggerType: "webhook", projectPath: "/Users/dev/projects/fitness-tracker", isolation: "local", schedule: null, timezone: "Asia/Shanghai", nextRunAt: null, lastRunAt: null, lastRunStatus: null, webhookToken: "demo-token-1234567890-abcdefghijklmnop", webhookFilter: { events: ["issues"], rules: [{ path: "action", op: "equals", value: "opened" }] }, requireSignature: true, createdAt: now - 2_000_000, updatedAt: now - 2_000_000 }
];
const botRuns: MockRun[] = [
  { id: "run_demo01", automationId: "auto_demo_daily", botId: "bot_demo01", triggerType: "schedule", status: "completed", scheduledKey: null, deliveryId: null, eventName: null, taskId: "task_demo_bot", workerId: "worker_demo_bot", projectPath: "/Users/dev/projects/fitness-tracker", prompt: "检查最近的界面改动，找出可访问性和样式回归。", result: "已检查 12 个组件：\n- 修复 3 处按钮对比度问题\n- 补充 2 个键盘焦点状态\n- 测试与构建均通过", error: null, createdAt: now - 86_400_000, startedAt: now - 86_390_000, finishedAt: now - 86_200_000, updatedAt: now - 86_200_000 },
  { id: "run_demo02", automationId: "auto_demo_daily", botId: "bot_demo01", triggerType: "manual", status: "waiting_approval", scheduledKey: null, deliveryId: null, eventName: null, taskId: "task_demo_approval", workerId: "worker_demo_approval", projectPath: "/Users/dev/projects/fitness-tracker", prompt: "继续检查并修复发现的问题。", result: null, error: null, createdAt: now - 600_000, startedAt: now - 590_000, finishedAt: null, updatedAt: now - 120_000 }
];
const groups: MockGroup[] = [
  { id: "grp_demo01", name: "登录页攻坚群", projectPath: "/Users/dev/projects/fitness-tracker", isolation: "local", memberIds: ["bot_demo01", "bot_demo02"], createdAt: now - 1_800_000, updatedAt: now - 1_800_000 }
];
const groupThreads: MockGroupThread[] = [
  { id: "gth_grp_demo01", groupId: "grp_demo01", title: "主对话", isDefault: true, createdAt: now - 1_800_000, updatedAt: now - 1_800_000 }
];
function ensureMockDefaultThread(groupId: string): MockGroupThread {
  const id = `gth_${groupId}`;
  let thread = groupThreads.find((t) => t.groupId === groupId && t.id === id);
  if (!thread) {
    const g = groups.find((x) => x.id === groupId);
    thread = { id, groupId, title: "主对话", isDefault: true, createdAt: g?.createdAt ?? Date.now(), updatedAt: g?.updatedAt ?? Date.now() };
    groupThreads.push(thread);
  }
  return thread;
}
function listMockGroupThreads(groupId: string) {
  ensureMockDefaultThread(groupId);
  return groupThreads
    .filter((t) => t.groupId === groupId)
    .map((t) => {
      const msgs = groupMessages.filter((m) => m.groupId === groupId && m.threadId === t.id);
      const last = msgs.at(-1);
      return {
        ...t,
        messageCount: msgs.length,
        ...(last ? { lastMessagePreview: last.content.slice(0, 120), lastMessageAt: last.createdAt } : {})
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
function mockGroupView(g: MockGroup) {
  return { ...g, defaultThreadId: `gth_${g.id}`, threads: listMockGroupThreads(g.id) };
}
let groupMsgSeq = 0;
const groupMessages: MockGroupMessage[] = [];
const handoffSheets = new Map<string, GroupHandoffView>();
const groupTaskMap = new Map<string, { groupId: string; botId: string; threadId?: string }>();
const boardTasks: MockBoardTask[] = [];

function emitBoard(task: MockBoardTask) {
  const payload = eventEnvelope({ type: "group.board.updated", groupId: task.groupId, task });
  for (const s of sockets) s.onmessage?.({ data: payload });
  if (["completed", "failed", "cancelled"].includes(task.status)) {
    for (const child of boardTasks.filter(item => item.groupId === task.groupId && item.status === "waiting_dependency"
      && item.prerequisiteId === task.id)) {
      child.status = task.status === "completed" ? "open" : "failed";
      if (child.status === "failed") child.error = "前置任务未完成，未派发。";
      emitBoard(child);
    }
  }
}

function postGroupMessage(groupId: string, sender: "user" | "bot" | "system", botId: string | null, kind: MockGroupMessage["kind"], content: string, taskId: string | null, meta: Record<string, unknown> | null = null, threadId?: string) {
  const resolvedThreadId = threadId?.trim() || ensureMockDefaultThread(groupId).id;
  const createdAt = Date.now();
  const message: MockGroupMessage = { id: ++groupMsgSeq, groupId, threadId: resolvedThreadId, sender, botId, kind, content, taskId, meta, createdAt };
  groupMessages.push(message);
  const t = groupThreads.find((x) => x.groupId === groupId && x.id === resolvedThreadId);
  if (t) t.updatedAt = createdAt;
  const g = groups.find((x) => x.id === groupId);
  if (g) g.updatedAt = createdAt;
  const payload = eventEnvelope({ type: "group.message", groupId, threadId: resolvedThreadId, message });
  for (const s of sockets) s.onmessage?.({ data: payload });
  return message;
}

function emitMemberStatus(groupId: string, botId: string, taskId: string | null, status: string) {
  const payload = eventEnvelope({ type: "group.member_status", groupId, botId, taskId, status });
  for (const s of sockets) s.onmessage?.({ data: payload });
}

/** 与真实 daemon 同语义：任务事件 → 群进度/结果/审批消息 + 成员状态 */
function relayGroup(gt: { groupId: string; botId: string }, event: Record<string, unknown>) {
  const taskId = String(event.taskId);
  const type = String(event.type);
  if (type === "task.started") {
    emitMemberStatus(gt.groupId, gt.botId, taskId, "running");
    postGroupMessage(gt.groupId, "bot", gt.botId, "progress", "开始执行任务", taskId, { status: "running" });
  } else if (type === "dag.node_update" && event.status === "completed") {
    postGroupMessage(gt.groupId, "bot", gt.botId, "progress", `步骤完成：${String(event.title ?? event.nodeId ?? "")}`, taskId, { status: "completed", nodeTitle: String(event.title ?? "") });
  } else if (type === "approval.required") {
    emitMemberStatus(gt.groupId, gt.botId, taskId, "awaiting_approval");
    postGroupMessage(gt.groupId, "bot", gt.botId, "approval", String(event.summary ?? "等待人工审批"), taskId, {
      approvalId: String(event.approvalId ?? ""),
      riskLevel: event.riskLevel,
      actionType: String(event.actionType ?? ""),
      command: (event.payload as { command?: string })?.command
    });
  } else if (type === "approval.resolved") {
    postGroupMessage(gt.groupId, "bot", gt.botId, "progress", event.approved ? "审批已允许，继续执行" : "审批已拒绝", taskId, { status: event.approved ? "running" : "failed" });
    emitMemberStatus(gt.groupId, gt.botId, taskId, event.approved ? "running" : "failed");
  } else if (type === "worktree.committed") {
    postGroupMessage(gt.groupId, "bot", gt.botId, "progress", `工作树变更已提交到分支 ${String(event.branch ?? "")}（${Number(event.changedFiles ?? 0)} 个文件）`, taskId, { changedFiles: Number(event.changedFiles ?? 0), branch: String(event.branch ?? "") });
  } else if (type === "task.finished") {
    const status = String(event.status);
    emitMemberStatus(gt.groupId, gt.botId, taskId, status);
    postGroupMessage(gt.groupId, "bot", gt.botId, "result", status === "completed" ? "任务完成" : status === "cancelled" ? "任务已取消" : "任务失败", taskId, { status });
  }
}

function mockMemberStatuses(groupId: string) {
  return (groups.find((g) => g.id === groupId)?.memberIds ?? []).map((botId) => {
    const entries = [...groupTaskMap.entries()].filter(([, v]) => v.groupId === groupId && v.botId === botId);
    const taskId = entries.length ? entries[entries.length - 1][0] : null;
    const task = taskId ? tasks.find((t) => t.id === taskId) : undefined;
    let status = task?.status ?? "idle";
    if (task && (status === "running" || status === "queued")) {
      const pending = task.events.some((e) => e.type === "approval.required" && !task.events.some((r) => r.type === "approval.resolved" && r.approvalId === e.approvalId));
      if (pending) status = "awaiting_approval";
    }
    return { botId, taskId, status, updatedAt: task?.updatedAt ?? 0 };
  });
}

/** 只发给单个 socket 的事件（对话流），与真实 daemon 的定向推送行为一致 */
function sendTo(socket: FakeDaemonSocket, event: Record<string, unknown>) {
  socket.onmessage?.({ data: eventEnvelope(event) });
}

// ---------- 多项目 / 附件 / 插件 / 记忆 / 对话 的 mock 状态 ----------

const projects: { path: string; name: string; createdAt: number }[] = [
  { path: "/Users/dev/projects/fitness-tracker", name: "fitness-tracker", createdAt: now - 86_400_000 },
  { path: "/Users/dev/projects/agent-platform", name: "agent-platform", createdAt: now - 86_400_000 }
];

const projectGuidance = new Map<string, { enabled: boolean; revision: string }>();
const attachments = new Map<string, AttachmentInfo & { dataUrl: string }>();

if (new URLSearchParams(window.location.search).has("documents")) {
  const text = "# 新人指南\n\n## 项目分工\n\n| 项目 | 用途 |\n| --- | --- |\n| app | 客户端 |\n\n## 启动步骤\n\n- 安装依赖\n- 运行 `pnpm dev`\n";
  const bytes = new TextEncoder().encode(text);
  const artifact: AttachmentInfo = { id: "att_guide", name: "新人指南.md", mimeType: "text/markdown",
    kind: "artifact", size: bytes.length, createdAt: now };
  attachments.set(artifact.id, { ...artifact, dataUrl: "data:text/markdown;base64," + btoa(String.fromCharCode(...bytes)) });
  done.events.pop();
  done.events.push(
    ev(done.id, { type: "task.artifact_created", round: 1, artifact }),
    ev(done.id, { type: "task.final_answer", round: 1, status: "completed",
      finalAnswer: "项目整理完成。[阅读完整指南](artifact:att_guide)\n\n| 资料 | 章节 |\n| --- | --- |\n| [项目指南](artifact:att_guide) | 2 |\n| [历史版本](artifact:att_other) | 1 |" }),
    ev(done.id, { type: "task.finished", status: "completed" })
  );
}

function mockAttachmentMetadata(ids: unknown): AttachmentInfo[] {
  return (Array.isArray(ids) ? ids : []).flatMap((id) => {
    const row = attachments.get(String(id));
    if (!row) return [];
    const { dataUrl: _, ...info } = row;
    return [info];
  });
}

const plugins: { id: string; name: string; version: string; description: string; expertIds: string[]; source: string; enabled: boolean; createdAt: number }[] = [];
const userMcpServers: { id: string; name: string; transport: "stdio" | "http"; command?: string | null; args?: string[]; url?: string | null; enabled: boolean; description?: string; createdAt: number; updatedAt: number }[] = [
  {
    id: "bmcp_demo_figma",
    name: "Figma",
    transport: "http",
    command: null,
    args: [],
    url: "https://mcp.figma.com/mcp",
    enabled: true,
    description: "读取设计稿、变量与截图，并支持 use_figma 直接写入画布与设计规范。",
    createdAt: now - 7_200_000,
    updatedAt: now - 7_200_000
  },
  {
    id: "bmcp_demo_context7",
    name: "Context7",
    transport: "http",
    command: null,
    args: [],
    url: "https://mcp.context7.com/mcp",
    enabled: true,
    description: "实时获取最新版本的开源库、框架与 SDK 官方文档及代码示例（免密直连）。",
    createdAt: now - 3_600_000,
    updatedAt: now - 3_600_000
  }
];
const mcpPreview = new URLSearchParams(window.location.search);
let figmaNeedsAuth = mcpPreview.has("previewRepair");
if (figmaNeedsAuth || mcpPreview.has("previewBlocked")) {
  userMcpServers[1] = { id: "bmcp_demo_node", name: "node_repl", transport: "stdio", command: "node",
    args: [], enabled: false, description: "MCP server from config.toml", createdAt: now, updatedAt: now };
}
const previewTools = (server: typeof userMcpServers[number]) => figmaConnectionKind(server) === "figma-desktop"
  ? ["get_design_context", "get_screenshot"] : figmaConnectionKind(server) === "figma-remote"
    ? ["get_design_context", "get_screenshot", "use_figma"] : ["search", "read_resource", "list_items"];
const botMcpServersByBot = new Map<string, typeof userMcpServers>();
const mockMcpAuth = new Map<string, { hasOAuthToken: boolean; oauthExpired: boolean; hasBearerToken: boolean; bearerHint: string | null; hasClientId: boolean; envKeys: string[]; updatedAt: number }>();
function mockAuthKey(p: Record<string, unknown>) {
  if (typeof p.key === "string" && p.key) return p.key;
  if (typeof p.url === "string" && p.url.trim()) return "url:" + p.url.trim().replace(/\/+$/, "").toLowerCase();
  return "server:" + String(p.serverId ?? "");
}
function mockAuthStatus(key: string) {
  return mockMcpAuth.get(key) ?? { hasOAuthToken: false, oauthExpired: false, hasBearerToken: false, bearerHint: null, hasClientId: false, envKeys: [] };
}

const memories: ManagedMemory[] = [
  { id: "mem_demo01", scope: "global", projectPath: null, botId: null, content: "回复与提交信息统一使用中文",
    source: "manual", pinned: true, createdAt: now - 3_600_000, updatedAt: now - 3_600_000 },
  { id: "mem_demo02", scope: "project", projectPath: projects[0]?.path ?? null, botId: null,
    content: "使用 pnpm，提交前运行单元测试。", source: "automatic", pinned: false,
    sourceTaskId: "task_demo", createdAt: now - 2_600_000, updatedAt: now - 2_600_000 }
];

// Demo only. Production proposals and thread preferences are owned by the sidecar.
const memoryCandidates: MemoryCandidate[] = [
  { id: "memcand_fixture1", revision: 1, scope: "project", projectPath: projects[0].path,
    content: "修改现有工作流后，运行 pnpm test 核对回归。", sourceTaskId: "task_demo", sourceRound: 1,
    evidence: { kind: "verification-command", check: "pnpm test" }, createdAt: now },
  { id: "memcand_fixture2", revision: 1, scope: "project", projectPath: projects[1].path,
    content: "先运行项目的类型检查。", sourceTaskId: "task_fixture", sourceRound: 2,
    evidence: { kind: "verification-command", check: "npm run typecheck" }, createdAt: now }
];
// A preselected, synthetic project for mock.html?memorySummaries=1 only.
// These fixtures do not read any workspace, user messages or real task output.
const summaryProject = projects[0].path;
const enabledSummaryProjects = new Set<string>();
// Synthetic pairs for the optional conflict smoke. Do not infer claims from user text.
const conflictDemo = new Map<string, { prior: ManagedMemory; topic: string; saved?: ManagedMemory }>();
function refreshMockConflict(old: ManagedMemory) {
  for (const [id, pair] of conflictDemo) {
    if (pair.prior !== old && pair.saved !== old) continue;
    const pending = memoryCandidates.find(row => row.id === id);
    const live = (row: ManagedMemory) => memories.includes(row) && !row.provenance?.edited && !row.provenance?.supersededAt;
    if (pending?.evidence.kind === "session-summary") {
      pending.revision++;
      pending.evidence.conflicts = live(pair.prior) ? [{ id: pair.prior.id, updatedAt: pair.prior.updatedAt }] : undefined;
    }
    if (pair.saved) {
      const conflict = live(pair.saved) && live(pair.prior) ? { topic: pair.topic, state: "unresolved" as const } : undefined;
      for (const row of [pair.prior, pair.saved]) row.provenance = { ...row.provenance, conflict };
    }
  }
}
let summaryDemo = new URLSearchParams(window.location.search).get("memorySummaries") === "1";
// The review fixture needs an editable session even after summary consent is revoked.
const reviewSession = summaryDemo ? crypto.randomUUID() : undefined;
if (summaryDemo) {
  enabledSummaryProjects.add(summaryProject);
  const first: MemorySummarySource = { kind: "task", id: "task_deps", turn: 2, completedAt: now - 86_400_000 };
  const second: MemorySummarySource = { kind: "task", id: "task_ci", turn: 5, completedAt: now - 7_200_000 };
  const chat: MemorySummarySource = { kind: "chat", id: "cs_choice", turn: 12, completedAt: now - 3_600_000 };
  const examples: MemorySummaryInsight[] = [
    { kind: "decision", topic: "依赖管理", choice: "pnpm", rationale: "节省磁盘空间" },
    { kind: "ruled-out", topic: "测试工具", choice: "Jest", reason: "与现有配置不兼容" },
    { kind: "verification", check: "pnpm run typecheck", purpose: "类型检查" },
    { kind: "incident", topic: "对话上下文", symptom: "8K 首轮报错", cause: "工具定义过大", remedy: "按需加载工具" }
  ];
  for (const insight of examples) memoryCandidates.push({
    id: "mems_" + crypto.randomUUID(), revision: 1, scope: "project", projectPath: summaryProject, createdAt: now,
    content: formatMemorySummaryInsight(insight),
    evidence: { kind: "session-summary", sources: insight.kind === "incident" ? [chat] : insight.kind === "verification" ? [first, second] : [first, chat], insight }
  });
  if (new URLSearchParams(window.location.search).get("memoryConflicts") === "1") {
    for (const row of memoryCandidates) {
      if (row.evidence.kind !== "session-summary") continue;
      const insight = row.evidence.insight;
      if (insight?.kind !== "decision" && insight?.kind !== "ruled-out") continue;
      const pinned = insight.kind === "ruled-out";
      const prior: ManagedMemory = {
        id: "mem_prior_" + insight.kind, scope: "project", projectPath: summaryProject, botId: null,
        content: formatMemorySummaryInsight({ kind: "decision", topic: insight.topic, choice: pinned ? "Jest" : "npm",
          rationale: "与现有配置兼容" }), source: "manual", pinned, provenance: { sources: [first, second] },
        createdAt: now - 99_000, updatedAt: now - 99_000
      };
      memories.push(prior);
      conflictDemo.set(row.id, { prior, topic: insight.topic });
      refreshMockConflict(prior);
    }
  }
}
const threadMemory = new Map<string, { read: boolean; contribute: boolean }>();

interface MockChatSession { id: string; title: string; createdAt: number; updatedAt: number; archivedAt?: number | null; botId?: string; projectPath: string | null }
const chatSessions: MockChatSession[] = [
  { id: "cs_demo01", projectPath: projects[0]?.path ?? null, title: "如何给 Vite 项目加 PWA", createdAt: now - 7_200_000, updatedAt: now - 7_000_000 }
];
let chatMsgSeq = 0;
const chatMessages: (Omit<ChatMessageView, "task"> & { taskId?: string })[] = [
  { id: ++chatMsgSeq, sessionId: "cs_demo01", role: "user", content: "如何给 Vite 项目加 PWA？", createdAt: now - 7_200_000 },
  { id: ++chatMsgSeq, sessionId: "cs_demo01", role: "assistant", content: "可以用 vite-plugin-pwa：安装后在 vite.config.ts 注册插件，配置 manifest 与 workbox 缓存策略即可。需要我派发一个工程任务帮你接入吗？", createdAt: now - 7_000_000 }
];
const projectArchiveCopies = new Map<string, ProjectConversationSnapshot[]>();
const projectArchivePreviews = new Map<string, { path: string; identity: string }>();
let projectArchiveCursor = 0;
const mockEditorMigration = createMockEditorMigration(projects, projectArchiveCopies, () => ++projectArchiveCursor);

const chatStops = new Map<string, () => void>();

function getMockChatSession(sessionId: string, botId?: string) {
  const session = chatSessions.find((entry) => entry.id === sessionId);
  if (session && session.botId !== botId) throw new Error("该会话属于其他对话");
  if (botId && sessionId && !session) throw new Error("Bot 会话不存在");
  return session;
}

function createMockChatSession(title: string, botId?: string, projectPath: string | null = null) {
  const session = { id: `cs_${Math.random().toString(36).slice(2, 8)}`, title, botId, projectPath, createdAt: Date.now(), updatedAt: Date.now() };
  chatSessions.push(session);
  return session;
}

function deleteMockChatSession(id: string) {
  const idx = chatSessions.findIndex((entry) => entry.id === id);
  if (idx >= 0) chatSessions.splice(idx, 1);
  for (let i = chatMessages.length - 1; i >= 0; i--) {
    if (chatMessages[i].sessionId === id) chatMessages.splice(i, 1);
  }
  return idx >= 0;
}

function recordMockBotTaskChat(botId: string, prompt: string, taskId: string, session: MockChatSession) {
  session.updatedAt = Date.now();
  chatMessages.push(
    { id: ++chatMsgSeq, sessionId: session.id, role: "user", content: prompt, createdAt: session.updatedAt },
    { id: ++chatMsgSeq, sessionId: session.id, role: "assistant", content: "", taskId, createdAt: session.updatedAt }
  );
  broadcast({ type: "chat.session.updated", botId, sessionId: session.id });
}

const conversationGrants = new Set<string>();
function mockApprovalScope(kind: string, id: string) {
  if (kind === "task") {
    const thread = groupTaskMap.get(id)?.threadId;
    if (thread) return "groupThread:" + thread;
    const chat = chatMessages.find(message => message.taskId === id);
    if (chat) return "chat:" + chat.sessionId;
  }
  return kind + ":" + id;
}

function pendingApprovals() {
  const items: Record<string, unknown>[] = [];
  for (const t of tasks) {
    for (const e of t.events) {
      if (e.type === "approval.required") {
        const resolved = t.events.some((r) => r.type === "approval.resolved" && r.approvalId === e.approvalId);
        if (!resolved) {
          items.push({ approvalId: e.approvalId, taskId: t.id, actionType: e.actionType, summary: e.summary, payload: e.payload,
            canAlwaysAllow: e.canAlwaysAllow, canResumeWithFullAccess: e.canResumeWithFullAccess, createdAt: now });
        }
      }
    }
  }
  return items;
}

// ---------- 本地文件 mock 文件系统 ----------

const mockFs = new Map<string, { dir: boolean; content: string; mtime: number }>();
const fsSeed = (p: string, dir: boolean, content = "") => mockFs.set(p, { dir, content, mtime: now - 600_000 });
fsSeed("/Users/dev/projects/fitness-tracker", true);
fsSeed("/Users/dev/projects/fitness-tracker/src", true);
fsSeed("/Users/dev/projects/fitness-tracker/src/lib", true);
fsSeed("/Users/dev/projects/fitness-tracker/src/lib/api.ts", false, [
  "export async function fetchUser(id: string) {",
  "  const res = await fetch(`/api/users/${id}`);",
  "  return res.json();",
  "}",
  "",
  "export async function fetchUsers(page = 1) {",
  "  const res = await fetch(`/api/users?page=${page}`);",
  "  return res.json();",
  "}",
  "",
  "export async function updateUser(id: string, patch: Partial<User>) {",
  '  const res = await fetch(`/api/users/${id}`, { method: "PATCH", body: JSON.stringify(patch) });',
  "  return res.json();",
  "}",
  ""
].join("\n"));
fsSeed("/Users/dev/projects/fitness-tracker/src/index.css", false, ".login-error {\n  color: gray;\n}\n");
fsSeed("/Users/dev/projects/fitness-tracker/src/lib/api.test.ts", false, "import { describe, it, expect } from 'vitest';\n\ndescribe('fetchUser', () => {\n  it('returns user', async () => {\n    expect(true).toBe(true);\n  });\n});\n");
fsSeed("/Users/dev/projects/fitness-tracker/README.md", false, "# fitness-tracker\n\nDemo project for Ocira preview.\n");
fsSeed("/Users/dev/projects/fitness-tracker/package.json", false, '{\n  "name": "fitness-tracker",\n  "version": "0.1.0"\n}\n');
fsSeed("/Users/dev/projects/fitness-tracker/assets", true);
fsSeed("/Users/dev/projects/fitness-tracker/assets/logo.png", false, "\u0000PNG\u0000\u0001binary-demo");
fsSeed("/Users/dev/projects/agent-platform", true);
fsSeed("/Users/dev/projects/agent-platform/notes.md", false, "# notes\n\n- parallel bots\n- group routing\n");

// Keep the file tree and inline review on the same snapshot as the mock task.
for (const { path, content } of mockReviewFiles) {
  const file = "/Users/dev/projects/fitness-tracker/" + path;
  fsSeed(file.slice(0, file.lastIndexOf("/")), true);
  fsSeed(file, false, content);
}
function seedWorktree({ workspacePath, worktreePath }: MockTask) {
  if (!worktreePath || !mockFs.has(workspacePath)) return;
  for (const [path, entry] of [...mockFs]) {
    if (path !== workspacePath && !path.startsWith(workspacePath + "/")) continue;
    if (path.startsWith(workspacePath + "/.git/")) continue;
    mockFs.set(worktreePath + path.slice(workspacePath.length), { ...entry });
  }
}
tasks.forEach(seedWorktree);

/** 云账号会话状态（cloud.session 写入，account.overview 读取） */
let mockCloud: import("@myagent/protocol-sdk").CloudSessionStatus = {
  sessionId: "initial",
  linked: false,
  cloudUrl: ""
};

/** 引擎设置（settings.* RPC）的预览态：只在内存里保存用户改过的键 */
const legacyPermissions = new URLSearchParams(window.location.search).get("legacyPermissions");
let mockSettings: EngineSettingsOverrides = legacyPermissions !== null
  ? { sandbox: { mode: "full-access" }, ...(legacyPermissions === "by-risk" && { approval: { policy: "by-risk" } }) }
  : {};

if (new URLSearchParams(window.location.search).has("previewControl")) {
  mockSettings = { sandbox: { mode: "full-access" }, approval: { policy: "local-auto" },
    computerUse: { enabled: true, allowedApps: ["com.figma.Desktop", "com.google.Chrome"] } };
}

if (figmaNeedsAuth || mcpPreview.has("previewBlocked")) {
  mockSettings = { ...mockSettings, sandbox: mcpPreview.has("previewBlocked")
    ? { mode: "read-only" }
    : { mode: "workspace-write", networkMode: "full" },
    approval: { policy: "by-risk" } };
}

function mockCloudStatus() {
  return { ...mockCloud };
}

// ---------- 交互式终端 UI 预览（不启动真实 shell） ----------

interface MockTerminal {
  terminalId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
  socket: FakeDaemonSocket;
  buffer: string;
  totalChars: number;
  line: string;
}

const mockTerminals = new Map<string, MockTerminal>();

function terminalOutput(session: MockTerminal, data: string) {
  if (!data || !mockTerminals.has(session.terminalId)) return;
  const offset = session.totalChars;
  session.totalChars += data.length;
  session.buffer = (session.buffer + data).slice(-64 * 1024);
  sendTo(session.socket, { type: "terminal.output", terminalId: session.terminalId, data, offset });
}

function terminalPrompt(session: MockTerminal) {
  terminalOutput(session, `\r\n\x1b[32m${session.cwd.split("/").pop() ?? session.cwd}\x1b[0m $ `);
}

function handleTerminalInput(session: MockTerminal, data: string) {
  // 预览终端按行回显；方向键 / 全屏 TUI 不在 Mock 范围内。
  for (const char of data) {
    if (char === "\r" || char === "\n") {
      terminalOutput(session, "\r\n");
      const command = session.line.trim();
      session.line = "";
      if (command === "clear") {
        terminalOutput(session, "\x1b[2J\x1b[H");
      } else if (command) {
        let output = "";
        if (command.startsWith("echo ")) output = `${command.slice(5)}\r\n`;
        else if (command === "pwd") output = `${session.cwd}\r\n`;
        else if (command === "date") output = `${new Date().toString()}\r\n`;
        else if (command === "help") output = "Mock 终端支持：echo / pwd / date / clear / help\r\n";
        else output = `zsh: command not found: ${command.split(/\s+/)[0]}\r\n`;
        if (output) terminalOutput(session, output);
      }
      terminalPrompt(session);
    } else if (char === "\u007f") {
      if (session.line) {
        session.line = session.line.slice(0, -1);
        terminalOutput(session, "\b \b");
      }
    } else if (char >= " " || char === "\t") {
      session.line += char;
      terminalOutput(session, char);
    }
  }
}

function handleRpc(method: string, params: Record<string, unknown>, socket: FakeDaemonSocket): unknown {
  switch (method) {
    case "system.ping":
      return { status: "alive", mode: "personal", sandboxMode: mockSettings.sandbox?.mode ?? DEFAULT_ENGINE_SETTINGS.sandbox.mode, ts: Date.now() };
    case "system.diagnostics": {
      const settings = resolveEngineSettings(mockSettings);
      return {
        daemonVersion: "0.2.9-mock",
        appVersion: "0.2.9",
        platform: "darwin arm64",
        node: "v22.0.0",
        homeDir: "~/.myagent",
        dbPath: "~/.myagent/agent-daemon.db",
        expertsDir: "~/.myagent/experts",
        settingsPath: "~/.myagent/settings.json",
        settingsError: null,
        sandbox: settings.sandbox,
        approvalPolicy: settings.approval.policy,
        mcpApproval: settings.approval.mcpApproval,
        hooksEnabled: settings.hooks.enabled,
        counts: { tasks: tasks.length, archivedTasks: tasks.filter((t) => t.archivedAt).length, memories: memories.length, plugins: plugins.length, projects: projects.length },
        endpoints: [
          { endpointId: "ep-demo-official", logicalModelId: "claude-sonnet", providerType: "official-cloud", enabled: true, status: "healthy" },
          { endpointId: "ep-demo-personal", logicalModelId: "glm-flash", providerType: "openai-compatible", enabled: true, status: "degraded" }
        ]
      };
    }
    case "voice.transcribe":
      // 预览环境不真的识别：回一段固定文本，方便验证「录音 → 文本进输入框」链路
      return { text: "这是语音输入的预览文本", via: "endpoint", endpointId: "ep-demo-official" };
    case "computer.frontApp":
      return { bundleId: "com.apple.Safari" };
    case "computer.listApps":
      return {
        apps: [
          { name: "Antigravity", bundleId: "com.google.antigravity", running: true },
          { name: "Apifox", bundleId: "cn.apifox.app", running: false },
          { name: "App Store", bundleId: "com.apple.AppStore", running: false },
          { name: "Figma", bundleId: "com.figma.Desktop", running: true },
          { name: "Google Chrome", bundleId: "com.google.Chrome", running: true, path: "/Applications/Google Chrome.app" },
          { name: "Notes", bundleId: "com.apple.Notes", running: false },
          { name: "Visual Studio Code", bundleId: "com.microsoft.VSCode", running: true, path: "/Applications/Visual Studio Code.app" },
          { name: "Safari", bundleId: "com.apple.Safari", running: false, path: "/Applications/Safari.app" },
          { name: "Terminal", bundleId: "com.apple.Terminal", running: false, path: "/System/Applications/Utilities/Terminal.app" }
        ]
      };
    case "computer.testScreenshot":
      throw new Error("预览模式下无法执行真实截屏");
    case "computer.sessionStatus":
      return { active: false };
    case "computer.sessionStop":
      return { active: false };
    case "computer.permissions":
      // 预览环境没有真实系统权限：给出明确原因而不是假装通过
      return {
        supported: true,
        accessibility: { ok: false, reason: "预览模式：无法检测系统「辅助功能」权限" },
        screenRecording: { ok: false, reason: "预览模式：无法检测系统「屏幕录制」权限" },
        frontApp: "com.google.Chrome"
      };
    case "system.selfcheck":
      return {
        voice: { ok: true, channel: "endpoint", detail: "ep-demo-official" },
        vision: { ok: true, detail: "可用视觉通道：Claude Sonnet" },
        checkedAt: Date.now()
      };
    case "remote.status": {
      const remoteSettings = resolveEngineSettings(mockSettings).remote;
      return {
        enabled: remoteSettings.enabled,
        cloudLinked: true,
        cloudUrl: "https://relay.hwxzi.top",
        hostId: "host_demo",
        deviceName: "演示设备",
        connected: false,
        lastError: null,
        pairings: [],
        protocolVersion: 2,
        minClientProtocolVersion: 2,
        capabilities: ["remote.events.ack.v1"],
        e2ee: {
          hostPublicKeyFingerprint: "demo-host-key-fp",
          latchV2: remoteSettings.e2eeV2 === "only"
        }
      };
    }
    case "remote.pair": {
      const remoteSettings = resolveEngineSettings(mockSettings).remote;
      const v2 = remoteSettings.e2eeV2 !== "off";
      return {
        pairingId: `pair_demo_${Date.now()}`,
        code: "DEMO1234",
        expiresAt: Date.now() + 300_000,
        url: v2
          ? "https://relay.hwxzi.top/v1/remote/pair?code=DEMO1234#pk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
          : "https://relay.hwxzi.top/v1/remote/pair?code=DEMO1234#k=demo",
        offerVersion: v2 ? 2 : 1
      };
    }
    case "remote.revoke":
      return { revoked: true };
    case "migration.preview":
    case "migration.apply":
    case "migration.deviceResult":
    case "migration.undo":
    case "migration.receipts":
    case "migration.review":
    case "migration.dismiss":
      return mockEditorMigration(method, params);
    case "worktree.list":
      return {
        repoRoot: String(params.cwd ?? ""),
        worktrees: tasks
          .filter((t) => t.worktreePath)
          .map((t) => ({
            worktreePath: t.worktreePath!,
            branch: t.branchName,
            taskId: t.id,
            taskStatus: t.status,
            worktreeState: t.worktreeState,
            exists: true
          }))
      };
    case "terminal.create": {
      const terminalId = `term_mock_${Math.random().toString(36).slice(2, 8)}`;
      const cwd = String(params.cwd || "/Users/dev/projects/fitness-tracker");
      const session: MockTerminal = {
        terminalId,
        cwd,
        shell: "/bin/zsh",
        pid: 40_000 + mockTerminals.size,
        cols: Number(params.cols || 80),
        rows: Number(params.rows || 24),
        socket,
        buffer: "",
        totalChars: 0,
        line: ""
      };
      mockTerminals.set(terminalId, session);
      setTimeout(() => {
        terminalOutput(session, `Ocira mock terminal · ${cwd}\r\n输入 help 查看可用命令。`);
        terminalPrompt(session);
      }, 60);
      return { terminalId, cwd, shell: session.shell, pid: session.pid, cols: session.cols, rows: session.rows };
    }
    case "terminal.input": {
      const session = mockTerminals.get(String(params.terminalId));
      if (!session) return { ok: false };
      handleTerminalInput(session, String(params.data ?? ""));
      return { ok: true };
    }
    case "terminal.resize": {
      const session = mockTerminals.get(String(params.terminalId));
      if (!session) return { ok: false };
      session.cols = Number(params.cols || session.cols);
      session.rows = Number(params.rows || session.rows);
      return { ok: true };
    }
    case "terminal.attach": {
      const session = mockTerminals.get(String(params.terminalId));
      if (!session) throw new Error("终端不存在");
      const offset = Math.max(0, session.totalChars - session.buffer.length);
      return {
        terminalId: session.terminalId,
        info: { terminalId: session.terminalId, cwd: session.cwd, shell: session.shell, pid: session.pid, cols: session.cols, rows: session.rows },
        snapshot: session.buffer,
        snapshotOffset: offset,
        totalChars: session.totalChars
      };
    }
    case "terminal.close": {
      const terminalId = String(params.terminalId);
      const session = mockTerminals.get(terminalId);
      if (!session) return { ok: false };
      mockTerminals.delete(terminalId);
      sendTo(session.socket, { type: "terminal.exit", terminalId, exitCode: 0, closedByClient: true });
      return { ok: true };
    }
    case "terminal.list":
      return {
        terminals: [...mockTerminals.values()].map((s) => ({
          terminalId: s.terminalId,
          cwd: s.cwd,
          shell: s.shell,
          pid: s.pid,
          cols: s.cols,
          rows: s.rows
        }))
      };
    case "worktree.prune":
      return { removed: [], skipped: [] };
    case "settings.get":
      return {
        settings: resolveEngineSettings(mockSettings),
        overrides: mockSettings,
        defaults: DEFAULT_ENGINE_SETTINGS,
        path: "~/.myagent/settings.json",
        replaceSupported: true,
        error: null
      };
    case "settings.update":
      mockSettings = deepMerge(params.replace === true ? {} : mockSettings, params.patch ?? {}) as EngineSettingsOverrides;
      return { settings: resolveEngineSettings(mockSettings), overrides: mockSettings };
    case "settings.reset": {
      const scope = params.scope ? String(params.scope) : "";
      if (scope) {
        const next = { ...mockSettings } as Record<string, unknown>;
        delete next[scope];
        mockSettings = next as EngineSettingsOverrides;
      } else {
        mockSettings = {};
      }
      return { settings: resolveEngineSettings(mockSettings), overrides: mockSettings };
    }
    case "settings.export":
      return {
        path: "~/.myagent/settings.json",
        content: JSON.stringify(mockSettings, null, 2),
        overrides: mockSettings
      };
    case "usage.stats": {
      const days = Math.max(1, Math.min(365, Number(params.days ?? 30) || 30));
      const daily: Array<{ date: string; requests: number; inputTokens: number; outputTokens: number }> = [];
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(today.getTime() - i * 86_400_000);
        const pad = (n: number) => String(n).padStart(2, "0");
        const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const seed = (d.getDate() * 7 + d.getMonth() * 13) % 10;
        daily.push(
          seed === 0
            ? { date, requests: 0, inputTokens: 0, outputTokens: 0 }
            : { date, requests: 4 + seed * 3, inputTokens: 12_000 * seed, outputTokens: 3_400 * seed }
        );
      }
      const sum = (key: "requests" | "inputTokens" | "outputTokens") => daily.reduce((n, d) => n + d[key], 0);
      return {
        days,
        taskId: params.taskId ? String(params.taskId) : null,
        totals: {
          requests: sum("requests"),
          inputTokens: sum("inputTokens"),
          outputTokens: sum("outputTokens"),
          cachedInputTokens: Math.round(sum("inputTokens") * 0.12),
          successRate: 0.97
        },
        daily,
        byModel: [
          { key: "claude-sonnet", requests: 42, inputTokens: 310_000, outputTokens: 88_000 },
          { key: "glm-flash", requests: 96, inputTokens: 210_400, outputTokens: 41_200 },
          { key: "deepseek-v3", requests: 18, inputTokens: 64_000, outputTokens: 19_000 }
        ],
        bySource: [
          { key: "task", requests: 88, inputTokens: 420_000, outputTokens: 96_000 },
          { key: "chat", requests: 60, inputTokens: 152_000, outputTokens: 44_000 },
          { key: "git", requests: 8, inputTokens: 12_400, outputTokens: 8_200 }
        ],
        tools: [
          { key: "fs.readFile", requests: 64, inputTokens: 0, outputTokens: 0 },
          { key: "pty.execCommand", requests: 31, inputTokens: 0, outputTokens: 0 },
          { key: "fs.writeFile", requests: 17, inputTokens: 0, outputTokens: 0 },
          { key: "fs.searchCode", requests: 12, inputTokens: 0, outputTokens: 0 }
        ],
        streakDays: 5,
        activeDays: daily.filter((d) => d.requests > 0).length,
        longestSessionMs: 3_780_000
      };
    }
    case "auth.status":
      return { initialized: false, authenticated: true, mode: "personal" };
    case "auth.verify":
      return { valid: true };
    case "auth.login":
      return { token: "mock-local-token", expiresAt: Date.now() + 30 * 86_400_000, deviceName: "Ocira 桌面端" };
    case "cloud.status":
      return mockCloudStatus();
    case "history.syncStatus": {
      const status: CloudSyncStatus = {
        installationId: "mock-installation",
        linked: mockCloud.linked,
        pendingConversations: 0,
        pendingTasks: 0,
        pendingEvents: 0,
        failed: 0,
        lastSuccessAt: mockCloud.linked ? Date.now() : null,
        lastError: null,
        syncing: false
      };
      return status;
    }
    case "cloud.session": {
      const session = params.session as import("@myagent/protocol-sdk").CloudSession | null;
      mockCloud = session
        ? {
            linked: true,
            cloudUrl: String(params.cloudUrl ?? ""),
            sessionId: crypto.randomUUID(), user: session.user, userId: session.user.id,
            email: session.user?.email,
            displayName: session.user?.displayName,
            accessExpiresAt: session.accessExpiresAt
          }
        : { linked: false, cloudUrl: "", sessionId: crypto.randomUUID() };
      broadcast({ type: "models.updated" });
      broadcast({ type: "cloud.changed" });
      return mockCloudStatus();
    }
    case "task.list":
      // Preview first run without interrupting the default running-task fixture.
      if (new URLSearchParams(window.location.search).get("migration") === "1") return [];
      return tasks
        .filter((t) => (params.archived ? Boolean(t.archivedAt) : !t.archivedAt))
        .map(({ events: _events, ...rest }) => rest);
    case "task.archive":
    case "task.unarchive": {
      const task = tasks.find((t) => t.id === String(params.taskId ?? ""));
      if (!task) throw new Error(`任务不存在: ${String(params.taskId ?? "")}`);
      if (method === "task.archive" && (task.status === "running" || task.status === "queued")) {
        throw new Error("任务仍在执行或排队中，请先等它结束或取消后再归档");
      }
      task.archivedAt = method === "task.archive" ? Date.now() : null;
      return { taskId: task.id, archived: method === "task.archive", updated: true };
    }
    case "task.delegation.read": {
      const { taskId, boardTaskId, beforeSeq } = params;
      const fixture = new URLSearchParams(window.location.search);
      if (!fixture.has("delegate") || taskId !== "task_done01") return null;
      if (fixture.has("delegateStop") && isStopFixtureChild(boardTaskId)) {
        const status = stopFixtureStates.get(boardTaskId) ?? "running";
        return {
          taskId, boardTaskId, attemptId: "attempt_" + boardTaskId, round: 1, title: stopFixtureChildren[boardTaskId],
          status, canStop: status === "running",
          ...(fixture.has("delegateSteer") && { canSteer: status === "running" && ["bt_steer", "bt_steer_drop"].includes(boardTaskId) }),
          agentId: "ea_" + boardTaskId, agentName: "验证协作者", historyIncomplete: false,
          events: [
            { seq: 11, kind: "published", createdAt: now - 500 },
            { seq: 12, kind: "started", createdAt: now - 400 },
            ...(["stopping", "cancelled"].includes(status) ? [{ seq: 13, kind: "stop_requested", createdAt: now }] : []),
            ...(steerFixtureReceipts.get(boardTaskId) ?? []).map(({ phase, ...event }) => ({
              ...event, kind: "steer_" + phase,
              // Intentionally polluted fixture: receipt cards must ignore a backend text/phase by contract.
              ...(fixture.has("delegateRedaction") && { text: "__PRIVATE_FIXTURE_TEXT__", phase: "__PRIVATE_FIXTURE_PHASE__" })
            })),
            ...(status === "cancelled" || status === "completed"
              ? [{ seq: steerFixtureReceipts.has(boardTaskId) ? 10_000 : 14, kind: "finished", createdAt: Date.now(), status }] : [])
          ],
          nextBeforeSeq: null
        };
      }
      if (boardTaskId !== "bt_demo") return null;
      return {
        taskId, boardTaskId, attemptId: "attempt_demo", round: 1, title: "检查文档链接",
        status: "completed", agentId: "ea_writer", agentName: "文档协作者", historyIncomplete: false,
        events: beforeSeq === 4
          ? [{ seq: 1, kind: "published", createdAt: now - 600, text: "检查 README 内部链接" }]
          : [{ seq: 4, kind: "started", createdAt: now - 500 }, { seq: 6, kind: "progress", createdAt: now - 300, text: "本轮扫描 12 个链接" },
            { seq: 9, kind: "finished", createdAt: now - 100, status: "completed", text: "12 个链接已通过" }],
        nextBeforeSeq: beforeSeq === 4 ? null : 4
      };
    }
    case "task.delegation.stop": {
      const { taskId, boardTaskId, attemptId } = params;
      const fixture = new URLSearchParams(window.location.search);
      if (!fixture.has("delegateStop") || taskId !== "task_done01" || !isStopFixtureChild(boardTaskId)
          || attemptId !== "attempt_" + boardTaskId) return { status: "not_active" };
      const status = stopFixtureStates.get(boardTaskId);
      if (status === "stopping") return { status: "already_requested" };
      if (status === "cancelled" || status === "completed") return { status: "not_active" };
      if (boardTaskId === "bt_already_done") {
        stopFixtureStates.set(boardTaskId, "completed");
        broadcast({ type: "ephemeral.task_finished", taskId, boardTaskId, status: "completed" });
        return { status: "not_active" };
      }
      stopFixtureStates.set(boardTaskId, "stopping");
      window.setTimeout(() => {
        stopFixtureStates.set(boardTaskId, "cancelled");
        broadcast({ type: "ephemeral.task_finished", taskId, boardTaskId, status: "cancelled" });
      }, 1800);
      return { status: "requested" };
    }
    case "task.delegation.steer": {
      const { taskId, boardTaskId, attemptId, requestId, text } = params;
      const fixture = new URLSearchParams(window.location.search);
      if (!fixture.has("delegateSteer") || taskId !== "task_done01" || !isStopFixtureChild(boardTaskId)
          || !["bt_steer", "bt_steer_drop"].includes(boardTaskId)
          || attemptId !== "attempt_" + boardTaskId || stopFixtureStates.has(boardTaskId)) {
        return { status: "not_active" };
      }
      if (typeof requestId !== "string" || typeof text !== "string" || !text.trim() || text.trim().length > 600) {
        throw new Error("无效的测试纠偏请求");
      }
      const receipts = steerFixtureReceipts.get(boardTaskId) ?? [];
      if (receipts.some(item => item.requestId === requestId)) return { status: "duplicate" };
      receipts.push({ requestId, seq: ++steerFixtureSeq, phase: "queued", createdAt: Date.now() });
      steerFixtureReceipts.set(boardTaskId, receipts);
      window.setTimeout(() => {
        const dropped = boardTaskId === "bt_steer_drop";
        receipts.push({ requestId, seq: ++steerFixtureSeq, phase: dropped ? "dropped" : "delivered", createdAt: Date.now() });
        if (dropped) {
          stopFixtureStates.set(boardTaskId, "completed");
          broadcast({ type: "ephemeral.task_finished", taskId, boardTaskId, status: "completed" });
        }
      }, 1750);
      return { status: "queued" };
    }
    case "task.recallTurn": {
      const task = tasks.find(t => t.id === params.taskId);
      const round = Number(params.round);
      if (!task || params.expectedRound !== task.round) throw new Error("对话已更新，请刷新");
      if (task.status === "running" || task.status === "queued") throw new Error("请等待预览任务完成");
      const index = round === 1 ? 0 : task.events.findIndex(e => e.type === "task.follow_up" && e.round === round);
      if (index < 0) throw new Error("找不到该轮对话");
      task.events.splice(index);
      if (round === 1) {
        task.prompt = "";
        task.attachmentIds = [];
      }
      broadcast({ type: "task.round_recalled", taskId: task.id, round, throughRound: task.round, timestamp: Date.now() });
      return { taskId: task.id, round };
    }
    case "task.events": {
      const taskId = String(params.taskId ?? "");
      const sinceSeq = Number(params.sinceSeq ?? 0);
      const rows: { seq: number; taskId: string; event: Record<string, unknown> }[] = [];
      for (const t of tasks) {
        if (taskId && t.id !== taskId) continue;
        for (const e of t.events) {
          if ((e.seq as number) > sinceSeq) rows.push({ seq: e.seq as number, taskId: t.id, event: e });
        }
      }
      rows.sort((a, b) => a.seq - b.seq);
      return { events: rows };
    }
    case "experts.list":
      return params.includeDisabled === true ? experts : experts.filter((expert) => expert.enabled);
    case "experts.save": {
      const input = ExpertSaveParamsSchema.parse(params.expert ?? params);
      const index = experts.findIndex((expert) => expert.id === input.id);
      const existing = experts[index];
      if (existing && input.createOnly) throw new Error("专家 ID 已存在");
      if (existing?.readOnly) throw new Error("插件专家为只读，请先复制");
      const capabilities = input.capabilities ?? existing?.capabilities ?? ["read" as const];
      const { createOnly: _guard, ...fields } = input;
      const saved: ExpertConfig = {
        ...expertMeta, ...existing, ...fields, capabilities,
        allowedTools: input.capabilities !== undefined ? expandExpertCapabilities(capabilities)
          : existing?.allowedTools ?? expandExpertCapabilities(capabilities),
        routingTriggers: input.skills,
        modelPreference: input.modelPreference ?? existing?.modelPreference ?? { tier: "coding", temperature: 0.2 },
        enabled: existing?.enabled ?? true, disabledBy: existing?.disabledBy ?? [],
        source: existing?.source ?? "custom", builtIn: existing?.builtIn ?? false,
        modified: existing?.source === "builtin", readOnly: false
      };
      if (index >= 0) experts[index] = saved;
      else experts.push(saved);
      broadcast({ type: "experts.updated", expertId: saved.id });
      return saved;
    }
    case "experts.delete": {
      const index = experts.findIndex((expert) => expert.id === params.id);
      if (index < 0 || experts[index].source !== "custom") throw new Error("只能删除自定义专家");
      experts.splice(index, 1);
      broadcast({ type: "experts.updated", expertId: params.id });
      return { deleted: true };
    }
    case "experts.setEnabled": {
      const expert = experts.find((item) => item.id === params.id);
      if (!expert) throw new Error("专家不存在");
      expert.disabledBy = expert.disabledBy.filter(reason => reason !== "user");
      if (!params.enabled) expert.disabledBy.push("user");
      expert.enabled = !expert.disabledBy.length;
      broadcast({ type: "experts.updated", expertId: expert.id });
      return expert;
    }
    case "experts.duplicate": {
      const source = experts.find((item) => item.id === params.id);
      if (!source) throw new Error("专家不存在");
      const base = `${source.id.slice(0, 75)}-copy`;
      let id = base;
      for (let number = 2; experts.some(entry => entry.id === id); number++) id = `${base.slice(0, 77)}-${number}`;
      const copy: ExpertConfig = { ...source, id, name: `${source.name} 副本`,
        source: "custom", builtIn: false, readOnly: false, pluginId: undefined, modified: false,
        enabled: true, disabledBy: [], invocationMode: "manual" };
      experts.push(copy);
      broadcast({ type: "experts.updated", expertId: copy.id });
      return copy;
    }
    case "experts.resetBuiltin": {
      const index = experts.findIndex((item) => item.id === params.id);
      const seed = expertSeeds.get(String(params.id));
      if (index < 0 || !seed) throw new Error("不是内置专家");
      experts[index] = { ...seed, enabled: true, disabledBy: [] };
      broadcast({ type: "experts.updated", expertId: seed.id });
      return experts[index];
    }
    case "experts.export": {
      const wanted = new Set(Array.isArray(params.ids) ? params.ids : []);
      return { files: experts.filter(expert => !wanted.size || wanted.has(expert.id)).map((expert) => ({
        fileName: `${expert.id}.md`, content: `---\nid: ${expert.id}\nname: ${JSON.stringify(expert.name)}\n---\n${expert.systemPrompt}`
      })) };
    }
    case "experts.import": {
      // Preview fixture only: model the registry response without evaluating
      // imported Markdown or granting tools from it.
      const imported: string[] = [];
      const skipped: Array<{ fileName: string; reason: string }> = [];
      for (const item of Array.isArray(params.files) ? params.files : []) {
        const fileName = String(item.fileName ?? "expert.md");
        const raw = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(String(item.content ?? ""));
        const originalId = raw && /^id:\s*([\w.-]+)\s*$/mu.exec(raw[1])?.[1];
        if (!raw || !originalId || !raw[2].trim()) { skipped.push({ fileName, reason: "文件格式不正确" }); continue; }
        let id = originalId;
        for (let number = 1; experts.some(entry => entry.id === id); number++) id = `${originalId}-imported${number > 1 ? "-" + number : ""}`;
        const displayName = /^name:\s*(.+)$/mu.exec(raw[1])?.[1]?.trim();
        const seed = expertSeeds.values().next().value!;
        experts.push({ ...seed, id, name: displayName?.replace(/^"|"$/g, "") || id,
          description: "", skills: [], routingTriggers: [], capabilities: ["read"], allowedTools: ["fs.readFile"],
          verification: [], systemPrompt: raw[2].trim(), invocationMode: "manual",
          source: "custom", builtIn: false, readOnly: false, enabled: true, disabledBy: [], modified: false });
        imported.push(id);
      }
      if (imported.length) broadcast({ type: "experts.updated" });
      return { imported, skipped };
    }
    case "experts.route":
      return experts.slice(0, 3).map((expert) => ({ expert, score: 1, reasons: ["演示候选"] }));
    case "models.snapshot":
      return snapshot;
    case "models.fetchRemoteModels":
      return { ok: true, models: ["deepseek-v4.1-flash", "glm-5.3-flash", "kimi-k3"], message: "读取到 3 个型号" };
    case "models.addPersonal":
    case "models.updatePersonal": {
      const current = taskModels.find((entry) => entry.id === params.endpointId);
      if (method === "models.updatePersonal" && !current?.personal) throw new Error("模型不可编辑");
      const logicalModelId = current?.logicalModelId ?? `personal-demo-${taskModels.length}`;
      const updated: TaskModelOption = {
        id: `ep-${logicalModelId}`, logicalModelId, source: "byok",
        enabled: true, available: true, ...current,
        personal: { providerType: params.providerType as NonNullable<TaskModelOption["personal"]>["providerType"], baseUrl: String(params.baseUrl) },
        displayName: String(params.displayName), actualModelName: String(params.actualModelName),
        capabilities: params.vision ? ["vision", "tool_use", "structured_output"] : ["tool_use", "structured_output"]
      };
      if (current) taskModels[taskModels.indexOf(current)] = updated;
      else taskModels.push(updated);
      const logical = { id: logicalModelId, displayName: updated.displayName, capabilities: updated.capabilities,
        contextWindow: 128000, fallbackIds: [] };
      const index = snapshot.logicalModels.findIndex((m) => m.id === logicalModelId);
      if (index < 0) snapshot.logicalModels.push(logical);
      else snapshot.logicalModels[index] = logical;
      return snapshot;
    }
    case "models.toggleEndpoint": {
      const model = taskModels.find((entry) => entry.id === params.endpointId);
      if (model) {
        model.enabled = Boolean(params.enabled);
        model.available = model.enabled;
        model.unavailableReason = model.enabled ? undefined : "通道暂不可用";
      }
      return snapshot;
    }
    case "local.scanAgents": {
      const isImported = (kind: string, modelId: string) => {
        const { endpointId: epId } = buildLocalModelIds(kind, modelId);
        const hit = taskModels.find((m) => m.source === "local" && m.id === epId && m.actualModelName === modelId);
        return hit ? { imported: true, endpointId: hit.id, logicalModelId: hit.logicalModelId ?? hit.id } : {};
      };
      return {
        platform: "darwin",
        homeDir: "/Users/demo",
        scannedAt: Date.now(),
        agents: [
          {
            kind: "claude-code",
            label: "Claude / Claude Code（Anthropic）",
            category: "cli",
            installed: true,
            binPath: "/opt/homebrew/bin/claude",
            appPath: "/Applications/Claude.app",
            version: "2.1.0",
            authStatus: "logged_in",
            authHint: "Claude 订阅登录（max）",
            defaultModel: "claude-sonnet-4-6",
            configPaths: ["~/.claude/settings.json"],
            importable: true,
            importMode: "local-cli",
            importHint: "复用本机 Claude Code 订阅登录，无需填写 API Key",
            models: [
              { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", origin: "config", isDefault: true, ...isImported("claude-code", "claude-sonnet-4-6") }
            ]
          },
          {
            kind: "codex",
            label: "Codex（OpenAI）",
            category: "cli",
            installed: true,
            binPath: "/opt/homebrew/bin/codex",
            version: "0.42.0",
            authStatus: "logged_in",
            authHint: "ChatGPT 订阅登录（~/.codex/auth.json）",
            defaultModel: "gpt-5.4",
            configPaths: ["~/.codex/config.toml"],
            importable: true,
            importMode: "local-cli",
            importHint: "复用本机 Codex CLI / ChatGPT 订阅登录，无需填写 API Key",
            models: [
              { id: "gpt-5.4", label: "GPT-5.4", origin: "config", isDefault: true, ...isImported("codex", "gpt-5.4") }
            ]
          },
          {
            kind: "openclaw",
            label: "OpenClaw",
            category: "cli",
            installed: true,
            binPath: "/usr/local/bin/openclaw",
            version: "1.3.0",
            authStatus: "logged_in",
            authHint: "OpenClaw 已配置模型服务商（~/.openclaw/openclaw.json）",
            defaultModel: "anthropic/claude-sonnet-4-6",
            configPaths: ["~/.openclaw/openclaw.json"],
            importable: true,
            importMode: "local-cli",
            importHint: "复用本机 OpenClaw CLI 或本地 Gateway，直接导入已配置模型",
            models: [
              { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6", origin: "config", isDefault: true, ...isImported("openclaw", "anthropic/claude-sonnet-4-6") }
            ]
          },
          {
            kind: "trae",
            label: "Trae（字节跳动 AI 编辑器）",
            category: "editor",
            installed: true,
            appPath: "/Applications/Trae.app",
            version: "1.4.2",
            authStatus: "logged_in",
            authHint: "检测到 Trae 国际版用户配置",
            configPaths: ["~/Library/Application Support/Trae/User/settings.json"],
            importable: false,
            importMode: "detect-only",
            importHint: "Trae 桌面端内置云模型不提供无头 CLI 通道；可查看其模型并按需通过 API Key 接入",
            models: []
          },
          {
            kind: "doubao",
            label: "豆包（Doubao 桌面端）",
            category: "desktop-app",
            installed: true,
            appPath: "/Applications/Doubao.app",
            version: "1.18.0",
            authStatus: "logged_in",
            authHint: "检测到豆包本地应用数据",
            configPaths: ["~/Library/Application Support/Doubao"],
            importable: false,
            importMode: "detect-only",
            importHint: "豆包桌面端不提供无头 CLI 通道；如需在平台内调用豆包模型，可使用火山方舟 API Key 接入",
            models: []
          },
          {
            kind: "antigravity",
            label: "Antigravity（Google AI 编辑器）",
            category: "editor",
            installed: true,
            appPath: "/Applications/Antigravity.app",
            version: "2.0.0",
            authStatus: "logged_in",
            authHint: "已通过 agy models 读取账号模型",
            binPath: "/Users/demo/.local/bin/agy",
            configPaths: [],
            importable: true,
            importMode: "local-cli",
            importHint: "通过 Antigravity CLI 读取当前账号模型，实际调用受账号额度限制",
            models: [
              { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", origin: "cli", ...isImported("antigravity", "gemini-4-neon-low") },
              { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", origin: "cli", ...isImported("antigravity", "claude-opus-5-5-medium") }
            ]
          }
        ]
      };
    }
    case "local.importAgent": {
      const kind = String(params.kind ?? "local");
      const modelId = String(params.model ?? "default");
      const { endpointId: epId } = buildLocalModelIds(kind, modelId);
      if (!taskModels.some((m) => m.id === epId)) {
        taskModels.push({
          id: epId,
          logicalModelId: epId.replace(/^ep-/, ""),
          source: "local",
          displayName: String(params.displayName ?? `${kind} · ${modelId}`),
          actualModelName: modelId,
          capabilities: ["reasoning", "coding", "tool_use"],
          enabled: true,
          available: true
        });
      }
      broadcast({ type: "models.updated" });
      return snapshot;
    }
    case "local.unimportAgent": {
      const targetId = String(params.endpointId ?? params.logicalModelId ?? "");
      const idx = taskModels.findIndex((m) => m.id === targetId || m.logicalModelId === targetId);
      if (idx >= 0) taskModels.splice(idx, 1);
      broadcast({ type: "models.updated" });
      return snapshot;
    }
    case "approval.list":
      return pendingApprovals();
    case "approval.getConversation":
      return { allowed: conversationGrants.has(mockApprovalScope(String(params.kind), String(params.id))) };
    case "approval.revokeConversation":
      conversationGrants.delete(mockApprovalScope(String(params.kind), String(params.id)));
      broadcast({ type: "approval.conversationChanged" });
      return { allowed: false };
    case "approval.resolve": {
      if (params.approvalId === "git_preview_ticket") return { resolved: true };
      const approvalId = String(params.approvalId);
      const owner = tasks.find((t) => t.events.some((e) => e.type === "approval.required" && e.approvalId === approvalId));
      const pending = pendingApprovals().find(a => a.approvalId === approvalId);
      if (!pending) return { resolved: false };
      const always = params.scope === "conversation";
      if (always && (!params.approved || !pending.canAlwaysAllow)) throw new Error("此操作不支持始终允许");
      if (owner) {
        if (always) {
          const scope = mockApprovalScope("task", owner.id);
          conversationGrants.add(scope);
          broadcast({ type: "approval.conversationChanged" });
          for (const other of pendingApprovals()) {
            if (other.approvalId !== approvalId && other.canAlwaysAllow && mockApprovalScope("task", String(other.taskId)) === scope) {
              broadcast({ type: "approval.resolved", taskId: other.taskId, approvalId: other.approvalId,
                approved: true, auto: true, resolvedBy: "policy:conversation" });
            }
          }
        }
        broadcast({ type: "approval.resolved", approvalId, taskId: owner.id, approved: Boolean(params.approved), feedback: params.feedback,
          resolvedBy: always ? "client:conversation" : "client" });
        if (params.approved && groupTaskMap.has(owner.id)) {
          // 群任务审批通过：只推进该机器人自己的节点并收尾
          setTimeout(() => {
            broadcast({ type: "dag.node_update", taskId: owner.id, nodeId: "step_1", expertId: "backend-expert", status: "completed", outputChunk: "变更已落盘。\n" });
            if (owner.isolation === "worktree") {
              broadcast({ type: "worktree.committed", taskId: owner.id, branch: owner.branchName, changedFiles: 2, diffStat: "2 files changed", hasChanges: true });
            }
            broadcast({ type: "task.finished", taskId: owner.id, status: "completed" });
            owner.status = "completed";
          }, 1500);
        } else if (params.approved) {
          setTimeout(() => {
            broadcast({ type: "dag.node_update", taskId: owner.id, nodeId: "step_1", expertId: "backend-expert", status: "running", outputChunk: "变更已落盘，继续执行...\n" });
          }, 500);
          setTimeout(() => {
            broadcast({ type: "dag.node_update", taskId: owner.id, nodeId: "step_1", expertId: "backend-expert", status: "completed", outputChunk: "错误处理已补充。\n" });
            broadcast({ type: "dag.node_update", taskId: owner.id, nodeId: "step_2", expertId: "test-expert", status: "completed", outputChunk: "6 个用例全部通过。\n" });
            broadcast({ type: "dag.node_update", taskId: owner.id, nodeId: "step_3", expertId: "test-expert", status: "running" });
            broadcast({ type: "pty.stdout", taskId: owner.id, chunk: "$ pnpm test && pnpm typecheck\nPASS src/lib/api.test.ts (6 tests)\n" });
          }, 1600);
          setTimeout(() => {
            broadcast({ type: "dag.node_update", taskId: owner.id, nodeId: "step_3", expertId: "test-expert", status: "completed", outputChunk: "测试与类型检查全部通过。\n" });
            if (owner.isolation === "worktree") {
              broadcast({ type: "worktree.committed", taskId: owner.id, branch: owner.branchName, changedFiles: 2, diffStat: "src/lib/api.ts | 6 +++++-\nsrc/lib/api.test.ts | 42 ++++++++++", hasChanges: true });
            }
            broadcast({ type: "task.final_answer", taskId: owner.id, round: owner.round, status: "completed",
              finalAnswer: DEMO_FINAL_ANSWERS[0], sourceNodeId: "step_3", timestamp: Date.now() });
            broadcast({ type: "task.finished", taskId: owner.id, status: "completed" });
            owner.status = "completed";
          }, 3200);
        }
      }
      return { resolved: true, ...(always && { scope: "conversation" }) };
    }
    case "task.start": {
      const taskId = `task_mock${Math.random().toString(36).slice(2, 8)}`;
      const project = String(params.workspace ?? "").trim();
      const workspace = project || `/Users/dev/.myagent/workspaces/${taskId}`;
      const isolation = params.isolation === "worktree" ? "worktree" : "local";
      if (isolation === "worktree" && workspace.includes("not-git")) {
        throw new Error("该项目不是 Git 仓库，无法使用工作树隔离。请切换为「本地目录」模式。");
      }
      const attachmentIds = Array.isArray(params.attachmentIds) ? params.attachmentIds.map(String) : [];
      for (const id of attachmentIds) {
        if (!attachments.has(id)) throw new Error(`附件不存在或已被清理: ${id}`);
      }
      if (project && !projects.some((p) => p.path === workspace)) {
        const name = workspace.split("/").pop() || workspace;
        projects.push({ path: workspace, name, createdAt: Date.now() });
        broadcast({ type: "project.added", path: workspace, name });
      }
      const modelChoice = params.modelChoice as TaskModelChoice | undefined;
      const imageIds = attachmentIds.filter((id) => attachments.get(id)?.kind === "image");
      const model = modelChoice?.mode === "manual" ? taskModels.find((entry) => entry.id === modelChoice.modelId)
        : taskModels[imageIds.length > 0 ? 1 : 0];
      const task: MockTask = {
        id: taskId,
        prompt: String(params.prompt ?? ""),
        workspacePath: workspace,
        extraRoots: Array.isArray(params.extraRoots) ? params.extraRoots.map(String) : [],
        status: "running",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        events: [],
        isolation,
        branchName: isolation === "worktree" ? `myagent/${taskId}` : null,
        worktreePath: isolation === "worktree" ? `${workspace}/.git/myagent-worktrees/${taskId}` : null,
        baseRef: isolation === "worktree" ? "a1b2c3d4e5f6" : null,
        worktreeState: isolation === "worktree" ? "active" : null,
        round: 1,
        attachmentIds,
        modelChoice,
        modelName: model?.displayName,
        modelSource: model?.source
      };
      tasks.unshift(task);
      if (imageIds.length > 0) {
        setTimeout(() => broadcast({ type: "task.vision_analyzed", taskId, summary: "截图为设置页：左侧导航 + 右侧表单，主色 #1a7f37，按钮圆角 8px。已提取布局与样式规格供后续节点使用。", attachmentIds: imageIds }), 500);
      }
      if (isolation === "worktree") {
        seedWorktree(task);
        setTimeout(() => broadcast({ type: "worktree.created", taskId, worktreePath: task.worktreePath, branch: task.branchName, baseRef: task.baseRef }), 300);
      }
      setTimeout(() => broadcast({ type: "dag.plan_created", taskId, plan }), 800);
      setTimeout(() => broadcast({ type: "dag.node_update", taskId, nodeId: "step_1", expertId: "backend-expert", status: "running", outputChunk: "开始分析任务上下文...\n" }), 1600);
      setTimeout(() => broadcast({ type: "pty.stdout", taskId, chunk: "$ ls -la\nsrc/  package.json  tsconfig.json\n" }), 2600);
      setTimeout(() => {
        broadcast({
          type: "approval.required",
          taskId,
          canAlwaysAllow: true,
          approvalId: `app_${taskId.slice(-6)}`,
          riskLevel: "high",
          actionType: "pty.execCommand",
          summary: "执行非只读命令：pnpm install",
          payload: { command: "pnpm install" }
        });
        broadcast({ type: "dag.node_update", taskId, nodeId: "step_1", expertId: "backend-expert", status: "waiting_approval" });
      }, 3600);
      return { taskId, status: "accepted", isolation, workspacePath: workspace, extraRoots: task.extraRoots, branch: task.branchName ?? undefined,
        modelChoice, modelName: task.modelName, modelSource: task.modelSource };
    }
    case "task.editTurn":
    case "task.followUp": {
      const taskId = String(params.taskId ?? "");
      const task = tasks.find((t) => t.id === taskId);
      if (!task) throw new Error(`任务不存在: ${taskId}`);
      if (task.status === "running" || task.status === "queued") throw new Error("任务正在执行中，请等待本轮完成后再追加上下文");
      if (task.worktreeState === "discarded") throw new Error("该任务的隔离工作树已丢弃，无法续跑，请新建任务");
      const prompt = params.inputReply !== undefined
        ? formatTaskInputReply(TaskInputSchema.parse(task.events.at(-1)?.input), params.inputReply)
        : String(params.prompt ?? "");
      if (method === "task.editTurn") {
        const round = Number(params.round);
        const index = round === 1 ? 0 : task.events.findIndex(e => e.type === "task.follow_up" && e.round === round);
        if (index < 0 || task.round !== params.expectedRound || task.archivedAt) throw new Error("对话已更新");
        task.events.splice(index);
        task.round = round;
        if (round === 1) task.prompt = prompt;
      } else task.round += 1;
      task.status = "running";
      const round = task.round;
      const fuAttachments = Array.isArray(params.attachmentIds) ? params.attachmentIds.map(String) : [];
      const modelChoice = (params.modelChoice as TaskModelChoice | undefined) ?? task.modelChoice;
      const imageIds = fuAttachments.filter((id) => attachments.get(id)?.kind === "image");
      const model = modelChoice?.mode === "manual" ? taskModels.find((entry) => entry.id === modelChoice.modelId)
        : taskModels[imageIds.length > 0 ? 1 : 0];
      task.modelChoice = modelChoice;
      task.modelName = model?.displayName;
      task.modelSource = model?.source;
      if (round > 1) broadcast({ type: "task.follow_up", taskId, prompt, round, attachmentIds: fuAttachments });
      if (imageIds.length > 0) {
        setTimeout(() => broadcast({ type: "task.vision_analyzed", taskId, summary: "续跑附件已分析：新增报错截图中的堆栈指向 src/lib/api.ts:42。", attachmentIds: imageIds }), 400);
      }
      const rPlan = {
        goalSummary: `基于上一轮成果继续：${prompt}`,
        nodes: [
          { id: `r${round}_step_1`, title: `续跑：${prompt.slice(0, 24)}`, expertId: "backend-expert", instruction: "", dependsOn: [], isVerificationStep: false }
        ]
      };
      setTimeout(() => broadcast({ type: "dag.plan_created", taskId, plan: rPlan }), 700);
      setTimeout(() => broadcast({ type: "dag.node_update", taskId, nodeId: `r${round}_step_1`, expertId: "backend-expert", status: "running", outputChunk: "已读取上一轮变更，在其基础上继续...\n" }), 1500);
      setTimeout(() => {
        broadcast({ type: "dag.node_update", taskId, nodeId: `r${round}_step_1`, expertId: "backend-expert", status: "completed", outputChunk: "本轮追加指令已完成。\n" });
        if (task.isolation === "worktree") {
          broadcast({ type: "worktree.committed", taskId, branch: task.branchName, changedFiles: 3, diffStat: "3 files changed", hasChanges: true });
        }
        broadcast({ type: "task.final_answer", taskId, round, status: "completed",
          finalAnswer: DEMO_FINAL_ANSWERS[round % DEMO_FINAL_ANSWERS.length], sourceNodeId: `r${round}_step_1`, timestamp: Date.now() });
        broadcast({ type: "task.finished", taskId, status: "completed" });
        task.status = "completed";
      }, 3000);
      return { taskId, round, status: "accepted", modelChoice, modelName: task.modelName, modelSource: task.modelSource };
    }
    case "task.cancel": {
      const taskId = String(params.taskId ?? "");
      const task = tasks.find((t) => t.id === taskId);
      if (params.inputKey) {
        const key = TaskInputKeySchema.parse(params.inputKey);
        const input = TaskInputSchema.parse(task?.events.at(-1)?.input);
        if (input.requestId !== key.requestId || input.round !== key.round) return { cancelled: false };
      } else if (!task || (task.status !== "running" && task.status !== "queued")) return { cancelled: false };
      if (!task) return { cancelled: false };
      task.status = "cancelled";
      broadcast({ type: "task.finished", taskId, status: "cancelled" });
      return { cancelled: true, taskId };
    }
    case "worktree.diff": {
      const task = tasks.find((t) => t.id === String(params.taskId ?? ""));
      if (!task || task.isolation !== "worktree") throw new Error("该任务未使用工作树隔离");
      return {
        taskId: task.id,
        branch: task.branchName,
        baseRef: task.baseRef,
        worktreePath: task.worktreePath,
        state: task.worktreeState ?? "active",
        changedFiles: 2,
        diffStat: "src/lib/api.ts | 6 +++++-\nsrc/lib/api.test.ts | 42 ++++++++++",
        diff: DIFF_SAMPLE
      };
    }
    case "worktree.apply": {
      const task = tasks.find((t) => t.id === String(params.taskId ?? ""));
      if (!task || task.isolation !== "worktree") throw new Error("该任务未使用工作树隔离");
      if (task.worktreeState === "applied") throw new Error("变更已应用过，请勿重复操作");
      if (task.worktreeState === "discarded") throw new Error("工作树已丢弃，无可应用变更");
      task.worktreeState = "applied";
      broadcast({ type: "worktree.applied", taskId: task.id, branch: task.branchName, changedFiles: 2 });
      return { applied: true, changedFiles: 2, message: "已把 2 个文件的变更暂存到本地工作区（未提交），请审查后自行 commit" };
    }
    case "worktree.discard": {
      const task = tasks.find((t) => t.id === String(params.taskId ?? ""));
      if (!task || task.isolation !== "worktree") throw new Error("该任务未使用工作树隔离");
      task.worktreeState = "discarded";
      broadcast({ type: "worktree.discarded", taskId: task.id, branch: task.branchName });
      return { discarded: true };
    }
    case "collab.status":
    case "collab.branches":
    case "collab.plan":
    case "git.commitMessage":
    case "git.commitExecute":
    case "git.mergeExecute":
    case "git.pushExecute":
    case "git.approvalCancel":
    case "git.prDraft":
    case "git.prCreate":
    case "git.pushPlan":
    case "git.mergePlan":
    case "git.reviewTargets":
    case "git.status":
    case "git.changes":
    case "git.fileDiff":
    case "git.stage":
    case "git.unstage":
    case "git.discard":
    case "git.prStatus":
    case "worktree.fileDiff": return mockReview(method, params);
    case "project.activity": {
      const path = params.projectPath;
      const rows = [
        ...tasks.filter(t => !t.archivedAt && t.workspacePath === path).map(t => ({
          kind: "task", id: t.id, title: t.title || deriveConversationTitle(t.prompt), updatedAt: t.updatedAt, status: t.status, groupId: null, botId: null
        })),
        ...chatSessions.filter(s => !s.archivedAt && s.projectPath === path).map(s => ({
          kind: "chat", id: s.id, title: s.title, updatedAt: s.updatedAt, botId: s.botId ?? null
        })),
        ...groups.filter(g => g.projectPath === path).map(g => ({
          kind: "group", id: g.id, title: g.name, updatedAt: g.updatedAt, groupId: g.id
        }))
      ].filter(item => !params.kind || item.kind === params.kind);
      return { items: rows.sort((a, b) => b.updatedAt - a.updatedAt) };
    }
    case "project.guidance.get":
    case "project.guidance.update": {
      const projectPath = String(params.projectPath ?? "");
      if (!projects.some(p => p.path === projectPath)) throw new Error("请选择已登记的本机项目");
      let status = projectGuidance.get(projectPath) ?? { enabled: false, revision: "0".repeat(64) };
      if (method === "project.guidance.update") {
        if (params.revision !== status.revision || (params.enabled && !params.confirmed)) throw new Error("项目已变化");
        status = { enabled: params.enabled === true, revision: Date.now().toString().padStart(64, "0") };
        projectGuidance.set(projectPath, status);
      }
      return { projectPath, ...status, ...(status.enabled ? { root: projectPath } : {}),
        files: status.enabled ? [{ path: "AGENTS.md", bytes: 120 }] : [] };
    }
    case "project.conversations.export":
    case "project.conversations.preview":
    case "project.conversations.import":
    case "project.conversations.list":
    case "project.conversations.read":
    case "project.conversations.delete": {
      const projectPath = String(params.projectPath ?? "");
      const project = projects.find(item => item.path === projectPath);
      if (!project) throw new Error("目标项目未登记或已移除");
      const copies = projectArchiveCopies.get(projectPath) ?? [];
      if (method === "project.conversations.list") {
        const before = Number(params.before ?? Number.MAX_SAFE_INTEGER);
        return copies.filter(item => item.cursor < before).sort((a, b) => b.cursor - a.cursor)
          .slice(0, Number(params.limit ?? 100)).map(({ messages: _, ...item }) => item);
      }
      if (method === "project.conversations.read") {
        const item = copies.find(item => item.id === params.id);
        if (!item) throw new Error("此项目不存在该对话快照");
        return item;
      }
      if (method === "project.conversations.delete") {
        projectArchiveCopies.set(projectPath, copies.filter(item => item.id !== params.id));
        return { deleted: copies.some(item => item.id === params.id) };
      }
      if (method === "project.conversations.export") {
        const archive: ProjectConversationArchive = {
          format: PROJECT_CONVERSATION_ARCHIVE_FORMAT, version: PROJECT_CONVERSATION_ARCHIVE_VERSION, projectName: project.name, exportedAt: Date.now(),
          conversations: chatSessions.filter(session => session.projectPath === projectPath && !session.id.startsWith("private:"))
            .map(session => ({
              kind: "chat", title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt,
              archived: Boolean(session.archivedAt), messages: chatMessages.filter(message => message.sessionId === session.id)
                .map(message => ({ role: message.role, text: message.content, createdAt: message.createdAt }))
            }))
        };
        return { archive, conversationCount: archive.conversations.length,
          messageCount: archive.conversations.reduce((n, conversation) => n + conversation.messages.length, 0) };
      }
      const archive = params.archive as ProjectConversationArchive;
      if (archive?.format !== PROJECT_CONVERSATION_ARCHIVE_FORMAT || archive.version !== PROJECT_CONVERSATION_ARCHIVE_VERSION
        || !Array.isArray(archive.conversations) || archive.conversations.some(item => !Array.isArray(item.messages))) {
        throw new Error("只支持 Ocira 聊天归档 JSON");
      }
      const key = (item: ProjectConversationArchive["conversations"][number]) =>
        JSON.stringify([item.kind, item.title, item.createdAt, item.updatedAt, Boolean(item.archived), item.messages]);
      const seen = new Set(copies.map(key));
      const additions = archive.conversations.filter(item => {
        const fingerprint = key(item);
        if (seen.has(fingerprint)) return false;
        seen.add(fingerprint);
        return true;
      });
      const summary = { added: additions.length, skipped: archive.conversations.length - additions.length };
      const identity = JSON.stringify(archive);
      if (method === "project.conversations.preview") {
        const confirmationToken = `preview_${Math.random().toString(36).slice(2)}`;
        projectArchivePreviews.set(confirmationToken, { path: projectPath, identity });
        return { ...summary, confirmationToken, projectName: archive.projectName, destinationName: project.name,
          conversationCount: archive.conversations.length,
          messageCount: archive.conversations.reduce((n, conversation) => n + conversation.messages.length, 0) };
      }
      const approval = projectArchivePreviews.get(String(params.confirmationToken ?? ""));
      if (approval?.path !== projectPath || approval.identity !== identity) throw new Error("导入前请重新预览该文件和目标项目");
      projectArchivePreviews.delete(String(params.confirmationToken));
      const imported = additions.map(item => ({
        ...item, id: `snapshot_${++projectArchiveCursor}`, cursor: projectArchiveCursor, importedAt: Date.now(), messageCount: item.messages.length
      }));
      projectArchiveCopies.set(projectPath, [...copies, ...imported]);
      return summary;
    }
    case "project.list":
      return projects;
    case "project.add": {
      const p = String(params.path ?? "").trim();
      if (!p.startsWith("/")) throw new Error(`项目目录不存在或不是文件夹: ${p}`);
      const name = String(params.name ?? "") || p.split("/").pop() || p;
      if (!projects.some((x) => x.path === p)) {
        projects.push({ path: p, name, createdAt: Date.now() });
        broadcast({ type: "project.added", path: p, name });
      }
      return { path: p, name, createdAt: Date.now() };
    }
    case "project.remove": {
      const p = String(params.path ?? "");
      const idx = projects.findIndex((x) => x.path === p);
      if (idx >= 0) projects.splice(idx, 1);
      projectGuidance.delete(p);
      broadcast({ type: "project.removed", path: p });
      return { removed: idx >= 0 };
    }
    case "attachment.upload": {
      const id = `att_mock${Math.random().toString(36).slice(2, 8)}`;
      const data = String(params.data ?? "");
      const mimeType = String(params.mimeType ?? "image/png");
      const info: AttachmentInfo = { id, name: String(params.name ?? "attachment"), mimeType,
        kind: mimeType.startsWith("image/") ? "image" : "document",
        size: Math.floor((data.split(",", 2)[1]?.replace(/=+$/, "").length ?? 0) * 0.75), createdAt: Date.now() };
      attachments.set(id, { ...info, dataUrl: data });
      return info;
    }
    case "attachment.get":
      return mockAttachmentMetadata(params.ids).map((info) => params.metadataOnly ? info : attachments.get(info.id));
    case "task.artifacts": {
      const task = tasks.find((task) => task.id === params.taskId);
      return { artifacts: task?.events.flatMap((e) => e.type === "task.artifact_created" ? [e.artifact] : []) ?? [] };
    }
    case "skills.list":
      return [
        {
          id: "user-agents:frontend-design",
          name: "frontend-design",
          description: "Distinctive, production-grade frontend design guidance.",
          source: "user-agents",
          sourceLabel: "Agents",
          scope: "user",
          filePath: "~/.agents/skills/frontend-design/SKILL.md",
          rootDir: "~/.agents/skills/frontend-design"
        },
        {
          id: "user-claude:code-review",
          name: "code-review",
          description: "Structured code review checklist for correctness and security.",
          source: "user-claude",
          sourceLabel: "Claude",
          scope: "user",
          filePath: "~/.claude/skills/code-review/SKILL.md",
          rootDir: "~/.claude/skills/code-review"
        }
      ];
    case "skills.read":
      return {
        skill: {
          id: String(params.id ?? "user-agents:frontend-design"),
          name: String(params.name ?? "frontend-design"),
          description: "Mock skill",
          source: "user-agents",
          sourceLabel: "Agents",
          scope: "user",
          filePath: "~/.agents/skills/frontend-design/SKILL.md",
          rootDir: "~/.agents/skills/frontend-design"
        },
        content: "# Mock Skill\n\nFollow best practices."
      };
    case "pluginV2.list":
      return {
        conflicts: [],
        plugins: plugins.map(plugin => ({
          ...plugin, manifestId: plugin.id, source: { root: plugin.source },
          manifest: { kinds: ["expert-pack"], permissions: [], metadata: { legacyPluginId: plugin.id } },
          compatibility: { status: "compatible", missingServices: [] },
          runtime: "declarative", status: plugin.enabled ? "enabled" : "disabled", diagnostics: []
        }))
      };
    case "plugin.list":
      return plugins;
    case "plugin.toggle": {
      const plugin = plugins.find((p) => p.id === String(params.pluginId ?? ""));
      if (!plugin) throw new Error(`插件不存在: ${String(params.pluginId ?? "")}`);
      plugin.enabled = Boolean(params.enabled);
      broadcast({ type: "plugin.toggled", pluginId: plugin.id, enabled: plugin.enabled });
      return plugin;
    }
    case "plugin.install": {
      const source = String(params.source ?? "").trim();
      if (!source) throw new Error("安装来源不能为空");
      const id = (source.split("/").pop() || "plugin").replace(/\.zip$/i, "").toLowerCase().replace(/[^a-z0-9-_]+/g, "-");
      const info = { id, name: id, version: "1.0.0", description: "示例技能包（mock）：包含 1 个专家", expertIds: [`${id}-expert`], source, enabled: true, createdAt: Date.now() };
      const idx = plugins.findIndex((p) => p.id === id);
      if (idx >= 0) plugins[idx] = info;
      else plugins.push(info);
      experts.push({ ...experts[0], id: `${id}-expert`, name: `${id} 专家`, description: "来自插件的专家", source: "plugin", builtIn: false, readOnly: true });
      broadcast({ type: "plugin.installed", pluginId: id, name: info.name, expertIds: info.expertIds });
      return info;
    }
    case "plugin.uninstall": {
      const id = String(params.pluginId ?? "");
      const idx = plugins.findIndex((p) => p.id === id);
      if (idx < 0) throw new Error(`插件不存在: ${id}`);
      const [removed] = plugins.splice(idx, 1);
      for (const eid of removed.expertIds) {
        const ei = experts.findIndex((e) => e.id === eid);
        if (ei >= 0) experts.splice(ei, 1);
      }
      broadcast({ type: "plugin.uninstalled", pluginId: id, expertIds: removed.expertIds });
      return { uninstalled: true, expertIds: removed.expertIds };
    }
    case "user.mcp.list": {
      const { sandbox } = resolveEngineSettings(mockSettings);
      const blocker = sandbox.mode === "read-only" ? "read-only" :
        sandbox.mode !== "full-access" && sandbox.networkMode !== "full" ? "offline" : undefined;
      return {
        supportsFigmaSwitch: true, blocker,
        servers: userMcpServers.map(s => ({ ...s })),
        auth: Object.fromEntries(userMcpServers.map(s => [s.id, mockAuthStatus(s.transport === "http" && s.url ? mockAuthKey({ url: s.url }) : mockAuthKey({ serverId: s.id }))])),
        runtime: Object.fromEntries(userMcpServers.filter(s => s.enabled).map(s => [s.id,
          figmaNeedsAuth && s.id === "bmcp_demo_figma"
            ? { state: "error", lastError: "Figma 拒绝了动态 OAuth 注册 (HTTP 403) [mock-private-detail]", updatedAt: now }
            : { state: "connected", toolCount: previewTools(s).length, tools: previewTools(s), updatedAt: s.updatedAt }]))
      };
    }
    case "user.mcp.save": {
      const id = typeof params.id === "string" && params.id ? params.id : `bmcp_${Math.random().toString(36).slice(2, 10)}`;
      const name = String(params.name ?? "").trim();
      if (!name) throw new Error("MCP 服务器名称不能为空");
      const transport: "stdio" | "http" = params.transport === "http" ? "http" : "stdio";
      const record = {
        id,
        name,
        transport,
        command: transport === "stdio" ? String(params.command ?? "") : null,
        args: transport === "stdio" && Array.isArray(params.args) ? params.args.map(String) : [],
        url: transport === "http" ? String(params.url ?? "") : null,
        enabled: params.enabled !== false,
        description: typeof params.description === "string" ? params.description : "",
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      const idx = userMcpServers.findIndex(item => item.id === id || item.name.toLowerCase() === name.toLowerCase());
      if (idx >= 0) userMcpServers[idx] = { ...userMcpServers[idx], ...record, id: userMcpServers[idx].id };
      else userMcpServers.push(record);
      broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      return idx >= 0 ? userMcpServers[idx] : record;
    }
    case "user.mcp.delete": {
      const idx = userMcpServers.findIndex(item => item.id === String(params.id ?? ""));
      if (idx >= 0) {
        userMcpServers.splice(idx, 1);
        broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
        return { deleted: true };
      }
      return { deleted: false };
    }
    case "user.mcp.inspect": {
      const srv = userMcpServers.find(item => item.id === String(params.id ?? ""));
      if (!srv) throw new Error("未找到全局 MCP 服务");
      const tools = previewTools(srv);
      return { count: tools.length, tools };
    }
    case "user.mcp.connect": {
      const rawId = typeof params.id === "string" ? params.id : "";
      const presetId = typeof params.presetId === "string" ? params.presetId : "";
      const preset = findMainstreamMcpById(presetId);
      let srv = userMcpServers.find(item => rawId ? item.id === rawId : (presetId && item.name.toLowerCase() === presetId.toLowerCase()));
      if (params.switchFigma) {
        if (!srv?.enabled || !figmaConnectionKind(srv) || !preset || !figmaConnectionKind(preset) ||
            params.previousUrl !== srv.url || params.previousUpdatedAt !== srv.updatedAt) throw new Error("连接配置已变化");
        if (mcpPreview.has("failSwitch")) throw new Error("HTTP 503 [mock-private-detail]");
        srv.url = preset.url;
        srv.description = preset.descriptionZh;
        srv.updatedAt = Date.now();
      }
      if (!srv && presetId && !rawId) {
        srv = {
          id: `bmcp_${Math.random().toString(36).slice(2, 10)}`,
          name: preset?.name ?? presetId,
          transport: preset?.transport ?? "http",
          command: null,
          args: [],
          url: preset?.url ?? null,
          enabled: true,
          description: "",
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        userMcpServers.push(srv);
      }
      if (!srv) throw new Error("未找到全局 MCP 服务");
      srv.enabled = true;
      if (srv.id === "bmcp_demo_figma") figmaNeedsAuth = false;
      const tools = previewTools(srv);
      broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      return {
        server: srv,
        connected: true,
        count: tools.length,
        tools,
        status: { state: "connected", toolCount: tools.length, tools, updatedAt: Date.now() }
      };
    }
    case "bot.mcp.list": {
      const botId = String(params.botId ?? "");
      const servers = botMcpServersByBot.get(botId) ?? [];
      const botNames = new Set(servers.map(item => item.name.toLowerCase()));
      const shared = userMcpServers
        .filter(item => item.enabled && !botNames.has(item.name.toLowerCase()))
        .map(item => item.name);
      const auth = Object.fromEntries(servers.map(s => [s.id, mockAuthStatus(s.transport === "http" && s.url ? mockAuthKey({ url: s.url }) : mockAuthKey({ serverId: s.id }))]));
      return { botId, servers: [...servers], auth, shared };
    }
    case "bot.mcp.save": {
      const botId = String(params.botId ?? "");
      const list = botMcpServersByBot.get(botId) ?? [];
      const id = typeof params.id === "string" && params.id ? params.id : `bmcp_${Math.random().toString(36).slice(2, 10)}`;
      const name = String(params.name ?? "").trim();
      const transport: "stdio" | "http" = params.transport === "http" ? "http" : "stdio";
      const record = {
        id,
        name,
        transport,
        command: transport === "stdio" ? String(params.command ?? "") : null,
        args: transport === "stdio" && Array.isArray(params.args) ? params.args.map(String) : [],
        url: transport === "http" ? String(params.url ?? "") : null,
        enabled: params.enabled !== false,
        description: typeof params.description === "string" ? params.description : "",
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      const idx = list.findIndex(item => item.id === id || item.name.toLowerCase() === name.toLowerCase());
      if (idx >= 0) list[idx] = { ...list[idx], ...record, id: list[idx].id };
      else list.push(record);
      botMcpServersByBot.set(botId, list);
      broadcast({ type: "bot.updated", botId });
      return idx >= 0 ? list[idx] : record;
    }
    case "bot.mcp.delete": {
      const botId = String(params.botId ?? "");
      const list = botMcpServersByBot.get(botId) ?? [];
      const idx = list.findIndex(item => item.id === String(params.id ?? ""));
      if (idx >= 0) {
        list.splice(idx, 1);
        broadcast({ type: "bot.updated", botId });
        return { deleted: true };
      }
      return { deleted: false };
    }
    case "bot.mcp.inspect": {
      const botId = String(params.botId ?? "");
      const srv = (botMcpServersByBot.get(botId) ?? []).find(item => item.id === String(params.id ?? ""));
      if (!srv) throw new Error("未找到 Bot MCP 服务");
      const tools = /figma/i.test(srv.name)
        ? ["get_design_context", "get_screenshot", "use_figma"]
        : ["query", "create_item"];
      return { count: tools.length, tools };
    }
    case "mcp.auth.status": {
      const key = mockAuthKey(params);
      return { key, status: mockAuthStatus(key) };
    }
    case "mcp.auth.save": {
      const key = mockAuthKey(params);
      const prev = mockAuthStatus(params.replaceHttpAuth ? "" : key);
      const rawBearer = typeof params.bearerToken === "string" ? params.bearerToken.trim() : undefined;
      const envObj = params.env && typeof params.env === "object" ? Object.keys(params.env as Record<string, unknown>) : [];
      const next = {
        ...prev,
        hasBearerToken: rawBearer !== undefined ? Boolean(rawBearer) : prev.hasBearerToken,
        bearerHint: rawBearer ? `••••${rawBearer.slice(-4)}` : prev.bearerHint,
        hasClientId: typeof params.clientId === "string" && params.clientId.trim() ? true : prev.hasClientId,
        envKeys: [...new Set([...prev.envKeys, ...envObj])].sort(),
        updatedAt: Date.now()
      };
      mockMcpAuth.set(key, next);
      broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      return { key, status: next };
    }
    case "mcp.auth.clear": {
      const key = mockAuthKey(params);
      mockMcpAuth.delete(key);
      broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      return { cleared: true, status: mockAuthStatus(key) };
    }
    case "memory.summaries.get":
    case "memory.summaries.set":
    case "memory.summaries.run": {
      const projectPath = String(params.projectPath);
      if (!projects.some(item => item.path === projectPath)) throw new Error("未知项目");
      const memoryEnabled = resolveEngineSettings(mockSettings).personalization.memoryEnabled;
      if (method === "memory.summaries.set") {
        if (params.enabled && memoryEnabled) enabledSummaryProjects.add(projectPath);
        else if (params.enabled === false) {
          enabledSummaryProjects.delete(projectPath);
          if (projectPath === summaryProject) summaryDemo = false;
          for (let i = memoryCandidates.length - 1; i >= 0; i--) {
            const row = memoryCandidates[i];
            if (row.projectPath === projectPath && row.evidence.kind === "session-summary") memoryCandidates.splice(i, 1);
          }
        }
        broadcast({ type: "memory.updated" });
      }
      const selected = projectPath === summaryProject && summaryDemo;
      return { projectPath, enabled: enabledSummaryProjects.has(projectPath), memoryEnabled,
        optedIn: selected ? 3 : 0, idle: selected ? 3 : 0, lastScan: selected ? now : null,
        pending: memoryCandidates.filter(row => row.projectPath === projectPath && row.evidence.kind === "session-summary").length };
    }
    case "memory.candidates.list":
      return memoryCandidates;
    case "memory.v2.review":
    case "memory.candidates.approve":
    case "memory.candidates.reject": {
      if (method === "memory.v2.review" && (!reviewSession || params.sessionId !== reviewSession)) throw new Error("记忆会话已变化");
      const i = memoryCandidates.findIndex(item => item.id === params.candidateId && item.revision === params.expectedRevision);
      if (i < 0) throw new Error("建议已变化");
      if (method === "memory.candidates.reject" || (method === "memory.v2.review" && params.action === "reject")) {
        memoryCandidates.splice(i, 1);
        broadcast({ type: "memory.updated" });
        return { rejected: true };
      }
      const content = typeof params.content === "string" ? params.content.trim() : "";
      const candidate = memoryCandidates[i];
      if (method === "memory.candidates.approve" && (candidate.content.length > 500 || params.content !== candidate.content)) {
        throw new Error("旧版仅支持完整原文且最多 500 个字符");
      }
      if (!content || content.length > 4000) throw new Error("无效的记忆内容");
      const prior = replacementOptions(memories, candidate.projectPath)
        .find(row => row.id === params.supersedesId && row.updatedAt === params.supersedesUpdatedAt);
      if ((params.supersedesId !== undefined || params.supersedesUpdatedAt !== undefined) && !prior) throw new Error("旧记忆已变化");
      const sources = "sourceTaskId" in candidate ? [
        { kind: "task" as const, id: candidate.sourceTaskId, turn: candidate.sourceRound, completedAt: candidate.createdAt }
      ] : candidate.evidence.sources;
      const historicalCheck = candidate.evidence.kind === "verification-command" ? candidate.evidence.check
        : candidate.evidence.insight?.kind === "verification" ? candidate.evidence.insight.check : undefined;
      memoryCandidates.splice(i, 1);
      const entry: ManagedMemory = {
        id: "mem_" + crypto.randomUUID(), scope: "project", projectPath: candidate.projectPath, botId: null,
        provenance: { sources, historicalCheck: content === candidate.content ? historicalCheck : undefined, edited: content !== candidate.content },
        content, source: "manual", sourceTaskId: "sourceTaskId" in candidate ? candidate.sourceTaskId : null,
        pinned: false, createdAt: now, updatedAt: now
      };
      if (prior) prior.provenance = { ...prior.provenance, supersededAt: Date.now(), supersededBy: entry.id };
      memories.push(entry);
      const pair = conflictDemo.get(candidate.id);
      if (pair) pair.saved = entry;
      refreshMockConflict(entry);
      if (prior) refreshMockConflict(prior);
      broadcast({ type: "memory.updated" });
      return entry;
    }
    case "memory.thread.get":
    case "memory.thread.update": {
      const { kind } = params;
      const id = typeof params.id === "string" ? params.id : "";
      const found = kind === "task" ? tasks.some(task => task.id === id) && !groupTaskMap.has(id)
        : kind === "chat" && chatSessions.some(session => session.id === id && !session.archivedAt);
      if (!found) throw new Error("会话不支持本地记忆设置");
      const key = kind + ":" + id;
      const contributionMode = kind === "task" && !botRuns.some(run => run.taskId === id) ? "candidate" : "explicit";
      const current = threadMemory.get(key) ?? { read: true, contribute: contributionMode === "explicit" };
      if (method === "memory.thread.update") {
        if (typeof params.read === "boolean") current.read = params.read;
        if (typeof params.contribute === "boolean") current.contribute = params.contribute;
        threadMemory.set(key, current);
        broadcast({ type: "memory.thread_updated", kind, id });
      }
      const { personalization } = resolveEngineSettings(mockSettings);
      return { kind, id, ...current, contributionMode, effectiveRead: current.read && personalization.memoryEnabled,
        effectiveContribute: current.contribute && personalization.memoryEnabled &&
          (contributionMode === "candidate" || personalization.memoryAutoGenerate) };
    }
    case "memory.v2.policy":
      if (reviewSession && params.op === "get") {
        const { memoryEnabled, memoryAutoGenerate } = resolveEngineSettings(mockSettings).personalization;
        return { sessionId: reviewSession, memoryEnabled, memoryAutoGenerate, revision: 1, projectionState: "in_sync" };
      }
      // The default mock models a legacy desktop without session-bound writes.
      throw new Error("Method not found: memory.v2.policy");
    case "memory.list":
      return memories.filter(memory => !params.projectPath && !params.botId || memory.scope === "global" ||
        memory.scope === "project" && memory.projectPath === params.projectPath ||
        memory.scope === "bot" && memory.botId === params.botId);
    case "memory.add": {
      const content = String(params.content ?? "").trim();
      if (!content) throw new Error("记忆内容不能为空");
      const scope = params.scope === "project" ? "project" : params.scope === "bot" ? "bot" : "global";
      const entry: ManagedMemory = {
        id: `mem_${Math.random().toString(36).slice(2, 8)}`,
        scope: scope as "global" | "project" | "bot",
        projectPath: scope === "project" ? String(params.projectPath ?? "") : null,
        botId: scope === "bot" ? String(params.botId ?? "") : null,
        content,
        source: "manual",
        pinned: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      memories.push(entry);
      broadcast({ type: "memory.updated" });
      return entry;
    }
    case "memory.v2.update":
    case "memory.update": {
      const m = memories.find((x) => x.id === String(params.id ?? ""));
      if (!m || m.provenance?.supersededAt) throw new Error("记忆已替代或不存在");
      if (method === "memory.v2.update" && (!reviewSession || params.sessionId !== reviewSession || params.expectedRevision !== m.updatedAt)) {
        throw new Error("记忆已变化");
      }
      if (typeof params.content === "string") {
        if (!params.content.trim()) throw new Error("记忆内容不能为空");
        if (m.provenance && m.content !== params.content.trim()) m.provenance.edited = true;
        m.content = params.content.trim();
      }
      if (typeof params.pinned === "boolean") m.pinned = params.pinned;
      m.updatedAt = Date.now();
      refreshMockConflict(m);
      broadcast({ type: "memory.updated" });
      return method === "memory.v2.update" ? { id: m.id, revision: m.updatedAt } : { updated: true };
    }
    case "memory.delete": {
      const idx = memories.findIndex((x) => x.id === String(params.id ?? ""));
      if (idx >= 0) {
        const [deleted] = memories.splice(idx, 1);
        refreshMockConflict(deleted);
        for (const old of memories) if (old.provenance && old.provenance.supersededBy === params.id) old.provenance.supersededBy = null;
      }
      broadcast({ type: "memory.updated" });
      return { deleted: idx >= 0 };
    }
    case "agent.runs":
      return chatMessages.flatMap(row => row.sessionId === params.sessionId && row.agentRun ? [row.agentRun] : []);
    case "agent.cancel":
    case "agent.retry":
    case "agent.invoke": {
      // mock.html only. The production UI never generates acknowledgements or results.
      const previous = chatMessages.find(row => row.sessionId === params.sessionId && row.agentRun?.id === params.runId)?.agentRun;
      if (method !== "agent.invoke" && !previous) throw new Error("本会话中没有此任务");
      if (method === "agent.cancel" && previous) {
        if (previous.status === "queued" || previous.status === "running") {
          previous.status = "cancelled";
          previous.updatedAt = Math.max(Date.now(), previous.updatedAt + 1);
          broadcast({ type: "agent.run.updated", run: previous });
        }
        return previous;
      }
      if (previous && !["cancelled", "interrupted", "failed"].includes(previous.status)) throw new Error("无法重试");
      const requestId = String(params.requestId);
      const found = chatMessages.find(row => row.agentRun?.requestId === requestId)?.agentRun;
      if (found) return found;
      const bot = bots.find(item => item.id === (previous?.botId ?? params.botId));
      if (!bot?.enabled) throw new Error("智能体已停用或已删除");
      const prompt = previous?.prompt ?? String(params.prompt ?? "").trim();
      if (!prompt || prompt.length > 16000) throw new Error("无效任务");
      const existing = getMockChatSession(String(params.sessionId ?? ""));
      if (params.sessionId && !existing) throw new Error("会话不存在");
      const project = existing ? existing.projectPath : typeof params.projectPath === "string" ? params.projectPath : null;
      if (bot.projectPath && project !== bot.projectPath) throw new Error("项目不匹配");
      const session = existing ?? createMockChatSession(`智能体任务 · ${new Date().toLocaleTimeString()}`, undefined, project);
      const createdAt = Date.now();
      session.updatedAt = createdAt;
      const run: NamedAgentRun = {
        id: `agent_mock_${crypto.randomUUID()}`, requestId, sessionId: session.id, botId: bot.id, botName: bot.name,
        prompt, status: "queued", createdAt, updatedAt: createdAt, preferredModelId: bot.preferredModelId,
        reasoningEffort: bot.reasoningEffort, retryOf: previous?.id, projectPath: project,
        userMessageId: ++chatMsgSeq, messageId: ++chatMsgSeq
      };
      chatMessages.push(
        { sessionId: session.id, id: run.userMessageId, role: "user", content: prompt, createdAt },
        { sessionId: session.id, id: run.messageId, role: "assistant", content: "模拟智能体任务", agentRun: run, createdAt }
      );
      const role = bot.persona;
      window.setTimeout(() => {
        if (run.status !== "queued") return;
        run.status = "running";
        run.updatedAt = Date.now();
        broadcast({ type: "agent.run.updated", run });
      }, 280);
      window.setTimeout(() => {
        if (run.status !== "running") return;
        run.status = "completed";
        run.updatedAt = Date.now();
        run.result = `模拟结果（没有调用真实模型）· ${role}：${prompt}`;
        broadcast({ type: "agent.run.updated", run });
      }, 3200);
      return run;
    }
    case "chat.sessions":
      return chatSessions
        .filter((s) => (params.archived ? Boolean(s.archivedAt) : !s.archivedAt))
        .filter((s) => !s.id.startsWith("private:") && (params.archived && !params.botId || s.botId === params.botId))
        .map((s) => ({ ...s, messageCount: chatMessages.filter((m) => m.sessionId === s.id).length }))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    case "chat.archiveSession":
    case "chat.restoreSession": {
      const s = chatSessions.find((x) => x.id === String(params.sessionId ?? ""));
      if (!s) throw new Error(`会话不存在: ${String(params.sessionId ?? "")}`);
      s.archivedAt = method === "chat.archiveSession" ? Date.now() : null;
      return { sessionId: s.id, archived: method === "chat.archiveSession", updated: true };
    }
    case "chat.history": {
      const sessionId = String(params.sessionId ?? "");
      const session = chatSessions.find(s => s.id === sessionId);
      if (!session) throw new Error(`会话不存在: ${sessionId}`);
      const waiting = new Set(pendingApprovals().map((approval) => approval.taskId));
      const messages = chatMessages.filter((message) => message.sessionId === sessionId).map(({ taskId, ...message }) => {
        if (!taskId) return message;
        const task = tasks.find((entry) => entry.id === taskId);
        const status = waiting.has(taskId) ? "waiting_approval" : task?.status ?? "unknown";
        const result = status === "completed" ? "演示任务已完成。可打开任务查看变更与执行记录。" : undefined;
        return { ...message, task: { id: taskId, status, result } };
      });
      return { sessionId, messages, projectPath: session.projectPath };
    }
    case "chat.renameSession": {
      const s = chatSessions.find((x) => x.id === String(params.sessionId ?? ""));
      if (!s) throw new Error("会话不存在");
      s.title = String(params.title ?? "").slice(0, 60);
      s.updatedAt = Date.now();
      return { renamed: true };
    }
    case "chat.recallMessage": {
      const session = chatSessions.find(item => item.id === params.sessionId);
      if (!session) throw new Error("会话不存在");
      const bot = bots.find(item => item.id === session.botId);
      if (params.forEdit === true && session.botId &&
        (!bot?.enabled || (session.projectPath && bot.projectPath && session.projectPath !== bot.projectPath))) {
        throw new Error("Bot 已切换所属项目或已停用，原对话未改动");
      }
      const selected = chatMessages.find(item => item.sessionId === session.id && item.id === params.messageId && item.role === "user");
      let deleted = 0;
      if (selected) {
        for (let i = chatMessages.length - 1; i >= 0; --i) {
          const message = chatMessages[i];
          if (message.sessionId === selected.sessionId && message.id >= selected.id) {
            chatMessages.splice(i, 1);
            deleted++;
          }
        }
      }
      return { sessionId: session.id, messageId: params.messageId, deleted };
    }
    case "chat.deleteSession": {
      return { deleted: deleteMockChatSession(String(params.sessionId ?? "")) };
    }
    case "chat.editMessage":
    case "chat.send": {
      const chatId = `chat_mock${Math.random().toString(36).slice(2, 8)}`;
      const botId = typeof params.botId === "string" ? params.botId : undefined;
      const bot = bots.find((entry) => entry.id === botId);
      if (botId && !bot?.enabled) throw new Error("Bot 不存在或已暂停");
      const msgs = (params.messages ?? []) as { role: string; content: unknown }[];
      const last = msgs[msgs.length - 1];
      const textOf = (c: unknown) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n") : "";
      const imagesOf = (c: unknown): string[] => Array.isArray(c) ? c.filter((p: any) => p?.type === "image").map((p: any) => p.image) : [];
      const text = textOf(last?.content);
      const images = imagesOf(last?.content);
      const previous = getMockChatSession(String(params.sessionId ?? ""), botId);
      const requestedProject = typeof params.projectPath === "string" ? params.projectPath : null;
      if (previous?.projectPath && [requestedProject, bot?.projectPath].some(path => path && path !== previous.projectPath)) {
        throw new Error("该会话已绑定其他项目，请新建会话");
      }
      const session = previous ?? createMockChatSession(deriveConversationTitle(text), botId, bot?.projectPath ?? requestedProject);
      const sessionId = session.id;
      const documents = mockAttachmentMetadata(params.attachmentIds);
      const savedUser = { id: ++chatMsgSeq, sessionId, role: "user" as const, content: text,
        images: images.length ? images : undefined, attachments: documents.length ? documents : undefined, createdAt: Date.now() };
      const editing = method === "chat.editMessage";
      const validEdit = () => chatMessages.some(m => m.sessionId === sessionId && m.id === params.messageId && m.role === "user") &&
        chatMessages.filter(m => m.sessionId === sessionId).at(-1)?.id === params.expectedLastId;
      if (editing && !validEdit()) throw new Error("对话已更新");
      if (!editing) chatMessages.push(savedUser);
      const performanceFixture = new URLSearchParams(window.location.search).get("perf") === "1";
      const reply = performanceFixture
        ? "这是可回放的长回复。\n\n".repeat(320) + "流式正文已经完整保存。"
        : documents.length ? `已附上 ${documents.map((file) => file.name).join("、")}。这是演示回复。` : images.length > 0
        ? `我看到了 ${images.length} 张图片。这是一张界面截图：顶部为导航栏，中部是卡片列表，底部有主操作按钮。建议按以下顺序处理：1) 提取配色与间距规格；2) 对照现有组件库实现；3) 补充响应式断点。需要派发工程任务的话，把图片作为附件提交即可。`
        : `${bot ? `我是${bot.name}。` : ""}收到（${text.slice(0, 30)}${text.length > 30 ? "…" : ""}）。这是本机引擎的演示回复。`;
      const ids = { chatId, sessionId, requestId: params.requestId };
      let offset = 0;
      const finish = () => {
        clearInterval(timer);
        chatStops.delete(chatId);
        const savedAssistant = offset ? { id: ++chatMsgSeq, sessionId, role: "assistant" as const, content: reply.slice(0, offset), createdAt: Date.now() } : null;
        if (editing) {
          if (offset < reply.length || !validEdit()) {
            sendTo(socket, { type: "chat.error", ...ids, message: "未完成编辑，已保留原对话" });
            return;
          }
          for (let i = chatMessages.length - 1; i >= 0; --i) {
            if (chatMessages[i].sessionId === sessionId && chatMessages[i].id >= Number(params.messageId)) chatMessages.splice(i, 1);
          }
          chatMessages.push(savedUser);
        }
        if (savedAssistant) chatMessages.push(savedAssistant);
        session.updatedAt = Date.now();
        if (performanceFixture && text === "模拟断线回放") {
          socket.close();
          return;
        }
        sendTo(socket, { type: "chat.done", ...ids, logicalModelId: "claude-sonnet", endpointId: "mock", fellBack: false,
          ...(performanceFixture ? { messageId: savedAssistant?.id, committedTurn: { user: savedUser, assistant: savedAssistant } } : {}) });
      };
      const timer = setInterval(() => {
        const batch = performanceFixture ? 8 : 1;
        for (let index = 0; index < batch && offset < reply.length; index++) {
          sendTo(socket, { type: "chat.delta", ...ids, delta: reply.slice(offset, offset + 6) });
          offset += 6;
        }
        if (offset >= reply.length) finish();
      }, performanceFixture ? 25 : 65);
      chatStops.set(chatId, finish);
      return { chatId, sessionId, status: "accepted" };
    }
    case "chat.cancel": {
      const stop = chatStops.get(String(params.chatId ?? ""));
      stop?.();
      return { cancelled: Boolean(stop) };
    }
    case "bot.list":
      return bots;
    case "bot.syncNow":
    case "bot.syncStatus":
      return { phase: "local", issues: [] };
    case "bot.templates":
      return [];
    case "bot.skills.list":
    case "bot.memory.topics":
      return [];
    case "bot.skills.delete":
    case "bot.memory.topic.delete":
      return { deleted: true };
    case "bot.create": {
      const name = String(params.name ?? "").trim();
      if (!name) throw new Error("机器人名称不能为空");
      const expertId = String(params.expertId ?? "");
      if (expertId && !experts.some((e) => e.id === expertId)) throw new Error(`专家不存在: ${expertId}`);
      const bot: MockBot = {
        id: `bot_mock${Math.random().toString(36).slice(2, 8)}`,
        name,
        avatar: readBotAvatarId(params.avatar) ?? nextBotAvatar(bots),
        expertId,
        persona: String(params.persona ?? ""),
        reasoningEffort: params.reasoningEffort as ReasoningEffort | undefined,
        preferredModelId: params.preferredModelId ? String(params.preferredModelId) : null,
        directory: `~/.myagent/bots/${String(params.name ?? "bot").toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now()}`,
        projectPath: params.projectPath ? String(params.projectPath) : null,
        enabled: params.enabled !== false,
        approvalMode: params.approvalMode === "policy" ? "policy" : "manual",
        createdBy: "owner",
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      bots.push(bot);
      botFiles.set(bot.id, { "SOUL.md": `# SOUL — ${bot.name}\n\n${bot.persona}\n`, "MEMORY.md": "# MEMORY\n" });
      broadcast({ type: "bot.updated", botId: bot.id });
      return bot;
    }
    case "bot.update": {
      const bot = bots.find((b) => b.id === String(params.botId ?? ""));
      if (!bot) throw new Error("机器人不存在");
      if (params.name !== undefined) bot.name = String(params.name);
      if (params.avatar !== undefined) bot.avatar = readBotAvatarId(params.avatar) ?? DEFAULT_BOT_AVATAR;
      if (params.expertId !== undefined) bot.expertId = String(params.expertId);
      if (params.reasoningEffort !== undefined) bot.reasoningEffort = params.reasoningEffort as ReasoningEffort;
      if (params.persona !== undefined) bot.persona = String(params.persona);
      if (params.preferredModelId !== undefined) bot.preferredModelId = params.preferredModelId ? String(params.preferredModelId) : null;
      if (params.projectPath !== undefined) bot.projectPath = params.projectPath ? String(params.projectPath) : null;
      if (params.enabled !== undefined) bot.enabled = params.enabled !== false;
      if (params.approvalMode !== undefined) bot.approvalMode = params.approvalMode === "policy" ? "policy" : "manual";
      bot.updatedAt = Date.now();
      broadcast({ type: "bot.updated", botId: bot.id });
      return bot;
    }
    case "bot.delete": {
      const id = String(params.botId ?? "");
      const idx = bots.findIndex((b) => b.id === id);
      if (idx >= 0) bots.splice(idx, 1);
      for (const session of chatSessions.filter((entry) => entry.botId === id)) deleteMockChatSession(session.id);
      for (const g of groups) g.memberIds = g.memberIds.filter((m) => m !== id);
      broadcast({ type: "bot.updated", botId: id });
      return { deleted: idx >= 0 };
    }
    case "bot.get":
      return bots.find((b) => b.id === String(params.botId ?? "")) ?? null;
    case "bot.files.get": {
      const botId = String(params.botId ?? "");
      const file = params.file === "MEMORY.md" ? "MEMORY.md" : "SOUL.md";
      if (!botFiles.has(botId)) botFiles.set(botId, { "SOUL.md": "# SOUL\n\n描述职责。", "MEMORY.md": "# MEMORY\n" });
      return { botId, file, path: `~/.myagent/bots/${botId}/${file}`, content: botFiles.get(botId)![file], updatedAt: Date.now() };
    }
    case "bot.files.save": {
      const botId = String(params.botId ?? "");
      const file = params.file === "MEMORY.md" ? "MEMORY.md" : "SOUL.md";
      if (!botFiles.has(botId)) botFiles.set(botId, { "SOUL.md": "", "MEMORY.md": "" });
      botFiles.get(botId)![file] = String(params.content ?? "");
      broadcast({ type: "bot.updated", botId });
      return { botId, file, path: `~/.myagent/bots/${botId}/${file}`, content: String(params.content ?? ""), updatedAt: Date.now() };
    }
    case "bot.task.create": {
      const bot = bots.find((entry) => entry.id === params.botId);
      if (!bot?.enabled) throw new Error("Bot 不存在或已暂停");
      const prompt = String(params.prompt ?? "").trim();
      if (!prompt) throw new Error("请输入任务");
      const workspace = String(params.projectPath || bot.projectPath || "");
      if (!workspace) throw new Error("请选择要执行任务的项目");
      const existing = getMockChatSession(String(params.sessionId ?? ""), bot.id);
      const { taskId } = handleRpc("task.start", {
        workspace, prompt, isolation: params.isolation === "worktree" ? "worktree" : "local", attachmentIds: params.attachmentIds
      }, socket) as { taskId: string };
      const session = existing ?? createMockChatSession(deriveConversationTitle(prompt), bot.id);
      recordMockBotTaskChat(bot.id, prompt, taskId, session);
      return { taskId, workerId: `worker_${taskId}`, sessionId: session.id };
    }
    case "bot.automation.list": {
      const botId = params.botId ? String(params.botId) : null;
      return {
        automations: automations.filter((a) => !botId || a.botId === botId),
        webhook: { enabled: true, running: true, host: "127.0.0.1", port: 9537, baseUrl: "http://127.0.0.1:9537", publicBaseUrl: "http://127.0.0.1:9537" }
      };
    }
    case "bot.automation.create": {
      const botId = String(params.botId ?? "");
      const id = `auto_mock_${Math.random().toString(36).slice(2, 8)}`;
      const triggerType = params.triggerType === "schedule" || params.triggerType === "webhook" ? params.triggerType : "manual";
      const token = triggerType === "webhook" ? `mock_${Math.random().toString(36).slice(2)}${Date.now()}` : null;
      const signingKey = triggerType === "webhook" ? `mock_secret_${Math.random().toString(36).slice(2)}` : null;
      const automation: MockAutomation = {
        id, botId, name: String(params.name ?? "新自动化"), prompt: String(params.prompt ?? ""), enabled: params.enabled !== false,
        triggerType, projectPath: params.projectPath ? String(params.projectPath) : null,
        groupId: params.groupId ? String(params.groupId) : null,
        isolation: params.isolation === "worktree" ? "worktree" : "local", schedule: params.schedule ? String(params.schedule) : null,
        timezone: String(params.timezone ?? "Asia/Shanghai"), nextRunAt: triggerType === "schedule" ? Date.now() + 3_600_000 : null,
        lastRunAt: null, lastRunStatus: null, webhookToken: token, webhookFilter: (params.webhookFilter as Record<string, unknown>) ?? {},
        requireSignature: params.requireSignature !== false, createdAt: Date.now(), updatedAt: Date.now()
      };
      automations.push(automation);
      broadcast({ type: "bot.automation.updated", botId, automationId: id });
      return { automation, webhookUrl: token ? `http://127.0.0.1:9537/v1/bots/webhooks/${token}` : "", signingKey: signingKey ?? "" };
    }
    case "bot.automation.update": {
      const automation = automations.find((a) => a.id === String(params.automationId ?? ""));
      if (!automation) throw new Error("自动化不存在");
      for (const key of ["name", "prompt", "schedule", "timezone"] as const) if (params[key] !== undefined) (automation as any)[key] = String(params[key]);
      if (params.enabled !== undefined) automation.enabled = params.enabled !== false;
      if (params.projectPath !== undefined) automation.projectPath = params.projectPath ? String(params.projectPath) : null;
      if (params.groupId !== undefined) automation.groupId = params.groupId ? String(params.groupId) : null;
      if (params.isolation !== undefined) automation.isolation = params.isolation === "worktree" ? "worktree" : "local";
      if (params.webhookFilter !== undefined) automation.webhookFilter = params.webhookFilter as Record<string, unknown>;
      if (params.requireSignature !== undefined) automation.requireSignature = params.requireSignature !== false;
      automation.updatedAt = Date.now();
      broadcast({ type: "bot.automation.updated", botId: automation.botId, automationId: automation.id });
      return automation;
    }
    case "bot.automation.delete": {
      const id = String(params.automationId ?? "");
      const index = automations.findIndex((a) => a.id === id);
      if (index >= 0) automations.splice(index, 1);
      return { deleted: index >= 0 };
    }
    case "bot.automation.runNow": {
      const automation = automations.find((a) => a.id === String(params.automationId ?? ""));
      if (!automation) throw new Error("自动化不存在");
      if (!automation.enabled) throw new Error("自动化已停用");
      const bot = bots.find((entry) => entry.id === automation.botId);
      if (!bot?.enabled) throw new Error("Bot 不存在或已暂停");
      const group = groups.find((entry) => entry.id === automation.groupId);
      if (automation.groupId && !group?.memberIds.includes(bot.id)) throw new Error("Bot 已不在目标群聊中");
      const workspace = group?.projectPath || automation.projectPath || bot.projectPath || projects[0]?.path;
      if (!workspace) throw new Error("请选择要执行任务的项目");
      const prompt = String(params.prompt ?? automation.prompt);
      const { taskId } = handleRpc("task.start", {
        workspace, prompt, isolation: group ? group.isolation : automation.isolation
      }, socket) as { taskId: string };
      const run: MockRun = {
        id: `run_mock_${Date.now()}`, automationId: automation.id, botId: automation.botId, triggerType: "manual",
        status: "running", scheduledKey: null, deliveryId: null, eventName: null, taskId, workerId: `worker_${taskId}`,
        projectPath: workspace, prompt, result: null, error: null,
        createdAt: Date.now(), startedAt: Date.now(), finishedAt: null, updatedAt: Date.now()
      };
      botRuns.unshift(run);
      broadcast({ type: "bot.run.updated", botId: run.botId, runId: run.id, status: run.status });
      if (group) {
        groupTaskMap.set(taskId, { groupId: group.id, botId: bot.id });
        postGroupMessage(group.id, "bot", bot.id, "progress", `自动化：${automation.name}`, taskId, { runId: run.id });
      } else {
        recordMockBotTaskChat(bot.id, prompt, taskId, createMockChatSession(automation.name, bot.id));
      }
      return { run, duplicated: false };
    }
    case "bot.webhook.rotate":
    case "bot.webhook.secret": {
      const automation = automations.find((a) => a.id === String(params.automationId ?? ""));
      if (!automation) throw new Error("自动化不存在");
      if (method === "bot.webhook.rotate") automation.webhookToken = `rotated_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      return { automation, webhookUrl: `http://127.0.0.1:9537/v1/bots/webhooks/${automation.webhookToken}`, signingKey: "mock-signing-key-demo" };
    }
    case "bot.run.list": {
      const botId = params.botId ? String(params.botId) : null;
      const automationId = params.automationId ? String(params.automationId) : null;
      const runs = botRuns.filter((r) => (!botId || r.botId === botId) && (!automationId || r.automationId === automationId));
      return { runs, total: runs.length };
    }
    case "bot.run.get":
      return botRuns.find((r) => r.id === String(params.runId ?? "")) ?? null;
    case "bot.run.cancel": {
      const run = botRuns.find((r) => r.id === String(params.runId ?? ""));
      if (!run) throw new Error("运行不存在");
      if (run.taskId) handleRpc("task.cancel", { taskId: run.taskId }, socket);
      run.status = "cancelled";
      run.finishedAt = Date.now();
      broadcast({ type: "bot.run.updated", botId: run.botId, runId: run.id, status: run.status });
      return run;
    }
    case "bot.run.retry": {
      const old = botRuns.find((r) => r.id === String(params.runId ?? ""));
      if (!old) throw new Error("运行不存在");
      const run: MockRun = { ...old, id: `run_retry_${Date.now()}`, status: "running", createdAt: Date.now(), startedAt: Date.now(), finishedAt: null, result: null, error: null };
      botRuns.unshift(run);
      return run;
    }
    case "group.list":
      return groups.map(mockGroupView);
    case "group.thread.list": {
      const groupId = String(params.groupId ?? "");
      if (!groups.some((g) => g.id === groupId)) throw new Error("群聊不存在");
      return listMockGroupThreads(groupId);
    }
    case "group.thread.create": {
      const groupId = String(params.groupId ?? "");
      if (!groups.some((g) => g.id === groupId)) throw new Error("群聊不存在");
      ensureMockDefaultThread(groupId);
      const t: MockGroupThread = {
        id: `gth_mock${Math.random().toString(36).slice(2, 8)}`,
        groupId,
        title: String(params.title ?? "").trim().slice(0, 60) || "新对话",
        isDefault: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      groupThreads.push(t);
      broadcast({ type: "group.thread.updated", groupId, threadId: t.id });
      return { ...t, messageCount: 0 };
    }
    case "group.thread.rename": {
      const groupId = String(params.groupId ?? "");
      const threadId = String(params.threadId ?? "");
      const title = String(params.title ?? "").trim().slice(0, 60);
      if (!title) throw new Error("对话标题不能为空");
      const t = groupThreads.find((x) => x.groupId === groupId && x.id === threadId);
      if (!t) throw new Error("群对话不存在");
      t.title = title;
      t.updatedAt = Date.now();
      broadcast({ type: "group.thread.updated", groupId, threadId });
      return { renamed: true, thread: listMockGroupThreads(groupId).find((x) => x.id === threadId)! };
    }
    case "group.thread.delete": {
      const groupId = String(params.groupId ?? "");
      const threadId = String(params.threadId ?? "");
      const idx = groupThreads.findIndex((x) => x.groupId === groupId && x.id === threadId);
      if (idx < 0) return { deleted: false };
      if (groupThreads[idx]!.isDefault) throw new Error("默认主对话不能删除");
      groupThreads.splice(idx, 1);
      for (let i = groupMessages.length - 1; i >= 0; i--) {
        if (groupMessages[i].groupId === groupId && groupMessages[i].threadId === threadId) groupMessages.splice(i, 1);
      }
      broadcast({ type: "group.thread.updated", groupId, threadId });
      return { deleted: true };
    }
    case "group.create": {
      const name = String(params.name ?? "").trim();
      if (!name) throw new Error("群聊名称不能为空");
      const rawPaths = Array.isArray(params.projectPaths)
        ? params.projectPaths.map((item) => String(item ?? "").trim()).filter(Boolean)
        : [];
      const primary = String(params.projectPath ?? "").trim();
      if (primary && !rawPaths.includes(primary)) rawPaths.unshift(primary);
      const uniquePaths = Array.from(new Set(rawPaths));
      if (uniquePaths.length === 0) throw new Error("请至少选择一个关联项目");
      for (const dir of uniquePaths) {
        if (!dir.startsWith("/")) throw new Error(`项目目录不存在或不是文件夹: ${dir}`);
        if (!projects.some((p) => p.path === dir)) {
          const pName = dir.split("/").pop() || dir;
          projects.push({ path: dir, name: pName, createdAt: Date.now() });
          broadcast({ type: "project.added", path: dir, name: pName });
        }
      }
      const g: MockGroup = {
        id: `grp_mock${Math.random().toString(36).slice(2, 8)}`,
        name,
        projectPath: uniquePaths[0]!,
        projectPaths: uniquePaths,
        isolation: params.isolation === "worktree" ? "worktree" : "local",
        memberIds: Array.isArray(params.memberIds) ? params.memberIds.map(String).filter((id) => bots.some((b) => b.id === id)) : [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      groups.push(g);
      ensureMockDefaultThread(g.id);
      broadcast({ type: "group.updated", groupId: g.id });
      return mockGroupView(g);
    }
    case "group.updateProjects": {
      const g = groups.find((x) => x.id === String(params.groupId ?? ""));
      if (!g) throw new Error("群聊不存在");
      const rawPaths = Array.isArray(params.projectPaths)
        ? params.projectPaths.map((item) => String(item ?? "").trim()).filter(Boolean)
        : [];
      const primary = String(params.projectPath ?? "").trim();
      if (primary && !rawPaths.includes(primary)) rawPaths.unshift(primary);
      const uniquePaths = Array.from(new Set(rawPaths));
      if (uniquePaths.length === 0) throw new Error("请至少选择一个关联项目");
      for (const dir of uniquePaths) {
        if (!dir.startsWith("/")) throw new Error(`项目目录不存在或不是文件夹: ${dir}`);
        if (!projects.some((p) => p.path === dir)) {
          const pName = dir.split("/").pop() || dir;
          projects.push({ path: dir, name: pName, createdAt: Date.now() });
          broadcast({ type: "project.added", path: dir, name: pName });
        }
      }
      g.projectPath = uniquePaths[0]!;
      g.projectPaths = uniquePaths;
      g.updatedAt = Date.now();
      broadcast({ type: "group.updated", groupId: g.id });
      return { ...g };
    }
    case "group.updateIsolation": {
      const g = groups.find((x) => x.id === String(params.groupId ?? ""));
      if (!g) throw new Error("群聊不存在");
      const isolation = params.isolation === "worktree" ? "worktree" : params.isolation === "local" ? "local" : null;
      if (!isolation) throw new Error("执行位置仅支持 local 或 worktree");
      g.isolation = isolation;
      g.updatedAt = Date.now();
      broadcast({ type: "group.updated", groupId: g.id });
      return mockGroupView(g);
    }
    case "group.rename": {
      const g = groups.find((x) => x.id === String(params.groupId ?? ""));
      if (!g) throw new Error("群聊不存在");
      g.name = String(params.name ?? "");
      broadcast({ type: "group.updated", groupId: g.id });
      return { renamed: true };
    }
    case "group.delete": {
      const id = String(params.groupId ?? "");
      const idx = groups.findIndex((x) => x.id === id);
      if (idx >= 0) groups.splice(idx, 1);
      handoffSheets.delete(id);
      for (let i = groupMessages.length - 1; i >= 0; i--) if (groupMessages[i].groupId === id) groupMessages.splice(i, 1);
      broadcast({ type: "group.updated", groupId: id });
      return { deleted: idx >= 0 };
    }
    case "group.addMember": {
      const g = groups.find((x) => x.id === String(params.groupId ?? ""));
      const botId = String(params.botId ?? "");
      if (!g || !bots.some((b) => b.id === botId)) throw new Error("群聊或机器人不存在");
      if (!g.memberIds.includes(botId)) g.memberIds.push(botId);
      broadcast({ type: "group.updated", groupId: g.id });
      return { added: true };
    }
    case "group.removeMember": {
      const g = groups.find((x) => x.id === String(params.groupId ?? ""));
      if (!g) throw new Error("群聊不存在");
      g.memberIds = g.memberIds.filter((m) => m !== String(params.botId ?? ""));
      broadcast({ type: "group.updated", groupId: g.id });
      return { removed: true };
    }
    case "group.handoff.read":
    case "group.handoff.edit": {
      const groupId = String(params.groupId);
      if (!groups.some(g => g.id === groupId)) throw new Error("群聊不存在");
      const sheet = handoffSheets.get(groupId) ?? { groupId, revision: 0, entries: [], sources: [], receipts: [] };
      const visible = groupMessages.filter(m => m.groupId === groupId && m.sender !== "system" && !m.meta?.incomplete && (m.kind === "result" || m.kind === "text"));
      if (method === "group.handoff.edit") {
        const edit = GroupHandoffEditSchema.parse(params);
        if (edit.revision !== sheet.revision) throw new Error("群交接已更新，请刷新后核对再保存");
        if (edit.action === "save" && edit.entry.sourceMessageId && !visible.some(m => m.id === edit.entry.sourceMessageId)) {
          throw new Error("来源必须是本群公开消息");
        }
        sheet.entries = sheet.entries.filter(e => e.id !== edit.id);
        if (edit.action === "save") sheet.entries.push({ ...edit.entry, id: edit.id ?? crypto.randomUUID(), updatedAt: Date.now() });
        sheet.revision++;
      }
      const rows = visible.map(m => ({ messageId: m.id, taskId: m.taskId, botId: m.botId, createdAt: m.createdAt,
        text: String(m.meta?.result || m.content), status: String(m.meta?.status || "") }));
      sheet.sources = rows.filter(r => sheet.entries.some(e => e.sourceMessageId === r.messageId));
      sheet.receipts = rows.filter(r => r.taskId).slice(-3).reverse();
      handoffSheets.set(groupId, sheet);
      return sheet;
    }
    case "group.messages": {
      const groupId = String(params.groupId ?? "");
      if (!groups.some((g) => g.id === groupId)) throw new Error("群聊不存在");
      const threadId = typeof params.threadId === "string" && params.threadId.trim()
        ? params.threadId.trim()
        : ensureMockDefaultThread(groupId).id;
      return { groupId, threadId, messages: groupMessages.filter((m) => m.groupId === groupId && m.threadId === threadId) };
    }
    case "worker.list":
    case "run.list":
      return [];
    case "group.botChat.open": {
      const group = groups.find((item) => item.id === String(params.groupId ?? ""));
      const botId = String(params.botId ?? "");
      if (!group?.memberIds.includes(botId)) throw new Error("该 Bot 不在这个群聊中");
      const sessionId = `private:${group.id}:${botId}`;
      if (!chatSessions.some((item) => item.id === sessionId)) {
        chatSessions.push({ id: sessionId, botId, projectPath: null, title: "群内单聊", createdAt: Date.now(), updatedAt: Date.now() });
      }
      return { sessionId };
    }
    case "group.members":
      return mockMemberStatuses(String(params.groupId ?? ""));
    case "group.gate.list":
      return { groupId: String(params.groupId ?? ""), gates: [] };
    case "group.board.list":
      return boardTasks.filter((t) => t.groupId === String(params.groupId ?? ""));
    case "group.board.create": {
      const groupId = String(params.groupId ?? "");
      if (!groups.some((g) => g.id === groupId)) throw new Error("群聊不存在");
      const items = (Array.isArray(params.tasks) ? params.tasks : [params]) as Record<string, unknown>[];
      const created = items.map((item) => {
        const prerequisiteId = item.prerequisiteId ? String(item.prerequisiteId) : undefined;
        const assigneeBotId = item.assigneeBotId ? String(item.assigneeBotId) : undefined;
        const prior = boardTasks.find(task => task.groupId === groupId && task.id === prerequisiteId);
        if (prerequisiteId && (!prior || ["failed", "cancelled"].includes(prior.status))) throw new Error("前置任务不可用");
        const task: MockBoardTask = {
          prerequisiteId, assigneeBotId,
          id: `bt_mock${Math.random().toString(36).slice(2, 8)}`,
          groupId,
          title: String(item.title ?? "").trim(),
          instruction: String(item.instruction ?? "").trim(),
          publisher: "user",
          status: prior && prior.status !== "completed" ? "waiting_dependency" : "open",
          claimedByBotId: null,
          taskId: null,
          progress: [],
          output: null,
          error: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          completedAt: null
        };
        if (!task.title || !task.instruction) throw new Error("任务标题与指令不能为空");
        boardTasks.push(task);
        postGroupMessage(groupId, "system", null, "board", `发布了任务：${task.title}`, null, {
          boardTaskId: task.id,
          boardAction: "published",
          boardTitle: task.title
        });
        emitBoard(task);
        return task;
      });
      return { tasks: created };
    }
    case "group.board.cancel": {
      const task = boardTasks.find((t) => t.id === String(params.boardTaskId ?? ""));
      if (!task) throw new Error("任务不存在");
      if (task.status === "open" || task.status === "waiting_dependency" || task.status === "claimed") {
        task.status = "cancelled";
        task.error = "用户取消";
        task.completedAt = Date.now();
        task.updatedAt = Date.now();
        postGroupMessage(task.groupId, "system", null, "board", `任务已取消：${task.title}`, null, {
          boardTaskId: task.id,
          boardAction: "cancelled",
          boardTitle: task.title
        });
        emitBoard(task);
      }
      return { cancelled: true, task };
    }
    case "group.board.delete": {
      const index = boardTasks.findIndex((t) => t.id === String(params.boardTaskId ?? ""));
      if (index < 0) throw new Error("任务不存在");
      const [removed] = boardTasks.splice(index, 1);
      return { deleted: true, groupId: removed.groupId, boardTaskId: removed.id };
    }
    case "group.changeMessage": {
      const groupId = String(params.groupId);
      const origin = groupMessages.find(m => m.groupId === groupId && m.id === params.messageId);
      if (!origin || origin.meta?.editState !== "discussion" || origin.meta.revision !== params.revision) throw new Error("消息已更新");
      const recall = params.action === "recall";
      const messages = groupMessages.filter(m => m.groupId === groupId && (m === origin || m.meta?.replyToId === origin.id)).map(m => {
        const revision = Number(m.meta?.revision ?? 1) + 1;
        return m === origin && !recall ? { ...m, content: String(params.content), meta: { ...m.meta, revision, editedAt: Date.now() } }
          : { ...m, content: "", meta: { revision, editState: m === origin ? "recalled" : "superseded" } };
      });
      for (const m of messages) groupMessages[groupMessages.findIndex(row => row.id === m.id)] = m;
      broadcast({ type: "group.messagesChanged", groupId, messages });
      return { groupId, messages };
    }
    case "group.share":
    case "group.send": {
      const groupId = String(params.groupId ?? "");
      const g = groups.find((x) => x.id === groupId);
      if (!g) throw new Error("群聊不存在");
      const content = String(params.content ?? "").trim();
      if (!content) throw new Error("消息内容不能为空");
      const members = g.memberIds.map((id) => bots.find((b) => b.id === id)).filter((b): b is MockBot => Boolean(b));
      if (members.length === 0) throw new Error("群内还没有机器人，请先添加成员");
      const mode = params.mode === "task" || params.mode === "board" ? params.mode : "chat";
      const threadId = typeof params.threadId === "string" && params.threadId.trim()
        ? params.threadId.trim()
        : ensureMockDefaultThread(groupId).id;
      const replyBotId = groupMessages.find((m) => m.groupId === groupId && m.threadId === threadId && m.id === params.replyToId)?.botId ?? undefined;
      const targets = routeGroupTargets(members, content, mode, {
        replyBotId,
        boardItems: boardTasks.filter(t => t.groupId === groupId),
        boardSlots: boardTasks.filter((t) => t.groupId === groupId && t.status === "open").length
      });
      if (!targets.length) throw new Error("这条消息的 Bot 已暂停，请先启用");
      const userMsg = postGroupMessage(groupId, "user", null, "text", content, null, {
        mode, revision: 1, editState: mode === "chat" ? "discussion" : "protected", intent: mode === "chat" ? "discussion" : "direct"
      }, threadId);
      const threadObj = groupThreads.find((t) => t.groupId === groupId && t.id === threadId);
      if (threadObj && !threadObj.isDefault && threadObj.title === "新对话") {
        threadObj.title = content.slice(0, 32) || "新对话";
        broadcast({ type: "group.thread.updated", groupId, threadId });
      }
      const dispatches: { botId: string; botName: string; taskId: string; status: string }[] = [];
      if ((params.mode ?? "chat") === "chat") {
        // 并发讨论：每个目标 Bot 并发流式回复，最终消息用 replyToId 指回用户消息，供分屏归组
        const angles = ["交互与可访问性", "视觉与设计变量", "接口与错误处理", "测试与边界用例"];
        for (const bot of targets) emitMemberStatus(groupId, bot.id, null, "running");
        targets.forEach((bot, i) => {
          const streamId = `gstream_${Math.random().toString(36).slice(2, 8)}`;
          const angle = angles[i % angles.length];
          const startedAt = Date.now();
          const summary = `从「${angle}」检查登录流程，重点关注校验时机和错误反馈。`;
          const reply = `**${bot.name} · ${angle}**\n\n- 登录页当前的输入校验只在提交时触发，建议前移到 blur。\n- 错误提示固定在字段下方，避免布局抖动。\n- 需要覆盖空密码、超长输入与接口 401 回跳。`;
          setTimeout(() => broadcast({ type: "group.chat_stream", groupId, threadId, botId: bot.id, streamId, replyToId: userMsg.id, phase: "start" }), 120 + i * 100);
          setTimeout(() => broadcast({ type: "group.chat_stream", groupId, threadId, botId: bot.id, streamId, replyToId: userMsg.id, phase: "thinking", active: true, modelId: "glm-4-flash" }), 450 + i * 100);
          setTimeout(() => broadcast({ type: "group.chat_stream", groupId, threadId, botId: bot.id, streamId, replyToId: userMsg.id, phase: "summary", summary }), 700 + i * 100);
          // 输入含「模拟失败」时让第二位 Bot 失败，便于验证失败格子与自动收起
          if (content.includes("模拟失败") && i === 1) {
            setTimeout(() => {
              const error = "模型通道临时不可用，请稍后重试";
              broadcast({ type: "group.chat_stream", groupId, threadId, botId: bot.id, streamId, replyToId: userMsg.id, phase: "error", error });
              postGroupMessage(groupId, "system", bot.id, "text", `${bot.name} 回复失败：${error}`, null, {
                error,
                mode: "chat",
                replyToId: userMsg.id
              }, threadId);
              emitMemberStatus(groupId, bot.id, null, "failed");
            }, 1100 + i * 100);
            return;
          }
          [0, 40, 90].map((from, ci) => {
            const to = [40, 90, undefined][ci];
            const chunk = reply.slice(from, to);
            setTimeout(() => broadcast({ type: "group.chat_stream", groupId, threadId, botId: bot.id, streamId, replyToId: userMsg.id, phase: "delta", delta: chunk, modelId: "glm-4-flash" }), 800 + i * 100 + ci * 220);
          });
          setTimeout(() => {
            const msg = postGroupMessage(groupId, "bot", bot.id, "text", reply, null, {
              mode: "chat",
              modelId: "glm-4-flash",
              replyToId: userMsg.id,
              replyProgress: { summary, startedAt, firstTextAt: startedAt + 800 + i * 100, finishedAt: Date.now() },
              thinkingDurationMs: 250
            }, threadId);
            broadcast({ type: "group.chat_stream", groupId, threadId, botId: bot.id, streamId, replyToId: userMsg.id, phase: "done", modelId: "glm-4-flash", message: msg });
            emitMemberStatus(groupId, bot.id, null, "completed");
          }, 1600 + i * 120);
        });
        return {
          groupId,
          threadId,
          messageId: userMsg.id,
          mode: "chat",
          dispatches: targets.map((bot) => ({ botId: bot.id, botName: bot.name, workerId: "", taskId: "", status: "running" }))
        };
      }
      if (params.mode === "board") {
        // 任务板模式：每个目标 Bot 各自认领一条任务，并在群里汇报进展与产出
        const open = boardTasks.filter((t) => t.groupId === groupId && t.status === "open");
        if (open.length === 0) throw new Error("任务板还没有任务，请先在任务板发布任务");
        targets.forEach((bot, i) => {
          const boardTask = open.find(task => task.assigneeBotId === bot.id) ?? open.find(task => !task.assigneeBotId);
          if (!boardTask) return;
          open.splice(open.indexOf(boardTask), 1);
          const taskId = `task_mock${Math.random().toString(36).slice(2, 8)}`;
          boardTask.status = "claimed";
          boardTask.claimedByBotId = bot.id;
          boardTask.taskId = taskId;
          boardTask.updatedAt = Date.now();
          postGroupMessage(groupId, "bot", bot.id, "board", `${bot.name} 认领了任务：${boardTask.title}`, taskId, {
            boardTaskId: boardTask.id,
            boardAction: "claimed",
            boardTitle: boardTask.title
          });
          emitBoard(boardTask);
          dispatches.push({ botId: bot.id, botName: bot.name, taskId, status: "accepted" });
          setTimeout(() => {
            if (boardTask.status !== "claimed") return;
            const entry = { phase: "核心实现", summary: `已完成「${boardTask.title}」的主要改动`, percent: 60, timestamp: Date.now() };
            boardTask.progress = [...boardTask.progress, entry];
            boardTask.updatedAt = Date.now();
            postGroupMessage(groupId, "bot", bot.id, "board", `【${entry.phase}】${entry.summary}`, taskId, {
              boardTaskId: boardTask.id,
              boardAction: "progress",
              boardTitle: boardTask.title,
              phase: entry.phase,
              percent: entry.percent
            });
            emitBoard(boardTask);
          }, 900 + i * 300);
          setTimeout(() => {
            if (boardTask.status !== "claimed") return;
            boardTask.status = "completed";
            boardTask.output = `已完成「${boardTask.title}」，自测通过。`;
            boardTask.completedAt = Date.now();
            boardTask.updatedAt = Date.now();
            postGroupMessage(groupId, "bot", bot.id, "board", `完成任务：${boardTask.title}`, taskId, {
              boardTaskId: boardTask.id,
              boardAction: "completed",
              boardTitle: boardTask.title,
              result: boardTask.output
            });
            emitBoard(boardTask);
          }, 2200 + i * 300);
        });
        return { groupId, threadId, messageId: userMsg.id, mode: "board", dispatches };
      }
      targets.forEach((bot, i) => {
        const taskId = `task_mock${Math.random().toString(36).slice(2, 8)}`;
        const task: MockTask = {
          id: taskId,
          prompt: content,
          workspacePath: g.projectPath,
          status: "running",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          events: [],
          isolation: g.isolation,
          branchName: g.isolation === "worktree" ? `myagent/${taskId}` : null,
          worktreePath: g.isolation === "worktree" ? `${g.projectPath}/.git/myagent-worktrees/${taskId}` : null,
          baseRef: g.isolation === "worktree" ? "a1b2c3d4e5f6" : null,
          worktreeState: g.isolation === "worktree" ? "active" : null,
          round: 1
        };
        tasks.unshift(task);
        groupTaskMap.set(taskId, { groupId, botId: bot.id, threadId });
        dispatches.push({ botId: bot.id, botName: bot.name, taskId, status: "accepted" });
        setTimeout(() => broadcast({ type: "task.started", taskId }), 200 + i * 150);
        if (g.isolation === "worktree") {
          setTimeout(() => broadcast({ type: "worktree.created", taskId, worktreePath: task.worktreePath, branch: task.branchName, baseRef: task.baseRef }), 350 + i * 150);
        }
        setTimeout(() => broadcast({ type: "dag.node_update", taskId, nodeId: "step_1", expertId: bot.expertId, title: `${bot.name}：分析群指令并开工`, status: "running", outputChunk: "读取群上下文与项目结构...\n" }), 1000 + i * 200);
        setTimeout(() => broadcast({ type: "dag.node_update", taskId, nodeId: "step_1", expertId: bot.expertId, title: `${bot.name}：分析群指令并开工`, status: "completed", outputChunk: "方案已产出。\n" }), 2000 + i * 250);
        if (i === 0) {
          // 首个机器人触发审批卡片，演示群内人工卡点
          setTimeout(() => broadcast({
            type: "approval.required",
            taskId,
            canAlwaysAllow: true,
            approvalId: `app_${taskId.slice(-6)}`,
            riskLevel: "high",
            actionType: "pty.execCommand",
            summary: `${bot.name} 请求执行非只读命令：pnpm install`,
            payload: { command: "pnpm install" }
          }), 2600);
        } else {
          setTimeout(() => {
            if (g.isolation === "worktree") broadcast({ type: "worktree.committed", taskId, branch: task.branchName, changedFiles: 2, diffStat: "2 files changed", hasChanges: true });
            broadcast({ type: "task.finished", taskId, status: "completed" });
            task.status = "completed";
          }, 3200 + i * 250);
        }
      });
      postGroupMessage(groupId, "system", null, "text", `已创建 ${dispatches.length} 个群聊并发任务会话`, null, {
        taskSessionBatch: true,
        mode: params.mode ?? "task",
        prompt: content,
        replyToId: userMsg.id,
        dispatches
      });
      return { groupId, messageId: userMsg.id, dispatches };
    }
    case "fs.list": {
      const dir = String(params.path ?? "");
      if (!mockFs.has(dir) || !mockFs.get(dir)!.dir) throw new Error(`不是目录: ${dir}`);
      const entries = [...mockFs.entries()]
        .filter(([p]) => p !== dir && p.slice(0, p.lastIndexOf("/")) === dir)
        .filter(([p]) => params.showHidden || !p.slice(p.lastIndexOf("/") + 1).startsWith("."))
        .map(([p, v]) => ({ name: p.slice(p.lastIndexOf("/") + 1), path: p, isDir: v.dir, size: v.content.length, mtime: v.mtime }))
        .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
      return entries;
    }
    case "fs.readBatch":
      return FsReadBatchParamsSchema.parse(params).paths.map(path => {
        try { return handleRpc("fs.read", { path }, socket); }
        catch (error) { return { path, error: String(error) }; }
      });
    case "fs.read": {
      const p = String(params.path ?? "");
      const e = mockFs.get(p);
      if (!e) throw new Error(`文件不存在: ${p}`);
      if (e.dir) throw new Error(`是目录而非文件: ${p}`);
      const binary = e.content.includes("\u0000");
      return { path: p, content: binary ? "" : e.content, size: e.content.length, mtime: e.mtime, truncated: false, binary };
    }
    case "fs.write": {
      const p = String(params.path ?? "");
      const parent = p.slice(0, p.lastIndexOf("/"));
      if (!mockFs.has(parent)) {
        if (!params.createParents) throw new Error(`父目录不存在: ${parent}`);
        mockFs.set(parent, { dir: true, content: "", mtime: Date.now() });
      }
      mockFs.set(p, { dir: false, content: String(params.content ?? ""), mtime: Date.now() });
      broadcast({ type: "fs.changed", path: p, kind: "write" });
      return { path: p, bytes: String(params.content ?? "").length, mtime: Date.now() };
    }
    case "fs.create": {
      const p = String(params.path ?? "");
      if (mockFs.has(p)) throw new Error(`已存在: ${p}`);
      const parent = p.slice(0, p.lastIndexOf("/"));
      if (!mockFs.has(parent)) throw new Error(`父目录不存在: ${parent}`);
      mockFs.set(p, { dir: params.kind === "dir", content: "", mtime: Date.now() });
      broadcast({ type: "fs.changed", path: p, kind: "create" });
      const e = mockFs.get(p)!;
      return { name: p.slice(p.lastIndexOf("/") + 1), path: p, isDir: e.dir, size: 0, mtime: e.mtime };
    }
    case "fs.rename": {
      const p = String(params.path ?? "");
      const to = String(params.newPath ?? "");
      if (!mockFs.has(p)) throw new Error(`不存在: ${p}`);
      if (mockFs.has(to)) throw new Error(`目标已存在: ${to}`);
      const moved: [string, { dir: boolean; content: string; mtime: number }][] = [];
      for (const [k, v] of mockFs.entries()) {
        if (k === p || k.startsWith(p + "/")) moved.push([to + k.slice(p.length), v]);
      }
      for (const [k] of moved) mockFs.delete(k === to ? p : p + k.slice(to.length));
      for (const [k, v] of moved) mockFs.set(k, v);
      broadcast({ type: "fs.changed", path: p, kind: "rename" });
      return { path: p, newPath: to };
    }
    case "fs.delete": {
      const p = String(params.path ?? "");
      const e = mockFs.get(p);
      if (!e) throw new Error(`不存在: ${p}`);
      const kids = [...mockFs.keys()].filter((k) => k.startsWith(p + "/"));
      if (e.dir && kids.length > 0 && !params.recursive) throw new Error("目录非空：需显式 recursive 才能递归删除");
      mockFs.delete(p);
      for (const k of kids) mockFs.delete(k);
      broadcast({ type: "fs.changed", path: p, kind: "delete" });
      return { deleted: true, path: p };
    }
    case "fs.openExternal":
      // 预览环境不真的拉起外部应用，只回显会用什么打开
      return { opened: true, path: String(params.path ?? ""), app: String(params.app || "system") };
    case "fs.listOpeners":
      return {
        openers: [
          { id: "cursor", name: "Cursor", app: "Cursor", kind: "editor" },
          { id: "vscode", name: "VS Code", app: "Visual Studio Code", kind: "editor" },
          { id: "finder", name: "访达 (Finder)", app: "Finder", kind: "file-manager" },
          { id: "terminal", name: "终端", app: "Terminal", kind: "terminal" }
        ]
      };
    case "account.overview":
      return {
        device: { name: "mock-mac.local", version: "0.2.1", platform: "darwin" },
        cloud: { linked: mockCloud.linked, cloudUrl: mockCloud.cloudUrl },
        usage30d: { requests: 186, inputTokens: 412_300, outputTokens: 96_800, cachedInputTokens: 51_200, successRate: 0.978 },
        byModel: [
          { modelId: "glm-4-flash", requests: 120, inputTokens: 210_400, outputTokens: 41_200 },
          { modelId: "claude-sonnet", requests: 44, inputTokens: 152_600, outputTokens: 43_100 },
          { modelId: "local-ollama", requests: 22, inputTokens: 49_300, outputTokens: 12_500 }
        ],
        tasks: { total: 42, active: 1, done30d: 17 }
      };
    case "chat.cancel":
      return { cancelled: true };
    default:
      return {};
  }
}

class FakeDaemonSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  CONNECTING = 0;
  OPEN = 1;
  CLOSING = 2;
  CLOSED = 3;
  readyState = 0;
  onopen: Listener = null;
  onmessage: Listener = null;
  onclose: Listener = null;
  onerror: Listener = null;

  constructor(_url: string) {
    setTimeout(() => {
      this.readyState = 1;
      sockets.add(this);
      this.onopen?.({});
    }, 40);
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
    setTimeout(async () => {
      try {
        const result = await handleRpc(msg.method, msg.params ?? {}, this);
        if (this.readyState !== this.OPEN) return;
        this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) });
      } catch (err) {
        this.onmessage?.({
          data: JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) }
          })
        });
      }
    }, 25);
  }

  close() {
    this.readyState = 3;
    sockets.delete(this);
    this.onclose?.({});
  }
}

/** `/mock.html?review=1`：预置一条 fs.writeFile 审批，用于预览编辑器内的改动审阅 */
const REVIEW_PATCH = [
  "--- src/lib/api.ts",
  "+++ src/lib/api.ts",
  "@@ -1,4 +1,11 @@",
  "-export async function fetchUser(id: string) {",
  "-  const res = await fetch(`/api/users/${id}`);",
  "-  return res.json();",
  "-}",
  "+export async function fetchUser(id: string, timeoutMs = 8000) {",
  "+  const controller = new AbortController();",
  "+  const timer = setTimeout(() => controller.abort(), timeoutMs);",
  "+  try {",
  "+    const res = await fetch(`/api/users/${id}`, { signal: controller.signal });",
  "+    if (!res.ok) throw new Error(`HTTP ${res.status}`);",
  "+    return res.json();",
  "+  } finally {",
  "+    clearTimeout(timer);",
  "+  }",
  "+}",
  "@@ -11,4 +18,9 @@",
  " export async function updateUser(id: string, patch: Partial<User>) {",
  '-  const res = await fetch(`/api/users/${id}`, { method: "PATCH", body: JSON.stringify(patch) });',
  "+  const res = await fetch(`/api/users/${id}`, {",
  '+    method: "PATCH",',
  '+    headers: { "Content-Type": "application/json" },',
  "+    body: JSON.stringify(patch)",
  "+  });",
  "+  if (!res.ok) throw new Error(`HTTP ${res.status}`);",
  "   return res.json();",
  " }"
].join("\n");

function scheduleReviewFixture() {
  window.setTimeout(() => {
    broadcast({
      type: "approval.required",
      taskId: "task_live001",
      approvalId: "app_review_demo",
      canAlwaysAllow: true,
      riskLevel: "medium",
      actionType: "fs.writeFile",
      summary: "修改文件 src/lib/api.ts: 补超时、非 2xx 报错与 AbortSignal",
      payload: { filePath: "src/lib/api.ts", unifiedDiff: REVIEW_PATCH }
    });
  }, 1500);
}

export function installMockDaemon() {
  const Patched = function (url: string | URL, protocols?: string | string[]) {
    const u = String(url);
    if (u.startsWith(DAEMON_URL)) return new FakeDaemonSocket(u);
    return new RealWebSocket(u, protocols);
  } as unknown as typeof WebSocket;
  Object.assign(Patched, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = Patched;
  if (new URLSearchParams(window.location.search).get("review") === "1") scheduleReviewFixture();
  if (new URLSearchParams(window.location.search).has("delegate")) {
    const task = tasks.find(row => row.id === "task_done01")!;
    for (const [boardTaskId, title] of [["bt_demo", "检查文档链接"], ["bt_legacy", "旧版任务"]]) {
      task.events.push(ev(task.id, { type: "ephemeral.task_published", boardTaskId, title, publisherAgentId: "step_1" }));
      task.events.push(ev(task.id, { type: "ephemeral.task_claimed", boardTaskId, agentId: "ea_writer", agentName: "文档协作者" }));
      task.events.push(ev(task.id, { type: "ephemeral.task_finished", boardTaskId, status: "completed", outputSummary: "已检查" }));
    }
    if (new URLSearchParams(window.location.search).has("delegateStop")) {
      for (const [boardTaskId, title] of Object.entries(stopFixtureChildren)) {
        if (boardTaskId.startsWith("bt_steer") && !new URLSearchParams(window.location.search).has("delegateSteer")) continue;
        task.events.push(ev(task.id, { type: "ephemeral.task_published", boardTaskId, title, publisherAgentId: "step_1" }));
        task.events.push(ev(task.id, { type: "ephemeral.task_claimed", boardTaskId, agentId: "ea_" + boardTaskId, agentName: "验证协作者" }));
        task.events.push(ev(task.id, { type: "ephemeral.task_started", boardTaskId, agentId: "ea_" + boardTaskId, agentName: "验证协作者" }));
      }
    }
  }

  // 预置云账户会话，跳过登录页直达工作台（?login=1 保留登录页用于冒烟）
  if (!new URLSearchParams(window.location.search).has("login")) {
    const user = { id: "u_mock", email: "demo@myagent.dev", emailVerified: true, displayName: "演示用户（预览）", createdAt: now - 90 * 86_400_000 };
    mockCloud = { linked: true, user, userId: user.id, sessionId: "mock", cloudUrl: "https://cloud.example.com",
      email: user.email, displayName: user.displayName };
  }
  if (!localStorage.getItem("myagent.desktop.workspace")) {
    localStorage.setItem("myagent.desktop.workspace", "/Users/dev/projects/fitness-tracker");
  }
}
