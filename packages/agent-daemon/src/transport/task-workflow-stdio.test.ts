import type { WorkflowControlState, WorkflowRetry } from "@myagent/protocol-sdk";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { devNull } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

type Event = { type: string; status?: string; source?: string; attemptId?: string; round?: number;
  nodeId?: string; skipped?: boolean; skippedByUser?: boolean; autoSkipped?: boolean; control?: WorkflowControlState; retry?: WorkflowRetry; change?: { state: string }; plan?: typeof plan };

const step = (id: string, title: string, dependsOn: string[] = []) => ({
  id, title, instruction: "只读核对 " + title, dependsOn, expertId: "general-assistant",
  writePaths: [] as string[], isVerificationStep: false
});
const plan = { goalSummary: "核对图层和样式", nodes: [
  step("layers", "检查图层"), step("styles", "检查样式"), step("merge", "归纳结论", ["layers", "styles"])
] };

// Exercise the real stdio daemon, scheduler, model adapter, SQLite replay and
// late text-only response. Only the local HTTP model replies are fixtures.
it.each(["skip", "unskip", "autoSkip", "revise", "retry", "finish", "cancel", "bot", "tool", "fallback", "approval", "followUp", "report", "audit"] as const)(
  "runs a generated desktop workflow end to end: %s", async scenario => {
  const gitEnv = { GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@invalid",
    GIT_COMMITTER_EMAIL: "test@invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull };
  const daemon = await startIsolatedDaemon({ transport: "stdio", executable: process.env.OCIRA_TEST_SIDECAR,
    env: { ...gitEnv, MYAGENT_ORCHESTRATOR_MODE: "auto", MAX_NODES_PER_TASK: "2" } });
  const requests: string[] = [];
  const textOnly = scenario === "report" || scenario === "audit";
  const advertisedTools: string[] = [];
  const invalidPlan = scenario === "fallback" || scenario === "approval";
  let plans = 0;
  const suggestions: string[] = [];
  const guidance = "先逐一核对图层名称与层级，再列出未匹配的图层。";
  const held = new Map<string, () => void>();
  const model = "workflow-fixture";
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString());
    if (!body.stream) {
      const name = body.tools?.[0]?.function.name;
      const advise = name === "suggest_workflow_step" || JSON.stringify(body.messages).includes("起草当前步骤");
      if (advise) suggestions.push(JSON.stringify(body.messages));
      if (!advise) plans++;
      const data = advise ? { guidance } : invalidPlan ? {
        ...plan, nodes: [step("layers", "INVALID_GRAPH", ["merge"]), step("merge", "汇总", ["layers"])]
      } : textOnly ? {
        ...plan, nodes: plan.nodes.map(node => node.id !== "merge" ? node : {
          ...node, isVerificationStep: true, instruction: scenario === "audit" ? "执行静态代码审计" : "汇总以上结论并生成中文报告"
        })
      } : plan;
      const message = name ? { role: "assistant", content: null,
        tool_calls: [{ id: "plan", type: "function", function: { name, arguments: JSON.stringify(data) } }] }
        : { role: "assistant", content: JSON.stringify(data) };
      res.setHeader("content-type", "application/json").end(JSON.stringify({
        id: "plan", object: "chat.completion", created: 1, model,
        choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }]
      }));
      return;
    }
    const text = JSON.stringify(body.messages);
    for (const entry of body.tools ?? []) advertisedTools.push(entry.function.name);
    requests.push(text);
    const title = /【当前子任务目标】([^\\]+)/u.exec(text)?.[1] ?? "";
    const finish = () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (delta: object, finish_reason: string | null) =>
        res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
      const fail = ["autoSkip", "retry", "finish"].includes(scenario) && title === "检查图层" && !text.includes("LAYER_REVISION");
      const read = scenario === "tool" && title === "检查图层" && !text.includes("new.txt");
      if (read) {
        const filePath = text.includes("LAYER_REVISION") ? "new.txt" : "old.txt";
        emit({ role: "assistant" }, null);
        emit({ tool_calls: [{ index: 0, id: "read_" + requests.length, type: "function",
          function: { name: "fs_readFile", arguments: JSON.stringify({ filePath }) } }] }, null);
      } else {
        emit({ role: "assistant", content: fail ? "  " : text.includes("LAYER_REVISION") ? "图层已核实。新版交接。" : "已核对，记录完整。" }, null);
      }
      emit({}, read ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    };
    if (title.startsWith("检查") && !held.has(title)) held.set(title, finish);
    else finish();
  });
  try {
    if (scenario === "tool") {
      writeFileSync(join(daemon.workspace, "old.txt"), "STALE_CONTENT");
      writeFileSync(join(daemon.workspace, "new.txt"), "CURRENT_CONTENT");
    }
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    await daemon.rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow: 32768,
      capabilities: ["tool_use", "coding", "reasoning"] });
    await daemon.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + port + "/v1", actualModelName: model, apiKey: "fixture" });
    const task = { prompt: "只读核对图层和样式，然后给出报告" + (textOnly ? "。不要调用工具。" : ""), autoWorkflow: true };
    const expertId = "expert-frontend-engineer";
    const startBot = async () => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: daemon.workspace, env: { ...process.env, ...gitEnv } });
      git("init", "-q", "-b", "main");
      git("commit", "--allow-empty", "-qm", "init");
      const { id: botId } = await daemon.rpc<{ id: string }>("bot.create", {
        name: "前端", expertId, preferredModelId: model, projectPath: daemon.workspace, approvalMode: "policy"
      });
      return daemon.rpc<{ taskId: string }>("bot.task.create", { ...task, botId, projectPath: daemon.workspace });
    };
    const botTask = ["bot", "retry", "finish"].includes(scenario);
    const { taskId } = botTask ? await startBot() : await daemon.rpc<{ taskId: string }>("task.start", {
      ...task, workspace: daemon.workspace, isolation: "local", preferredModelId: model, strict: true,
      requirePlanApproval: scenario === "approval"
    });
    const replay = async () => (await daemon.rpc<{ events: { event: Event }[] }>("task.events", { taskId })).events.map(r => r.event);
    const terminal = async () => (await replay()).find(e => e.type === "task.finished")?.status;
    if (invalidPlan) {
      await expect.poll(terminal, { timeout: 12_000 }).toBe(scenario === "fallback" ? "completed" : "failed");
      const events = await replay();
      expect(plans).toBe(2);
      expect(requests).toHaveLength(scenario === "fallback" ? 1 : 0);
      expect(requests.join("")).not.toContain("INVALID_GRAPH");
      const graph = events.find(e => e.type === "dag.plan_created");
      if (scenario === "fallback") {
        expect(graph?.source).toBe("fallback");
        expect(graph?.plan?.nodes).toHaveLength(1);
        expect(graph?.plan?.nodes[0].instruction).toContain(task.prompt);
      } else {
        expect(graph).toBeUndefined();
        expect(events.some(e => e.type === "dag.workflow_ready" || e.type === "plan.review_required")).toBe(false);
      }
      return;
    }
    await expect.poll(async () => held.size === 2 ? "ready" : (await replay()).find(e => e.type === "task.finished")?.status,
      { timeout: 10_000 }).toBe("ready");
    const events = await replay();
    if (textOnly) {
      const graph = events.find(e => e.type === "dag.plan_created");
      expect(graph?.source).toBe("agent");
      expect(graph?.plan?.nodes.at(-1)?.isVerificationStep).toBe(scenario === "audit");
      for (const finish of held.values()) finish();
      await expect.poll(terminal, { timeout: 10_000 }).toBe(scenario === "report" ? "completed" : "failed");
      expect((await replay()).flatMap(e => e.control?.retryable ?? [])).toEqual([]);
      expect(advertisedTools).toEqual([]);
      return;
    }
    const expectedPlan = botTask ? { ...plan, nodes: plan.nodes.map(node => ({ ...node, expertId })) } : plan;
    expect(events.find(e => e.type === "dag.plan_created")).toMatchObject({ source: "agent", plan: expectedPlan });
    const attemptId = events.find(e => e.type === "dag.workflow_ready")?.attemptId;
    expect(attemptId).toBeTruthy();
    const identity = { taskId, attemptId, round: 1 };
    const control = (action: string, expectedVersion: number, patch = {}) =>
      daemon.rpc<WorkflowControlState>("task.workflow.control", { ...identity, action, expectedVersion, ...patch });
    expect(events.find(e => e.type === "dag.workflow_ready")?.control).toEqual({
      paused: false, version: 0, retryable: [], ...(!botTask && { scheduledSkips: [] })
    });
    if (scenario === "skip" || scenario === "unskip") {
      const target = { nodeId: "merge", expectedRevision: 0 };
      await expect(control("skip", 0, { ...target, nodeId: "layers" })).rejects.toThrow();
      await expect(control("skip", 0, { ...target, expectedRevision: 1 })).rejects.toThrow();
      expect(await control("skip", 0, target)).toMatchObject({ version: 1, scheduledSkips: ["merge"] });
      await expect(control("skip", 1, target)).rejects.toThrow();
      await expect(control("unskip", 0, target)).rejects.toThrow();
      expect((await replay()).some(e => e.nodeId === "merge")).toBe(false);
      if (scenario === "unskip") {
        expect(await control("unskip", 1, target)).toMatchObject({ version: 2, scheduledSkips: [] });
      }
      for (const finish of held.values()) finish();
      await expect.poll(terminal, { timeout: 6_000 }).toBe("completed");
      const trace = await replay();
      const merge = trace.filter(e => e.nodeId === "merge");
      if (scenario === "skip") {
        expect(merge).toEqual([expect.objectContaining({ skipped: true, skippedByUser: true })]);
        expect(requests).toHaveLength(2);
        for (const id of ["layers", "styles"]) expect(trace.indexOf(merge[0])).toBeGreaterThan(
          trace.findIndex(e => e.nodeId === id && e.status === "completed"));
      } else {
        expect(merge.at(-1)?.status).toBe("completed");
        expect(requests).toHaveLength(3);
      }
      expect(trace.flatMap(e => e.control?.retryable ?? [])).toEqual([]);
      return;
    }
    if (scenario === "autoSkip") {
      await daemon.rpc("task.followUp", { taskId, autoWorkflow: true, preferredModelId: model,
        prompt: "只读核对图层和样式 LAYER_REVISION，然后给出新报告" });
      for (const finish of held.values()) finish();
      await expect.poll(terminal, { timeout: 6_000 }).toBe("completed");
      const trace = await replay();
      expect(trace.some(e => e.type === "task.round_settled" && e.status === "failed")).toBe(true);
      expect(trace.filter(e => e.type === "task.follow_up")).toHaveLength(1);
      expect(trace.some(e => e.nodeId === "layers" && e.status === "failed" && e.autoSkipped && !e.skipped)).toBe(true);
      expect(trace.some(e => e.nodeId === "merge" && e.skipped && !e.skippedByUser)).toBe(true);
      expect(trace.some(e => e.nodeId === "styles" && e.status === "completed")).toBe(true);
      expect(trace.flatMap(e => e.control?.retryable ?? [])).toEqual([]);
      expect(trace.flatMap(e => e.retry ?? [])).toEqual([]);
      expect(requests.filter(t => t.includes("【当前子任务目标】检查图层") && !t.includes("LAYER_REVISION"))).toHaveLength(1);
      return;
    }
    if (scenario === "followUp") {
      for (const finish of held.values()) finish();
      await expect.poll(terminal, { timeout: 10_000 }).toBe("completed");
      held.clear();
      const firstTurn = await replay();
      await daemon.rpc("task.followUp", { taskId, autoWorkflow: true, preferredModelId: model,
        prompt: "重新只读核对图层和样式，然后生成另一份报告" });
      await expect.poll(() => held.size, { timeout: 10_000 }).toBe(2);
      const secondTurn = async () => (await replay()).slice(firstTurn.length);
      const ready = (await secondTurn()).find(e => e.type === "dag.workflow_ready");
      expect(ready).toMatchObject({ round: 2, control: { version: 0, paused: false } });
      expect(ready?.attemptId).toBeTruthy();
      expect(ready?.attemptId).not.toBe(attemptId);
      await expect(control("pause", 0)).rejects.toThrow();
      const revise = (patch = {}) => daemon.rpc("task.workflow.revise", {
        taskId, attemptId: ready?.attemptId, round: 2, nodeId: "r2_merge", instruction: "只汇总 SECOND_TURN",
        expectedRevision: 0, ...patch
      });
      await expect(revise({ nodeId: "merge" })).rejects.toThrow();
      await expect(revise({ attemptId })).rejects.toThrow();
      expect(await revise()).toMatchObject({ state: "applied", revision: 1 });
      for (const finish of held.values()) finish();
      await expect.poll(async () => (await secondTurn()).find(e => e.type === "task.finished")?.status,
        { timeout: 10_000 }).toBe("completed");
      expect(requests.at(-1)).toContain("SECOND_TURN");
      expect(requests.slice(0, -1).join("")).not.toContain("SECOND_TURN");
      expect((await replay()).slice(0, firstTurn.length)).toEqual(firstTurn);
      expect((await secondTurn()).filter(e => e.type === "dag.node_revised").map(e => e.nodeId)).toEqual(["r2_merge"]);
      return;
    }
    await expect(control("pause", 0, { attemptId: "stale" })).rejects.toThrow();
    await expect(control("pause", 0, { round: 2 })).rejects.toThrow();
    await expect(control("pause", 0, { expertId: "other" })).rejects.toThrow();
    expect(await control("pause", 0)).toMatchObject({ paused: true, version: 1 });
    await expect(control("resume", 0)).rejects.toThrow("状态已变化");
    if (scenario === "cancel") {
      for (const finish of held.values()) finish();
      await daemon.rpc("task.cancel", { taskId });
      await expect.poll(terminal, { timeout: 10_000 }).toBe("cancelled");
      expect(requests).toHaveLength(2);
      await expect(control("resume", 1)).rejects.toThrow("当前执行");
      return;
    }
    if (scenario === "retry" || scenario === "finish") {
      for (const finish of held.values()) finish();
      await control("resume", 1);
      await expect.poll(async () => (await replay()).filter(e => e.control).at(-1)?.control?.retryable, { timeout: 10_000 })
        .toEqual(["layers"]);
      await expect.poll(async () => (await replay()).some(e => e.nodeId === "styles" && e.status === "completed")).toBe(true);
      expect((await replay()).some(e => e.nodeId === "merge" || e.type === "task.finished")).toBe(false);
      const retry = { nodeId: "layers", expectedRevision: 0 };
      const advise = (patch = {}) => daemon.rpc("task.workflow.suggest", { ...identity, ...retry, expectedVersion: 3, ...patch });
      await expect(advise({ nodeId: "styles" })).rejects.toThrow();
      await expect(advise({ instruction: "override" })).rejects.toThrow();
      await expect(advise({ expectedVersion: 0 })).rejects.toThrow();
      expect(suggestions).toEqual([]);
      if (scenario === "retry") {
        await expect(advise()).resolves.toEqual({ guidance });
        expect(suggestions).toHaveLength(1);
        expect(suggestions[0]).toContain("检查图层");
        expect(suggestions[0]).not.toContain("检查样式");
        expect((await replay()).filter(e => e.control).at(-1)?.control?.version).toBe(3);
        expect((await replay()).some(e => e.type === "dag.node_revised")).toBe(false);
      }
      await expect(control("retry", 3, { ...retry, nodeId: "styles" })).rejects.toThrow();
      await expect(control("retry", 3, { ...retry, expectedRevision: 1 })).rejects.toThrow();
      if (scenario === "finish") {
        await control("finish", 3);
        await expect.poll(terminal, { timeout: 10_000 }).toBe("failed");
        expect((await replay()).some(e => e.nodeId === "merge" && e.skipped)).toBe(true);
        expect(requests).toHaveLength(2);
        return;
      }
      expect(await control("retry", 3, retry)).toMatchObject({ version: 4, retryable: [] });
      await expect.poll(async () => (await replay()).filter(e => e.control).at(-1)?.control?.version, { timeout: 10_000 }).toBe(5);
      await expect(control("retry", 3, retry)).rejects.toThrow("状态已变化");
      await control("retry", 5, { ...retry, instruction: "只读核对 LAYER_REVISION" });
      await expect.poll(terminal, { timeout: 10_000 }).toBe("completed");
      expect(requests).toHaveLength(5);
      expect(requests[2]).toContain("第 2 次尝试");
      expect(requests[3]).toContain("LAYER_REVISION");
      expect(requests[4]).toContain("新版交接");
      expect(requests.filter(text => text.includes("【当前子任务目标】检查样式"))).toHaveLength(1);
      expect((await replay()).flatMap(e => e.retry ?? [])).toEqual([
        { nodeId: "layers", attempt: 2 },
        { nodeId: "layers", attempt: 3, change: { state: "applied", revision: 1, instruction: "只读核对 LAYER_REVISION" } }
      ]);
      return;
    }
    const target = { taskId, attemptId, round: 1, nodeId: "layers", expectedRevision: 0, instruction: "只读核对 LAYER_REVISION" };
    const edit = (patch: object) => daemon.rpc("task.workflow.revise", { ...target, ...patch });
    for (const wrong of [{ attemptId: "old" }, { round: 2 }, { nodeId: "gone" }, { instruction: " " }, { writePaths: ["x"] }]) {
      await expect(edit(wrong)).rejects.toThrow();
    }
    expect(await edit({})).toMatchObject({ state: "queued", revision: 1 });
    await expect(edit({})).rejects.toThrow("已更新");
    expect(await edit({ nodeId: "merge", instruction: "汇总 MERGE_REVISION" })).toMatchObject({ state: "applied", revision: 1 });
    expect(requests).toHaveLength(2);
    for (const finish of held.values()) finish();
    await control("resume", 1);
    await expect.poll(terminal, { timeout: 10_000 }).toBe("completed");
    expect(requests).toHaveLength(scenario === "tool" ? 5 : 4);
    expect(requests[2]).toContain("LAYER_REVISION");
    expect(requests[2]).not.toContain("MERGE_REVISION");
    if (scenario === "tool") {
      // The old proposal crossed the pause boundary. It must not execute
      // after a user edit, while a fresh read in the same scope still works.
      expect(requests[2]).toContain("本次调用未执行");
      expect(requests.join("")).not.toContain("STALE_CONTENT");
      expect(requests[3]).toContain("CURRENT_CONTENT");
    }
    expect(requests.at(-1)).toContain("MERGE_REVISION");
    expect(requests.at(-1)).toContain("新版交接");
    expect(requests.at(-1)).not.toContain("LAYER_REVISION");
    expect((await replay()).filter(e => e.type === "dag.node_revised").map(e => [e.nodeId, e.change?.state]))
      .toEqual([["layers", "queued"], ["merge", "applied"], ["layers", "applied"]]);
    await expect(edit({ expectedRevision: 1 })).rejects.toThrow("当前执行");
  } finally {
    server.closeAllConnections();
    server.close();
    await daemon.stop();
  }
}, 35_000);
