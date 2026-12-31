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

  it("keeps claimed work queued until a slot opens and isolates each lead's workers", async () => {
    const events: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const swarm = new EphemeralAgentSwarm({
      taskId: "lifecycle", maxConcurrentPerDepth: 1,
      broadcast: (event) => events.push(event), resolveScopedTools: () => ({}),
      runSubagent: async ({ boardTask }) => {
        if (boardTask.title === "first") await gate;
        return "checked";
      }
    });
    const make = (name: string, parentAgentId: string) =>
      swarm.createAgent({ name, parentAgentId, parentDepth: 0, systemPrompt: "test" });
    const worker = make("worker 1", "lead_a");
    const nextWorker = make("worker 2", "lead_a");
    const foreign = make("worker 3", "lead_b");
    expect(() => swarm.publishTask({
      title: "cross lead", instruction: "test", publisherAgentId: "lead_a", assigneeAgentId: foreign.id
    })).toThrow(/不在本主控/);
    const first = swarm.publishTask({ title: "first", instruction: "test", publisherAgentId: "lead_a", assigneeAgentId: worker.id });
    const second = swarm.publishTask({ title: "second", instruction: "test", publisherAgentId: "lead_a", assigneeAgentId: nextWorker.id });
    await Promise.resolve();
    expect(first.status).toBe("running");
    expect(second.status).toBe("claimed");
    expect(() => swarm.reportProgress({ boardTaskId: first.id, agentId: foreign.id, phase: "invalid", summary: "test" })).toThrow(/当前执行者/);
    releaseFirst();
    expect((await swarm.waitTasks({ publisherAgentId: "lead_a" })).tasks.map((t) => t.status)).toEqual(["completed", "completed"]);
    expect(events.filter((e) => e.boardTaskId === second.id).map((e) => e.type)).toEqual([
      "ephemeral.task_published", "ephemeral.task_claimed", "ephemeral.task_started", "ephemeral.task_finished"
    ]);
  });

  it("does not emit a second terminal event when a running worker returns after cancellation", async () => {
    const events: Array<Record<string, unknown>> = [];
    let finish!: (s: string) => void;
    const result = new Promise<string>((resolve) => { finish = resolve; });
    const swarm = new EphemeralAgentSwarm({
      taskId: "cancel", broadcast: (event) => events.push(event),
      resolveScopedTools: () => ({}), runSubagent: () => result
    });
    swarm.createAgent({ name: "worker", parentAgentId: "root", parentDepth: 0, systemPrompt: "test" });
    const task = swarm.publishTask({ title: "test", instruction: "test", publisherAgentId: "root" });
    await Promise.resolve();
    swarm.destroyAll("取消测试");
    finish("late result");
    await Promise.resolve();
    await Promise.resolve();
    expect(task.status).toBe("cancelled");
    expect(events.filter((e) => e.type === "ephemeral.task_finished")).toHaveLength(1);
  });
});


describe("swarm cancellation and task-board invariants", () => {
  it("settles queued claims and dependents immediately on cancellation, without executing them", async () => {
    const parent = new AbortController();
    const events: Array<Record<string, unknown>> = [];
    const starts: string[] = [];
    const toolSignals: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const swarm = new EphemeralAgentSwarm({
      taskId: "abort", parentAbortSignal: parent.signal, maxConcurrentPerDepth: 1,
      broadcast: (event) => events.push(event),
      resolveScopedTools: (_agent, signal) => { toolSignals.push(signal); return {}; },
      runSubagent: async ({ boardTask, abortSignal }) => {
        expect(toolSignals.at(-1)).toBe(abortSignal);
        starts.push(boardTask.id);
        await gate;
        expect(abortSignal.aborted).toBe(true);
        return "late";
      }
    });
    for (const name of ["first", "second"]) swarm.createAgent({ name, parentAgentId: "root", parentDepth: 0, systemPrompt: "test" });
    const first = swarm.publishTask({ title: "running", instruction: "test", publisherAgentId: "root" });
    const second = swarm.publishTask({ title: "reserved", instruction: "test", publisherAgentId: "root" });
    const dependent = swarm.publishTask({ title: "blocked", instruction: "test", publisherAgentId: "root", dependsOn: [second.id] });
    await Promise.resolve();
    expect([first.status, second.status, dependent.status]).toEqual(["running", "claimed", "open"]);
    const waiting = swarm.waitTasks({ publisherAgentId: "root" });
    parent.abort();
    const result = await waiting;
    expect(result.completed).toBe(true);
    expect(result.tasks.map((task) => task.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
    release();
    await Promise.resolve();
    expect(starts).toEqual([first.id]);
    expect(toolSignals.map((signal) => signal.aborted)).toEqual([true]);
    expect(events.filter((e) => e.type === "ephemeral.task_finished")).toHaveLength(3);
    expect(swarm.destroyAll()).toBe(0);
  });

  it("cancels a destroyed lead's entire subtree but lets other publishers finish", async () => {
    let announce!: () => void;
    const ready = new Promise<void>((resolve) => { announce = resolve; });
    const swarm = new EphemeralAgentSwarm({
      taskId: "subtree", broadcast: () => undefined, resolveScopedTools: () => ({}),
      runSubagent: async ({ agent, boardTask, tools, abortSignal }) => {
        if (boardTask.title === "other") return "unrelated result";
        if (agent.role !== "lead") {
          await new Promise<void>((resolve) => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
          return "late";
        }
        const worker = swarm.createAgent({ name: "worker", parentAgentId: agent.id, parentDepth: agent.depth, systemPrompt: "test" });
        const child = swarm.publishTask({ publisherAgentId: agent.id, assigneeAgentId: worker.id, title: "child", instruction: "test" });
        announce();
        const waiting = await tools["agent.waitTasks"]!.execute!({ taskIds: [child.id] }, { toolCallId: "wait", messages: [] });
        expect(waiting.tasks[0].status).toBe("cancelled");
        return "late";
      }
    });
    const lead = swarm.createAgent({ name: "lead", role: "lead", parentAgentId: "root", parentDepth: 0, systemPrompt: "test" });
    swarm.createAgent({ name: "other", parentAgentId: "other-root", parentDepth: 0, systemPrompt: "test" });
    swarm.publishTask({ publisherAgentId: "root", assigneeAgentId: lead.id, title: "lead", instruction: "test" });
    const other = swarm.publishTask({ publisherAgentId: "other-root", title: "other", instruction: "test" });
    await ready;
    swarm.closePublisher("root", "parent finished");
    expect(swarm.snapshot().tasks.filter((t) => t.id !== other.id).map((t) => t.status)).toEqual(["cancelled", "cancelled"]);
    expect(swarm.snapshot().agents.find((a) => a.parentAgentId === lead.id)?.status).toBe("destroyed");
    expect((await swarm.waitTasks({ taskIds: [other.id] })).tasks[0].output).toBe("unrelated result");
    expect(() => swarm.publishTask({ publisherAgentId: "root", title: "late", instruction: "test" })).toThrow(/已销毁/);
    swarm.destroyAll();
  });

  it("fails impossible final assignments, propagates dependency failures, and rejects foreign waits", async () => {
    const swarm = new EphemeralAgentSwarm({
      taskId: "dependency", broadcast: () => undefined, resolveScopedTools: () => ({}),
      runSubagent: async () => "unexpected"
    });
    swarm.createAgent({ name: "worker", parentAgentId: "root", parentDepth: 0, systemPrompt: "test" });
    const first = swarm.publishTask({ publisherAgentId: "root", title: "needs lead", instruction: "test", requiredRole: "lead" });
    const dependent = swarm.publishTask({ publisherAgentId: "root", title: "needs result", instruction: "test", dependsOn: [first.id] });
    await expect(swarm.waitTasks({ publisherAgentId: "other-root", taskIds: [first.id] })).rejects.toThrow(/当前主控/);
    expect(() => swarm.publishTask({
      publisherAgentId: "other-root", title: "unsafe dependency", instruction: "test", dependsOn: [first.id]
    })).toThrow(/其他主控/);
    const result = await swarm.waitTasks({ publisherAgentId: "root", requireClaimant: true });
    expect(result.timedOut).toBe(false);
    expect(result.tasks.map((t) => t.status)).toEqual(["failed", "failed"]);
    expect(dependent.error).toContain("needs lead");
    swarm.destroyAll();
  });

  it("rejects a lead's early success with unfinished children and blocks stale tool deliveries", async () => {
    let createLate!: () => Promise<unknown>;
    const swarm = new EphemeralAgentSwarm({
      taskId: "unfinished", broadcast: () => undefined, resolveScopedTools: () => ({}),
      runSubagent: async ({ agent, tools }) => {
        createLate = async () => tools["agent.create"]!.execute!(
          { name: "late", role: "worker", systemPrompt: "test" }, { toolCallId: "late", messages: [] }
        );
        swarm.publishTask({ publisherAgentId: agent.id, title: "orphan", instruction: "test" });
        return "premature";
      }
    });
    const lead = swarm.createAgent({ name: "lead", role: "lead", parentAgentId: "root", parentDepth: 0, systemPrompt: "test" });
    swarm.publishTask({ publisherAgentId: "root", assigneeAgentId: lead.id, title: "lead", instruction: "test" });
    const result = await swarm.waitTasks({ publisherAgentId: "root" });
    expect(result.tasks[0].status).toBe("failed");
    expect(swarm.snapshot().tasks[1].status).toBe("cancelled");
    await expect(createLate()).rejects.toThrow(/子任务已结束/);
    swarm.destroyAll();
  });

  it("replays identical create and publish deliveries without creating or claiming duplicate work", async () => {
    const events: Array<Record<string, unknown>> = [];
    const swarm = new EphemeralAgentSwarm({
      taskId: "replay", broadcast: (ev) => events.push(ev), resolveScopedTools: () => ({}), runSubagent: async () => "ok"
    });
    const tools = swarm.createToolsForAgent({ agentId: "root", depth: 0, canDelegate: true });
    const create = () => tools["agent.create"]!.execute!(
      { name: "worker", role: "worker", systemPrompt: "test" }, { toolCallId: "create", messages: [] }
    );
    const [created, replayedCreate] = await Promise.all([create(), create()]);
    expect(created).toEqual(replayedCreate);
    const publish = (id: string, title: string) => tools["agent.publishTask"]!.execute!(
      { title, instruction: "test", assigneeAgentId: created.agentId }, { toolCallId: id, messages: [] }
    );
    const [one, replayedPublish] = await Promise.all([publish("publish", "work"), publish("publish", "work")]);
    expect(one).toEqual(replayedPublish);
    await publish("publish", "different arguments");
    await swarm.waitTasks({ publisherAgentId: "root" });
    expect(events.filter((e) => e.type === "ephemeral.agent_created")).toHaveLength(1);
    expect(events.filter((e) => e.type === "ephemeral.task_claimed")).toHaveLength(2);
    swarm.destroyAll();
  });
});

it("hands off only compact final output and actual receipts from direct dependents", async () => {
  const contexts = new Map<string, string>();
  const swarm = new EphemeralAgentSwarm({
    taskId: "handoffs", broadcast: () => {}, resolveScopedTools: () => ({}),
    runSubagent: async ({ boardTask, upstreamContext }) => {
      contexts.set(boardTask.title, upstreamContext);
      if (boardTask.title === "查阅") return {
        output: "do not reuse raw stream", deliverable: "真实交接：" + "长".repeat(4000) + "结束",
        receipts: [{ toolName: "fs_readFile", target: "src/handoff.ts", status: "ok", evidence: "source-read" }]
      };
      return "另一步产出：" + boardTask.title;
    }
  });
  swarm.createAgent({ name: "worker", role: "worker", systemPrompt: "test", parentAgentId: "root", parentDepth: 0 });
  const direct = swarm.publishTask({ title: "查阅", instruction: "test", publisherAgentId: "root" });
  const other = swarm.publishTask({ title: "独立", instruction: "test", publisherAgentId: "root" });
  const downstream = swarm.publishTask({ title: "使用产出", instruction: "test", publisherAgentId: "root", dependsOn: [direct.id] });
  try {
    await swarm.waitTasks({ taskIds: [direct.id, other.id, downstream.id], publisherAgentId: "root" });
    const handoff = contexts.get("使用产出") ?? "";
    expect(handoff).toContain("真实交接");
    expect(handoff).toContain("结束");
    expect(handoff).toContain("fs_readFile(src/handoff.ts)=ok");
    expect(handoff).not.toContain("do not reuse raw stream");
    expect(handoff).not.toContain("独立");
    expect(handoff.length).toBeLessThan(2300);
  } finally { swarm.destroyAll(); }
});

it("ships a stable direct-dependency index and paginates only authorized handoff text", async () => {
  const delivery = "起点" + "🧭".repeat(1700) + "终点";
  let dependencyId = "";
  let otherId = "";
  let recovered = "";
  let observed: unknown;
  let rejectedUnrelated = false;
  let readAfterCompletion: (() => Promise<unknown>) | undefined;
  const swarm = new EphemeralAgentSwarm({
    taskId: "paged-handoff", broadcast: () => {}, resolveScopedTools: () => ({}),
    runSubagent: async ({ boardTask, handoffIndex, tools }) => {
      if (boardTask.title === "<schema>") return { output: "discard raw stream", deliverable: delivery };
      if (boardTask.title === "unrelated") return "not visible";
      observed = JSON.parse(handoffIndex);
      const read = tools["agent.readHandoff"].execute!;
      const invoke = (id: string, offset = 0) =>
        read({ dependencyId: id, offset }, { toolCallId: "read", messages: [] }) as Promise<{
          text: string; offset: number; nextOffset: number | null;
        }>;
      let offset: number | null = 0;
      while (offset !== null) {
        const page = await invoke(dependencyId, offset);
        expect(Array.from(page.text).length).toBeLessThanOrEqual(800);
        recovered += page.text;
        offset = page.nextOffset;
      }
      await expect(invoke(otherId)).rejects.toThrow("直接依赖范围");
      rejectedUnrelated = true;
      readAfterCompletion = () => invoke(dependencyId);
      return "done";
    }
  });
  try {
    swarm.createAgent({ name: "reader", role: "worker", systemPrompt: "test", parentAgentId: "root", parentDepth: 0 });
    dependencyId = swarm.publishTask({ title: "<schema>", instruction: "test", publisherAgentId: "root" }).id;
    otherId = swarm.publishTask({ title: "unrelated", instruction: "test", publisherAgentId: "root" }).id;
    swarm.publishTask({ title: "downstream", instruction: "test", publisherAgentId: "root", dependsOn: [dependencyId] });
    const status = await swarm.waitTasks({ publisherAgentId: "root" });
    expect(status.tasks.at(-1)?.status).toBe("completed");
    expect(observed).toEqual({ version: 1, dependencies: [{ id: dependencyId, title: "<schema>",
      length: 1704, revision: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
    expect(recovered).toBe(delivery);
    expect(rejectedUnrelated).toBe(true);
    await expect(readAfterCompletion!()).rejects.toThrow("子任务已结束");
  } finally { swarm.destroyAll(); }
});

it("cancels an unstarted claim without retiring the agent, and a lead drains only its own child", async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const entered = new Map<string, AbortSignal>();
  const swarm = new EphemeralAgentSwarm({
    taskId: "parent", maxConcurrentPerDepth: 2, broadcast: () => {},
    resolveScopedTools: () => ({}),
    runSubagent: async ({ agent, boardTask, abortSignal }) => {
      entered.set(boardTask.title, abortSignal);
      if (boardTask.title === "lead") {
        const worker = create("child", agent.id, 1);
        publish("child", worker.id, agent.id);
      }
      if (["child", "sibling"].includes(boardTask.title)) await hold;
      if (boardTask.title === "lead") await new Promise<void>(resolve => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
      return "ok";
    },
  });
  const create = (name: string, parentAgentId = "root", parentDepth = 0, role: "lead"|"worker" = "worker") =>
    swarm.createAgent({name, parentAgentId, parentDepth, role, capabilities: ["read"], systemPrompt: name});
  const publish = (title: string, assigneeAgentId: string, publisherAgentId = "root") =>
    swarm.publishTask({ title, assigneeAgentId, publisherAgentId, instruction: title });
  const lead = publish("lead", create("lead", "root", 0, "lead").id);
  const sibling = publish("sibling", create("sibling").id);
  const queuedWorker = create("queued");
  const queued = publish("queued", queuedWorker.id);
  expect(queued.status).toBe("claimed");
  expect(swarm.stopTask(queued.id).status).toBe("requested");
  expect(queued.status).toBe("cancelled");
  const next = publish("next", queuedWorker.id);
  for (let spin = 0; spin < 20 && !entered.has("child"); spin++) await Promise.resolve();
  expect(entered.has("child")).toBe(true);
  expect(swarm.stopTask(lead.id).status).toBe("requested");
  expect(entered.get("child")?.aborted).toBe(true);
  expect(entered.get("sibling")?.aborted).toBe(false);
  await Promise.resolve();
  expect(lead.status).toBe("running");
  release();
  await swarm.drain();
  const child = swarm.snapshot().tasks.find(task => task.title === "child");
  expect(child?.status).toBe("cancelled");
  expect([lead.status, sibling.status, next.status]).toEqual(["cancelled", "completed", "completed"]);
  expect(entered.has("queued")).toBe(false);
});

it("bounds, deduplicates and drops target-only steer envelopes without recording their text", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events: Array<Record<string, unknown>> = [];
  const swarm = new EphemeralAgentSwarm({
    taskId: "parent", broadcast: event => events.push(event), resolveScopedTools: () => ({}),
    runSubagent: async () => { await gate; return "done"; }
  });
  const post = (title: string) => {
    const worker = swarm.createAgent({name: title, parentAgentId: "root", parentDepth: 0, capabilities: ["read"], systemPrompt: title});
    return swarm.publishTask({ title, instruction: title, assigneeAgentId: worker.id, publisherAgentId: "root" });
  };
  try {
    const a = post("A"), b = post("B");
    await Promise.resolve();
    expect(swarm.steerTask(a.id, "a", "private instruction").status).toBe("not_active");
    swarm.setSteerSupported(a.id, true);
    expect(swarm.steerTask(a.id, "a", "private instruction").status).toBe("queued");
    expect(swarm.steerTask(a.id, "a", "different").status).toBe("duplicate");
    expect(swarm.steerTask(a.id, "b", "another private instruction").status).toBe("queued");
    expect(swarm.steerTask(a.id, "c", "third").status).toBe("queued");
    expect(swarm.steerTask(a.id, "d", "overflow").status).toBe("queue_full");
    expect(swarm.takeSteerInput(b.id)).toEqual([]);
    expect(swarm.takeSteerInput(a.id)).toEqual([
      {requestId:"a",text:"private instruction"},{requestId:"b",text:"another private instruction"}, {requestId:"c",text:"third"}
    ]);
    expect(swarm.takeSteerInput(a.id)).toEqual([]);
    swarm.markSteerDelivered(a.id, ["a"]);
    expect(swarm.stopTask(a.id).status).toBe("requested");
    swarm.markSteerDelivered(a.id, ["b"]);
    expect(events.filter(event => String(event.type).includes("_steer_")).map(event => [event.type, event.requestId]))
      .toEqual([
        ["ephemeral.task_steer_queued","a"],["ephemeral.task_steer_queued","b"],["ephemeral.task_steer_queued","c"],
        ["ephemeral.task_steer_delivered","a"],["ephemeral.task_steer_dropped","b"],["ephemeral.task_steer_dropped","c"]
      ]);
    expect(JSON.stringify(events)).not.toContain("private instruction");
  } finally { release(); await swarm.drain(); swarm.destroyAll(); }
});

it("on owner change drops pending inputs and stops only branches which already loaded them", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const signals = new Map<string, AbortSignal>();
  let authorized = true;
  const swarm = new EphemeralAgentSwarm({ taskId: "parent", allowSteering: () => authorized,
    broadcast: () => {}, resolveScopedTools: () => ({}),
    runSubagent: async ({ boardTask, abortSignal }) => { signals.set(boardTask.title, abortSignal); await gate; return "ok"; }
  });
  try {
    const post = (title: string) => {
      const worker = swarm.createAgent({ name: title, parentAgentId: "root", parentDepth: 0, capabilities: ["read"], systemPrompt: title });
      return swarm.publishTask({ title, instruction: title, assigneeAgentId: worker.id, publisherAgentId: "root" });
    };
    const a = post("A"), b = post("B");
    await Promise.resolve();
    swarm.setSteerSupported(a.id, true);
    swarm.setSteerSupported(b.id, true);
    expect(swarm.steerTask(a.id, "first", "owner text").status).toBe("queued");
    expect(swarm.takeSteerInput(a.id)).toHaveLength(1);
    expect(swarm.steerTask(b.id, "second", "pending old text").status).toBe("queued");
    authorized = false;
    expect(swarm.takeSteerInput(b.id)).toEqual([]);
    swarm.revokeSteering();
    expect(signals.get("A")?.aborted).toBe(true);
    expect(signals.get("B")?.aborted).toBe(false);
    authorized = true;
    expect(swarm.takeSteerInput(b.id)).toEqual([]);
  } finally { release(); await swarm.drain(); swarm.destroyAll(); }
});

it("rejects capabilities beyond the publisher and inherits its exact tool whitelist into a child", async () => {
  const available = { "fs.readFile": {} as never, "fs.searchCode": {} as never, "pty.execCommand": {} as never };
  const seen: string[][] = [];
  const swarm = new EphemeralAgentSwarm({ taskId: "scope", broadcast: () => {}, resolveScopedTools: () => available,
    runSubagent: async ({ tools }) => { seen.push(Object.keys(tools)); return "checked"; }
  });
  const tools = swarm.createToolsForAgent({ agentId: "root", depth: 0, canDelegate: true,
    capabilityCeiling: ["read"], systemToolCeiling: new Set(["fs.readFile"]) });
  const create = tools["agent.create"];
  const call = { toolCallId: "t", messages: [] };
  expect(create.parameters.safeParse({ name: "Worker", systemPrompt: "check", capabilities: ["terminal"] }).success).toBe(false);
  expect(await create.execute!({ name: "Worker", systemPrompt: "check", capabilities: ["terminal"] }, call)).toHaveProperty("error");
  const worker = await create.execute!({ name: "Reader", systemPrompt: "check", capabilities: ["read"] }, call) as { agentId: string };
  swarm.publishTask({ title: "check", instruction: "read", publisherAgentId: "root", assigneeAgentId: worker.agentId });
  await swarm.drain();
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain("fs.readFile");
  expect(seen[0]).not.toContain("fs.searchCode");
  expect(seen[0]).not.toContain("pty.execCommand");
});

it("signals truncation in waitTasks and lets the publisher read full child deliverables via agent.readHandoff", async () => {
  const fullChild = "[7] START\n" + "核验明细内容".repeat(600) + "\n[11] END";
  const swarm = new EphemeralAgentSwarm({
    taskId: "pub-handoff", broadcast: () => {}, resolveScopedTools: () => ({}),
    runSubagent: async () => ({ output: "raw", deliverable: fullChild })
  });
  try {
    const tools = swarm.createToolsForAgent({ agentId: "root", depth: 0, canDelegate: true, capabilityCeiling: ["read"] });
    const call = { toolCallId: "t", messages: [] };
    const worker = await tools["agent.create"].execute!({ name: "Verifier", role: "worker", systemPrompt: "verify", capabilities: ["read"] }, call) as { agentId: string };
    const pub = await tools["agent.publishTask"].execute!({ title: "verify batch", instruction: "verify", assigneeAgentId: worker.agentId }, call) as { boardTaskId: string };
    const waited = await tools["agent.waitTasks"].execute!({ taskIds: [pub.boardTaskId] }, call) as {
      tasks: Array<{ id: string; outputTruncated?: boolean; totalOutputChars?: number; readHandoffHint?: string }>;
    };
    expect(waited.tasks[0]).toMatchObject({ id: pub.boardTaskId, outputTruncated: true, totalOutputChars: Array.from(fullChild).length });
    expect(waited.tasks[0].readHandoffHint).toContain("agent_readHandoff");
    const page = await tools["agent.readHandoff"].execute!({ dependencyId: pub.boardTaskId, offset: 0, limit: 6000 }, call) as {
      text: string; nextOffset: number | null;
    };
    expect(page.text).toBe(fullChild);
    expect(page.nextOffset).toBeNull();
  } finally { swarm.destroyAll(); }
});
