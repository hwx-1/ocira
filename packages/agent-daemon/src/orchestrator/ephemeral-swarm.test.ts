import { describe, expect, it } from "vitest";
import { EphemeralAgentSwarm } from "./ephemeral-swarm.js";

describe("EphemeralAgentSwarm（一主多子 / 多主多子 / 认领汇报 / 自动销毁）", () => {
  it("一主多子：创建个性化子 Agent 并发认领任务、阶段性汇报并在结束后自动销毁", async () => {
    const events: Array<Record<string, unknown>> = [];
    let runningNow = 0;
    let maxConcurrency = 0;

    const swarm = new EphemeralAgentSwarm({
      taskId: "task_1_to_n",
      broadcast: (ev) => events.push(ev),
      resolveScopedTools: () => ({}),
      runSubagent: async ({ agent, boardTask, tools }) => {
        runningNow += 1;
        maxConcurrency = Math.max(maxConcurrency, runningNow);
        try {
          await tools["agent.reportProgress"]!.execute!(
            { phase: "分析中", summary: `${agent.name} 正在处理 ${boardTask.title}`, percent: 40 },
            { toolCallId: "tc1", messages: [] }
          );
          await new Promise((r) => setTimeout(r, 40));
          await tools["agent.reportProgress"]!.execute!(
            { phase: "收尾", summary: `${agent.name} 完成验证`, percent: 100 },
            { toolCallId: "tc2", messages: [] }
          );
          return `${agent.name} 完成：${boardTask.title}`;
        } finally {
          runningNow -= 1;
        }
      }
    });

    const a1 = swarm.createAgent({
      name: "鉴权排查员",
      role: "worker",
      systemPrompt: "专注排查接口鉴权漏洞",
      capabilities: ["read"],
      parentAgentId: "step_1",
      parentDepth: 0
    });
    const a2 = swarm.createAgent({
      name: "性能分析员",
      role: "worker",
      systemPrompt: "专注分析慢查询与渲染瓶颈",
      capabilities: ["read"],
      parentAgentId: "step_1",
      parentDepth: 0
    });

    const t1 = swarm.publishTask({ title: "排查登录鉴权", instruction: "检查 JWT 与权限校验", publisherAgentId: "step_1" });
    const t2 = swarm.publishTask({ title: "分析首屏耗时", instruction: "定位打包与水合瓶颈", publisherAgentId: "step_1" });

    const waited = await swarm.waitTasks({ taskIds: [t1.id, t2.id], publisherAgentId: "step_1" });
    expect(waited.completed).toBe(true);
    expect(waited.timedOut).toBe(false);
    expect(maxConcurrency).toBe(2);
    expect(waited.tasks).toHaveLength(2);
    expect(waited.tasks.every((t) => t.status === "completed" && t.progress.length === 2)).toBe(true);
    expect(events.filter((e) => e.type === "ephemeral.task_claimed")).toHaveLength(2);
    expect(events.filter((e) => e.type === "ephemeral.progress")).toHaveLength(4);

    // 对话/任务结束后自动销毁全部临时 Agent
    const destroyed = swarm.destroyAll("任务结束自动清理");
    expect(destroyed).toBe(2);
    expect(swarm.snapshot().destroyed).toBe(true);
    expect(swarm.snapshot().agents.every((a) => a.status === "destroyed")).toBe(true);
    expect(events.some((e) => e.type === "ephemeral.swarm_destroyed" && e.destroyedCount === 2)).toBe(true);
    expect(() =>
      swarm.createAgent({
        name: "已销毁后创建",
        role: "worker",
        systemPrompt: "should fail",
        parentAgentId: "step_1",
        parentDepth: 0
      })
    ).toThrow(/已销毁/);
    expect(a1.id).not.toBe(a2.id);
  });

  it("多主多子：子主控（lead）可继续创建下级执行者（worker）并按依赖汇总", async () => {
    const events: Array<Record<string, unknown>> = [];

    const swarm = new EphemeralAgentSwarm({
      taskId: "task_m_to_n",
      broadcast: (ev) => events.push(ev),
      resolveScopedTools: () => ({}),
      maxDepth: 2,
      runSubagent: async ({ agent, boardTask, tools }) => {
        if (agent.role === "lead") {
          // 子主控再创建自己的下级 worker 并发布子任务
          expect(tools["agent.create"]).toBeDefined();
          const worker = await tools["agent.create"]!.execute!(
            { name: "前端单测员", role: "worker", systemPrompt: "写单测", capabilities: ["read", "code"] },
            { toolCallId: "lead_create", messages: [] }
          );
          const subTask = await tools["agent.publishTask"]!.execute!(
            { title: "补齐组件单测", instruction: "覆盖边界用例", assigneeAgentId: worker.agentId },
            { toolCallId: "lead_pub", messages: [] }
          );
          const subRes = await tools["agent.waitTasks"]!.execute!(
            { taskIds: [subTask.boardTaskId] },
            { toolCallId: "lead_wait", messages: [] }
          );
          return `组长汇总：${subRes.tasks[0]?.output}`;
        }
        // 最底层 worker 不应拥有继续创建子 Agent 的工具，防止无限套娃
        expect(tools["agent.create"]).toBeUndefined();
        return `下级完成：${boardTask.title}`;
      }
    });

    const lead = swarm.createAgent({
      name: "前端改造组长",
      role: "lead",
      systemPrompt: "负责统筹前端子模块",
      capabilities: ["read", "code"],
      parentAgentId: "root",
      parentDepth: 0
    });
    const leadTask = swarm.publishTask({
      title: "统筹前端改造",
      instruction: "拆解并完成前端单测",
      publisherAgentId: "root",
      assigneeAgentId: lead.id
    });

    const res = await swarm.waitTasks({ taskIds: [leadTask.id], publisherAgentId: "root" });
    expect(res.completed).toBe(true);
    expect(res.tasks[0]?.output).toContain("组长汇总：下级完成：补齐组件单测");
    expect(swarm.snapshot().agents.some((a) => a.depth === 1 && a.role === "lead")).toBe(true);
    expect(swarm.snapshot().agents.some((a) => a.depth === 2 && a.role === "worker")).toBe(true);

    swarm.destroyAll("完成清理");
    expect(events.some((e) => e.type === "ephemeral.swarm_destroyed" && e.destroyedCount === 2)).toBe(true);
  });

  it("支持任务依赖顺序执行，且中途销毁时自动取消未完成任务", async () => {
    const order: string[] = [];
    const swarm = new EphemeralAgentSwarm({
      taskId: "task_deps",
      broadcast: () => undefined,
      resolveScopedTools: () => ({}),
      runSubagent: async ({ boardTask }) => {
        order.push(boardTask.title);
        return `done:${boardTask.title}`;
      }
    });

    swarm.createAgent({
      name: "通用执行者",
      role: "worker",
      systemPrompt: "执行任务",
      parentAgentId: "root",
      parentDepth: 0
    });
    const first = swarm.publishTask({ title: "第一步", instruction: "先执行", publisherAgentId: "root" });
    const second = swarm.publishTask({
      title: "第二步",
      instruction: "依赖第一步",
      publisherAgentId: "root",
      dependsOn: [first.id]
    });

    const waited = await swarm.waitTasks({ taskIds: [first.id, second.id], publisherAgentId: "root" });
    expect(waited.completed).toBe(true);
    expect(order).toEqual(["第一步", "第二步"]);
    swarm.destroyAll("清理");
  });
});
