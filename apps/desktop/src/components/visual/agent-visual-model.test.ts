import { describe, expect, it } from "vitest";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import { applyTaskEvent, emptyDetail } from "../../lib/workspace-types";
import {
  buildDagCoordinationActions,
  buildGroupVisualAgents,
  buildSwarmActions,
  buildTaskVisualOverview,
  formatNodeDuration,
  nodeRoundOf,
  suggestVisualDockWidth
} from "./agent-visual-model";
import { formatActionLabel, formatAppLabel } from "./ComputerUseMiniWindow";

const EXPERT_BASE = {
  version: 1,
  filePath: "",
  pluginId: undefined,
  updatedAt: undefined,
  invocationMode: "auto" as const,
  routingTriggers: [],
  capabilities: ["code"] as const,
  allowedTools: [],
  verification: [],
  modelPreference: { tier: "coding" as const, temperature: 0.2 },
  systemPrompt: "",
  source: "builtin" as const,
  builtIn: true,
  enabled: true,
  disabledBy: [],
  readOnly: false,
  modified: false
};

const EXPERTS: ExpertConfig[] = [
  {
    ...EXPERT_BASE,
    id: "backend-expert",
    name: "后端专家",
    description: "API 与错误处理",
    domain: "engineering",
    skills: ["TypeScript", "API"],
    capabilities: ["code", "terminal"]
  },
  {
    ...EXPERT_BASE,
    id: "test-expert",
    name: "测试验证专家",
    description: "单测与类型检查",
    domain: "engineering",
    skills: ["Vitest", "CI"],
    capabilities: ["read", "terminal"]
  }
];

describe("agent-visual-model", () => {
  it("builds topological stages, edges, and per-agent claimed tasks from DAG events", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.plan_created",
      plan: {
        goalSummary: "并行修复错误并补单测，最后跑验证",
        nodes: [
          {
            id: "step_1",
            title: "补充 fetchUser 错误处理",
            expertId: "backend-expert",
            instruction: "检查 res.ok 并抛出语义化错误",
            dependsOn: [],
            isVerificationStep: false
          },
          {
            id: "step_2",
            title: "编写 api.ts 单元测试",
            expertId: "test-expert",
            instruction: "覆盖 2xx / 4xx / 5xx 场景",
            dependsOn: [],
            isVerificationStep: false
          },
          {
            id: "step_3",
            title: "运行测试与类型检查",
            expertId: "test-expert",
            instruction: "执行 pnpm test && pnpm typecheck",
            dependsOn: ["step_1", "step_2"],
            isVerificationStep: true
          }
        ]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "backend-expert",
      status: "completed",
      phase: "写入 src/lib/api.ts",
      outputChunk: "已补充 res.ok 校验",
      timestamp: 1000
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "dag.node_update",
      nodeId: "step_2",
      expertId: "test-expert",
      status: "running",
      phase: "生成 api.test.ts 用例",
      outputChunk: "创建测试文件...",
      timestamp: 2000
    });

    const overview = buildTaskVisualOverview(detail, EXPERTS, "running");

    expect(overview.goalSummary).toBe("并行修复错误并补单测，最后跑验证");
    expect(overview.stages).toHaveLength(2);
    expect(overview.stages[0].nodes.map((n) => n.nodeId)).toEqual(["step_1", "step_2"]);
    expect(overview.stages[1].nodes.map((n) => n.nodeId)).toEqual(["step_3"]);
    expect(overview.rounds).toEqual([1]);

    expect(overview.edges).toHaveLength(2);
    expect(overview.edges.find((e) => e.from === "step_1")?.to).toBe("step_3");
    expect(overview.edges.find((e) => e.from === "step_2")?.state).toBe("active");

    expect(overview.nodeMap.step_1.node.instruction).toBe("检查 res.ok 并抛出语义化错误");
    expect(overview.nodeMap.step_1.dependents).toEqual(["step_3"]);
    expect(overview.nodeMap.step_3.isVerificationStep).toBe(true);

    // Agent grouping
    expect(overview.agents).toHaveLength(2);
    const backend = overview.agents.find((a) => a.expertId === "backend-expert")!;
    const tester = overview.agents.find((a) => a.expertId === "test-expert")!;
    expect(backend.name).toBe("后端专家");
    expect(backend.status).toBe("completed");
    expect(backend.completedCount).toBe(1);
    expect(backend.totalCount).toBe(1);

    expect(tester.name).toBe("测试验证专家");
    expect(tester.status).toBe("running");
    expect(tester.totalCount).toBe(2);
    expect(tester.latestActivity).toBe("生成 api.test.ts 用例");

    expect(overview.completedTasks).toBe(1);
    expect(overview.runningTasks).toBe(1);
    expect(overview.pendingTasks).toBe(1);
    expect(overview.overallProgressPct).toBeGreaterThan(30);
    expect(overview.overallProgressPct).toBeLessThan(80);

    // 任务进入终态时，不再把残留 running 节点显示为「执行中」
    const completedView = buildTaskVisualOverview(detail, EXPERTS, "completed");
    expect(completedView.runningTasks).toBe(0);
    expect(completedView.nodeMap.step_2.status).toBe("unconfirmed");
    expect(completedView.completedTasks).toBe(1);
    const failedView = buildTaskVisualOverview(detail, EXPERTS, "interrupted");
    expect(failedView.runningTasks).toBe(0);
    expect(failedView.nodeMap.step_2.status).toBe("unconfirmed");
  });

  it("filters out system orchestration nodes and flags planning state before plan arrives", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.node_update",
      nodeId: "planner",
      expertId: "orchestrator",
      status: "running"
    });
    const overview = buildTaskVisualOverview(detail, EXPERTS, "running");
    expect(overview.nodes).toHaveLength(0);
    expect(overview.isPlanning).toBe(true);
  });

  it("puts the newest follow-up round first in stages and agent lanes", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.plan_created",
      plan: {
        goalSummary: "第一轮",
        nodes: [
          {
            id: "step_1",
            title: "老轮次任务",
            expertId: "backend-expert",
            instruction: "首轮任务",
            dependsOn: [],
            isVerificationStep: false
          }
        ]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "dag.plan_created",
      plan: {
        goalSummary: "第二轮",
        nodes: [
          {
            id: "r2_step_1",
            title: "最新轮次任务",
            expertId: "backend-expert",
            instruction: "续跑任务",
            dependsOn: [],
            isVerificationStep: false
          }
        ]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "dag.node_update",
      nodeId: "r2_step_1",
      expertId: "backend-expert",
      status: "completed",
      timestamp: 2000
    });

    const overview = buildTaskVisualOverview(detail, EXPERTS, "running");
    // 最新轮次排在最前（画布最左 / 列表顶部）
    expect(overview.rounds).toEqual([2, 1]);
    expect(overview.stages.map((s) => s.round)).toEqual([2, 1]);
    expect(overview.stages[0].nodes.map((n) => n.nodeId)).toEqual(["r2_step_1"]);
    expect(overview.stages[1].nodes.map((n) => n.nodeId)).toEqual(["step_1"]);

    // Agent 认领看板：同一 Agent 内最新轮次的任务置顶
    const backend = overview.agents.find((a) => a.expertId === "backend-expert")!;
    expect(backend.tasks.map((t) => t.nodeId)).toEqual(["r2_step_1", "step_1"]);
  });

  it("suggests a wider execution dock as stages and tasks grow", () => {
    const widthFor = (stageCount: number, totalTasks: number) =>
      suggestVisualDockWidth({
        stages: Array.from({ length: stageCount }, (_, index) => ({
          round: 1,
          indexInRound: index,
          nodes: []
        })),
        totalTasks
      } as never);

    expect(widthFor(1, 1)).toBe(380);
    expect(widthFor(2, 2)).toBe(666);
    expect(widthFor(3, 4)).toBe(880);
    expect(widthFor(6, 30)).toBe(880);
    expect(widthFor(2, 2)).toBeGreaterThan(widthFor(1, 1));
  });

  it("surfaces ephemeral agent task-send and claim actions with node/agent attribution", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.plan_created",
      plan: {
        goalSummary: "梳理",
        nodes: [
          { id: "step_1", title: "定位代码", expertId: "general-assistant", instruction: "定位", dependsOn: [] },
          { id: "step_2", title: "梳理代码", expertId: "general-assistant", instruction: "梳理", dependsOn: ["step_1"] }
        ]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "ephemeral.agent_created",
      agentId: "ea_1",
      name: "梳理员",
      role: "worker"
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "ephemeral.task_published",
      boardTaskId: "bt_1",
      title: "子任务",
      publisherAgentId: "step_2"
    });
    detail = applyTaskEvent(detail, {
      seq: 4,
      type: "ephemeral.task_claimed",
      boardTaskId: "bt_1",
      agentId: "ea_1",
      agentName: "梳理员"
    });

    const overview = buildTaskVisualOverview(detail, EXPERTS);
    const actions = buildSwarmActions(detail.swarm, overview.nodeMap);
    expect(actions.map((action) => action.kind)).toEqual(["agent_created", "task_published", "task_claimed"]);
    expect(actions.find((action) => action.kind === "task_published")).toMatchObject({
      actorKind: "node",
      actorName: "梳理代码",
      taskTitle: "子任务"
    });
    expect(actions.find((action) => action.kind === "task_claimed")).toMatchObject({
      actorKind: "agent",
      actorName: "梳理员",
      taskTitle: "子任务"
    });
  });

  it("surfaces DAG dispatch and claim actions even without ephemeral subagents", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      timestamp: 1000,
      type: "dag.plan_created",
      plan: {
        goalSummary: "调研",
        nodes: [
          {
            id: "step_1",
            title: "调研代码",
            expertId: "backend-expert",
            instruction: "调研",
            dependsOn: []
          }
        ]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      timestamp: 2000,
      type: "dag.node_update",
      nodeId: "step_1",
      status: "running",
      expertId: "backend-expert",
      outputChunk: ""
    });

    const overview = buildTaskVisualOverview(detail, EXPERTS);
    const actions = buildDagCoordinationActions(overview);
    expect(actions.find((action) => action.id === "dag_send:step_1")).toMatchObject({
      kind: "task_published",
      actorName: "主控",
      taskTitle: "调研代码",
      source: "orchestrator"
    });
    expect(actions.find((action) => action.id === "dag_claim:step_1")).toMatchObject({
      kind: "task_claimed",
      actorName: "后端专家",
      taskTitle: "调研代码",
      source: "orchestrator"
    });
  });

  it("resolves round from node ids including auto-fix node ids", () => {
    expect(nodeRoundOf("step_1")).toBe(1);
    expect(nodeRoundOf("r2_step_1")).toBe(2);
    expect(nodeRoundOf("r11_summary")).toBe(11);
    // 自动修复 / 复测节点会把轮次标记包在中间
    expect(nodeRoundOf("fix_r2_step_1ab12")).toBe(2);
    expect(nodeRoundOf("reverifyr2_step_1_ab12")).toBe(2);
  });

  it("builds group visual agent cards with directed prompts, workers, and live progress", () => {
    const cards = buildGroupVisualAgents(
      {
        id: "grp_1",
        name: "登录页攻坚群",
        projectPath: "/repo",
        isolation: "worktree",
        memberIds: ["bot_a", "bot_b"],
        createdAt: 1,
        updatedAt: 2
      },
      [
        {
          id: "bot_a",
          name: "前端小助手",
          avatar: "🎨",
          persona: "负责样式和交互",
          expertId: "frontend-expert",
          preferredModelId: null,
          directory: "/tmp/bot_a",
          projectPath: "/repo",
          enabled: true,
          approvalMode: "policy",
          createdBy: "user",
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: "bot_b",
          name: "测试哨兵",
          avatar: "🧪",
          persona: "负责自动化测试",
          expertId: "test-expert",
          preferredModelId: null,
          directory: "/tmp/bot_b",
          projectPath: "/repo",
          enabled: true,
          approvalMode: "policy",
          createdBy: "user",
          createdAt: 1,
          updatedAt: 1
        }
      ],
      [
        { botId: "bot_a", status: "running", taskId: "task_1", updatedAt: 10 },
        { botId: "bot_b", status: "completed", taskId: "task_2", updatedAt: 20 }
      ],
      [
        {
          id: "wrk_1",
          groupId: "grp_1",
          botId: "bot_a",
          taskId: "task_1",
          runId: null,
          runTaskId: null,
          agent: "frontend",
          agentKind: "builtin",
          projectPath: "/repo",
          worktreePath: "/tmp/wt1",
          branchName: "myagent/task_1",
          baseRef: "main",
          keepOpen: false,
          currentInstructionId: null,
          terminalId: null,
          releasedAt: null,
          state: "running",
          round: 2,
          queuedInstructions: 1,
          paused: false,
          createdAt: 1,
          updatedAt: 10
        }
      ],
      [
        {
          id: 1,
          groupId: "grp_1",
          sender: "user",
          botId: null,
          kind: "text",
          content: "大家一起优化登录页",
          taskId: null,
          meta: null,
          createdAt: 5
        },
        {
          id: 2,
          groupId: "grp_1",
          sender: "user",
          botId: null,
          kind: "text",
          content: "@前端小助手 重点修一下移动端间距",
          taskId: null,
          meta: null,
          createdAt: 8
        },
        {
          id: 3,
          groupId: "grp_1",
          sender: "bot",
          botId: "bot_a",
          kind: "progress",
          content: "正在调整 LoginForm.tsx 响应式布局",
          taskId: "task_1",
          meta: null,
          createdAt: 9
        }
      ]
    );

    expect(cards).toHaveLength(2);
    expect(cards[0].claimedTaskPrompt).toBe("@前端小助手 重点修一下移动端间距");
    expect(cards[0].latestProgress).toBe("正在调整 LoginForm.tsx 响应式布局");
    expect(cards[0].workerId).toBe("wrk_1");
    expect(cards[0].branchName).toBe("myagent/task_1");
    expect(cards[1].claimedTaskPrompt).toBe("大家一起优化登录页");
    expect(cards[1].status).toBe("completed");
    expect(cards[1].progressPct).toBe(100);
  });

  it("formats elapsed duration cleanly", () => {
    expect(formatNodeDuration(1000, 15_000)).toBe("14s");
    expect(formatNodeDuration(0, 125_000)).toBe("");
    expect(formatNodeDuration(1000, 126_000)).toBe("2m 5s");
  });

  it("tracks computer.action events in TaskDetail and formats labels for mini-window", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "computer.action",
      taskId: "task_1",
      actionId: "ca_1",
      actionType: "computer.click",
      status: "awaiting_approval",
      frontApp: "com.apple.Safari",
      summary: "点击 (640, 380)（com.apple.Safari）: 点击登录按钮",
      x: 640,
      y: 380,
      logicalWidth: 1440,
      logicalHeight: 900,
      timestamp: 1000
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "computer.action",
      taskId: "task_1",
      actionId: "ca_1",
      actionType: "computer.click",
      status: "completed",
      frontApp: "com.apple.Safari",
      summary: "点击 (640, 380)（com.apple.Safari）: 点击登录按钮",
      screenshotDataUrl: "data:image/jpeg;base64,abc",
      timestamp: 2000
    });

    expect(detail.computerActions).toHaveLength(1);
    expect(detail.computerActions?.[0].status).toBe("completed");
    expect(detail.computerActions?.[0].x).toBe(640);
    expect(detail.computerActions?.[0].screenshotDataUrl).toBe("data:image/jpeg;base64,abc");
    expect(formatAppLabel("com.apple.Safari")).toBe("Safari");
    expect(formatActionLabel("computer.click")).toBe("鼠标点击");
  });
});
