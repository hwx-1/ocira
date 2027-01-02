import os from "node:os";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import { DEFAULT_GENERAL_EXPERT_ID, TaskInputSchema } from "@myagent/protocol-sdk";
import { expect, it, vi } from "vitest";
import { MultiExpertDagOrchestrator, type DagEngineHooks } from "../dag-engine.js";
import { engineSettings } from "../../system/settings.js";
import type { WorkflowServices } from "./services.js";
import { guardNativeLaunch, singleInvocation } from "./node-tools.js";
import { assessVerification, classifyToolReceipt } from "../dependency-handoff.js";
import { interactiveRetry, requestedCommandSettled } from "../operation-evidence.js";

it("keeps setup probes available without launching a second live desktop", async () => {
  const invoke = vi.fn(async (_args: { command: string }) => ({ status: "running", jobId: "ours" }));
  const failed = vi.fn(() => false);
  const terminal = guardNativeLaunch(tool({ parameters: z.object({ command: z.string() }), execute: invoke }),
    "pnpm desktop:dev", failed);
  const call = (command: string) => terminal.execute!({ command }, { toolCallId: "t", messages: [] });
  for (const cmd of ['export TMPDIR="$HOME/tmp"; mkdir -p "$TMPDIR"\npnpm desktop:dev > dev.log 2>&1\necho "exit=$?"',
    'pnpm desktop:dev | tee dev.log', 'bash -lc "pnpm desktop:dev; true"']) {
    expect(await call(cmd)).toMatchObject({ code: "COMMAND_SCOPE" });
  }
  expect(invoke).not.toHaveBeenCalled();
  const first = call("source /tmp/env.sh && pnpm desktop:dev");
  expect(await call("pnpm desktop:dev")).toMatchObject({ code: "ALREADY_DISPATCHED" });
  await first;
  await call("cargo -V");
  expect(await call("pnpm desktop:dev")).toMatchObject({ code: "ALREADY_DISPATCHED" });
  expect(failed).toHaveBeenCalledWith("ours");
  expect(invoke).toHaveBeenCalledTimes(2);
  failed.mockReturnValue(true);
  await call("pnpm desktop:dev");
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("reserves a requested action before approval and keeps duplicate refusals out of its evidence", async () => {
  const invoke = vi.fn(async (_args: { command: string }) => ({ output: "done", exitCode: 0 }));
  const terminal = singleInvocation(tool({ parameters: z.object({ command: z.string() }), execute: invoke }), "./apply");
  const call = (command: string) => terminal.execute!({ command }, { toolCallId: "t", messages: [] });
  expect(await call("./apply; echo $?")).toMatchObject({ code: "COMMAND_SCOPE" });
  expect(await call("./apply || true")).toMatchObject({ code: "COMMAND_SCOPE" });
  expect(invoke).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([call("./apply"), call("./apply")]);
  expect(invoke).toHaveBeenCalledOnce();
  expect(second).toMatchObject({ code: "ALREADY_DISPATCHED" });
  const receipts = [first, second].map(result => classifyToolReceipt("pty_execCommand", "./apply", result));
  expect(assessVerification("[VERIFY_PASSED]", "执行 ./apply", receipts, { kind: "operation" }).passed).toBe(true);
});

it("allows an initialized shell to resolve an unavailable command without replaying a rejected execution", async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ exitCode: 127, output: "zsh: command not found: tool" })
    .mockResolvedValueOnce({ exitCode: -1, status: "rejected" });
  const terminal = singleInvocation(tool({ parameters: z.object({ command: z.string() }), execute: invoke }), "tool setup");
  const call = (command: string) => terminal.execute!({ command }, { toolCallId: "t", messages: [] });
  const first = await call("tool setup");
  expect(first).toMatchObject({ exitCode: 127, shellRetry: true, retryCommand: "zsh -lic 'tool setup'" });
  const receipts = [classifyToolReceipt("pty_execCommand", "tool setup", first)];
  expect(requestedCommandSettled(receipts, "tool setup")).toBe(false);
  expect(await call("tool setup")).toMatchObject({ code: "COMMAND_SCOPE" });
  expect(await call("source other && tool setup")).toMatchObject({ code: "COMMAND_SCOPE" });
  const wrapper = "zsh -lic 'tool setup'";
  const rejected = await call(wrapper);
  expect(rejected).toMatchObject({ status: "rejected" });
  receipts.push(classifyToolReceipt("pty_execCommand", wrapper, rejected));
  expect(requestedCommandSettled(receipts, "tool setup")).toBe(true);
  expect(await call("tool setup")).toMatchObject({ code: "ALREADY_DISPATCHED" });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("distinguishes a missing requested executable from a script that already ran and failed internally", async () => {
  const retry = (output: string, cmd = "tool setup") => interactiveRetry(cmd, { output, exitCode: 127 });
  expect(retry("zsh:1: command not found: tool\r\n")).toBe("zsh -lic 'tool setup'");
  expect(retry("/bin/bash: line 1: tool: command not found")).toBe("bash -lic 'tool setup'");
  expect(retry("zsh:1: command not found: dependency")).toBeUndefined();
  expect(retry("changed files\nzsh:1: command not found: tool")).toBeUndefined();
  expect(retry("zsh:1: command not found: tool", "tool setup; echo ok")).toBeUndefined();
  const invoke = vi.fn().mockResolvedValue({ exitCode: 127, output: "zsh:1: command not found: dependency" });
  const terminal = singleInvocation(tool({ parameters: z.object({ command: z.string() }), execute: invoke }), "tool setup");
  const call = (command: string) => terminal.execute!({ command }, { toolCallId: "t", messages: [] });
  const failed = await call("tool setup");
  expect(requestedCommandSettled([classifyToolReceipt("pty_execCommand", "tool setup", failed)], "tool setup")).toBe(true);
  expect(await call("zsh -lic 'tool setup'")).toMatchObject({ code: "ALREADY_DISPATCHED" });
  expect(invoke).toHaveBeenCalledOnce();
});

it("unlocks one escalated retry after a sandbox denial on a requested real-device command without allowing repeated sandbox spins", async () => {
  const cmd = "xcrun devicectl list devices";
  const invoke = vi.fn()
    .mockResolvedValueOnce({
      exitCode: 1,
      output: "CoreDeviceService denied\n[SandboxDenied:host-service]",
      sandboxDenied: true,
      denialCategory: "host-service",
      sandboxHint: "真机验证需要本机环境"
    })
    .mockResolvedValueOnce({ exitCode: 0, output: "iPhone 16 Pro (connected)", escalated: true });
  const terminal = singleInvocation(
    tool({ parameters: z.object({ command: z.string(), escalated: z.boolean().optional(), justification: z.string().optional() }), execute: invoke }),
    cmd
  );
  const call = (args: { command: string; escalated?: boolean; justification?: string }) =>
    terminal.execute!(args, { toolCallId: "dev", messages: [] });

  // 1. Sandbox-first attempt hits Seatbelt denial -> unlocks one-shot escalationRetry
  const first = await call({ command: cmd });
  expect(first).toMatchObject({ sandboxDenied: true, escalationRetry: true });
  const receipts = [classifyToolReceipt("pty_execCommand", cmd, first)];
  expect(requestedCommandSettled(receipts, cmd)).toBe(false);

  // 2. Retrying inside sandbox without escalated=true is rejected
  expect(await call({ command: cmd })).toMatchObject({ code: "COMMAND_SCOPE" });

  // 3. Escalated retry succeeds once and settles operation verification
  const second = await call({ command: cmd, escalated: true, justification: "需要连接 USB 真机并访问 CoreDevice" });
  expect(second).toMatchObject({ exitCode: 0, escalated: true });
  receipts.push(classifyToolReceipt("pty_execCommand", cmd, second));
  expect(requestedCommandSettled(receipts, cmd)).toBe(true);
  expect(assessVerification("[VERIFY_PASSED]", `执行 ${cmd} 检查真机`, receipts, { kind: "operation", requestedCommand: cmd }).passed).toBe(true);

  // 4. Cannot invoke a third time
  expect(await call({ command: cmd, escalated: true, justification: "again" })).toMatchObject({ code: "ALREADY_DISPATCHED" });
  expect(invoke).toHaveBeenCalledTimes(2);

  // 5. Sensitive credential read denials never unlock escalationRetry
  const secretInvoke = vi.fn().mockResolvedValueOnce({ exitCode: 1, sandboxDenied: true, denialCategory: "filesystem-read" });
  const secretTerm = singleInvocation(tool({ parameters: z.object({ command: z.string(), escalated: z.boolean().optional() }), execute: secretInvoke }), cmd);
  const denied = await secretTerm.execute!({ command: cmd }, { toolCallId: "sec", messages: [] });
  expect((denied as { escalationRetry?: boolean }).escalationRetry).toBeUndefined();
  expect(await secretTerm.execute!({ command: cmd, escalated: true }, { toolCallId: "sec2", messages: [] })).toMatchObject({ code: "ALREADY_DISPATCHED" });
});

function harness(runAgentLoop: NonNullable<DagEngineHooks["runAgentLoop"]>, options: {
  clarify?: boolean; verify?: boolean; coordinatedStep?: boolean; resolveTools?: WorkflowServices["resolveTools"];
  group?: "analysis" | "verify"; inspectTerminalJob?: DagEngineHooks["inspectTerminalJob"];
  outputs?: string[]; declared?: boolean;
  verifyWorkspaceChecks?: DagEngineHooks["verifyWorkspaceChecks"];
  getCheckInvocation?: DagEngineHooks["getCheckInvocation"];
} = {}) {
  const events: Record<string, unknown>[] = [];
  const onTurnCompleted = vi.fn();
  const command = tool({ parameters: z.object({}), execute: async () => "ok" });
  const tools = { "pty.execCommand": command };
  const settings = engineSettings.get();
  const upsertDagNode = vi.fn();
  const orchestrator = new MultiExpertDagOrchestrator({
    getAllSystemTools: () => tools as ReturnType<DagEngineHooks["getAllSystemTools"]>,
    getTurnIntent: () => options.clarify ? "clarify" : "default",
    verifyWorkspaceChecks: options.verifyWorkspaceChecks,
    getCheckInvocation: options.getCheckInvocation,
    inspectTerminalJob: options.inspectTerminalJob,
    broadcast: event => events.push(event), runAgentLoop, onTurnCompleted
  }, {
    tasks: {
      getTask: () => options.group ? { groupId: "group", prompt: "核对结果" } as ReturnType<WorkflowServices["tasks"]["getTask"]> : undefined,
      getBot: () => undefined, upsertDagNode,
      getTaskRound: () => options.outputs ? { groupStepKind: "edit", prompt: "核对结果", rawPrompt: "开始吧",
        deliveryContract: { inputs: ["README.md"], outputs: options.outputs }, attachmentIds: [] }
        : options.group ? { groupStepKind: options.group, prompt: "核对结果",
        groupEnvironment: { command: "pnpm desktop:dev" }, attachmentIds: [] } :
        options.coordinatedStep ? { groupStepKind: "verify", prompt: "复测布局", attachmentIds: [] } : undefined
    },
    settings: { get: () => ({ ...settings, sandbox: { ...settings.sandbox, mode: "read-only" } }) },
    resolveTools: options.resolveTools ?? (() => ({
      tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools)
    })),
    skills: { skillSources: () => [] }
  });
  vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "test", nodes: [{
    id: "verify", title: options.coordinatedStep ? "核对结果" : "检查", expertId: DEFAULT_GENERAL_EXPERT_ID,
    instruction: options.coordinatedStep ? "核对结果" : "检查结果", dependsOn: [],
    isVerificationStep: !!options.verify
  }, ...(options.declared ? [{
    id: "report", title: "汇总", expertId: DEFAULT_GENERAL_EXPERT_ID, instruction: "汇总检查结果",
    dependsOn: ["verify"], isVerificationStep: false, writePaths: []
  }] : [])] });
  return { orchestrator, events, onTurnCompleted, upsertDagNode, run: () => orchestrator.executeTask("test", "核对结果", os.homedir()) };
}

const answer = (text: string) => ({ fullOutput: text, finalText: text, continuedBody: "", finishReason: "stop" });

it.each(["analysis", "verify"] as const)("retains setup tools only on host-approved verification (%s)", async group => {
  const command = "source /tmp/env.sh && pnpm desktop:dev";
  const stub = tool({ parameters: z.object({}), execute: async () => "ok" });
  const catalog = Object.fromEntries(["pty.execCommand", "job.status", "job.output", "job.kill", "fs.listDir",
    "fs.readFile", "group.readSource", "fs.writeFile", "fs.editFile", "task.spawn", "agent.create", "collab.askBot",
    "create_document"].map(name => [name, stub]));
  const inspectTerminalJob = vi.fn(() => ({ id: "ours", taskId: "test", command, status: "running", exitCode: null, nativeLaunchReady: true }));
  const engine = harness(async ({ tools, node, getStepTools, onSteering, allowWrite }) => {
    expect(allowWrite).toBe(false);
    for (const name of ["fs_listDir", "fs_readFile", "group_readSource"]) expect(tools[name], name).toBeDefined();
    for (const name of ["fs_writeFile", "fs_editFile", "task_spawn", "agent_create", "collab_askBot", "create_document"]) {
      expect(tools[name], name).toBeUndefined();
    }
    for (const name of ["pty_execCommand", "job_status", "job_output", "job_kill"]) {
      expect(Boolean(tools[name]), name).toBe(group === "verify");
    }
    if (group === "analysis") return answer("只读核验完成。");
    node.toolLedger!.push(classifyToolReceipt("pty_execCommand", command, { status: "running", jobId: "ours" }));
    onSteering?.(["不要执行命令。"]);
    expect(getStepTools!().pty_execCommand).toBeUndefined();
    return answer("应用已启动。\n[VERIFY_PASSED]");
  }, { group, inspectTerminalJob, resolveTools: () => ({
    tools: catalog, scopedSystemTools: catalog, dynamicTools: {}, toolNames: Object.keys(catalog)
  }) });
  vi.mocked(engine.orchestrator.planDag).mockResolvedValue({ goalSummary: "核对环境", nodes: [{
    id: "verify", title: "解除 Tauri 运行环境阻塞", expertId: DEFAULT_GENERAL_EXPERT_ID,
    instruction: "核对结果", dependsOn: [], isVerificationStep: false, writePaths: []
  }] });
  await engine.run();
  expect(inspectTerminalJob).toHaveBeenCalledTimes(group === "verify" ? 1 : 0);
});

it.each([0, 1])("gates the dependent step on the actual test exit after fixing PATH (exit %i)", async exitCode => {
  const downstream = vi.fn();
  const engine = harness(async ({ node }) => {
    if (node.id === "publish") {
      downstream();
      return answer("已回读远端状态。");
    }
    node.toolEventsObservable = true;
    node.toolLedger!.push(classifyToolReceipt("pty_execCommand", "node -v", { exitCode: 127 }),
      classifyToolReceipt("pty_execCommand",
        "export PATH=$HOME/.nvm/versions/node/v22.19.0/bin:$PATH; cd apps/ios && node --import tsx --test test/*.test.ts",
        { exitCode }));
    return answer("测试通过。\n[VERIFY_PASSED]");
  });
  const check = { id: "tests", title: "核验测试", instruction: "运行相关测试", expertId: DEFAULT_GENERAL_EXPERT_ID,
    dependsOn: [], isVerificationStep: true };
  vi.mocked(engine.orchestrator.planDag).mockResolvedValue({ goalSummary: "测试后推送", nodes: [
    check, { ...check, id: "publish", title: "推送", instruction: "推送并回读", dependsOn: ["tests"], isVerificationStep: false }
  ] });
  if (exitCode) await expect(engine.run()).rejects.toThrow();
  else await engine.run();
  expect(downstream).toHaveBeenCalledTimes(exitCode ? 0 : 1);
});

it.each([true, false])("preserves citation evidence and only suggests lookup when search is available (%s)", async enabled => {
  const prompts: string[] = [];
  const table = "|编号|证据|\n|---|---|\n|1|https://example.org/record|";
  const tools: Record<string, CoreTool> = enabled
    ? { "browser.search": tool({ parameters: z.object({}), execute: async () => [] }) } : {};
  const engine = harness(async ({ prompt }) => {
    prompts.push(prompt);
    return answer(prompts.length === 1 ? "前".repeat(1600) + "\n" + table + "\n" + "后".repeat(1600) : "已汇总");
  }, { resolveTools: () => ({ tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools) }) });
  const lookup = { id: "lookup", title: "核验文献", instruction: "逐条检索题录", expertId: DEFAULT_GENERAL_EXPERT_ID,
    dependsOn: [], isVerificationStep: false };
  vi.mocked(engine.orchestrator.planDag).mockResolvedValue({ goalSummary: "核验", nodes: [
    lookup, { ...lookup, id: "report", title: "汇总文献", instruction: "汇总核验结果", dependsOn: ["lookup"] }
  ] });
  await engine.run();
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain(table);
  for (const prompt of prompts) expect(prompt.includes("入口受限不能证明未收录")).toBe(enabled);
});

it("leaves next steps to the coordinator while preserving interactive follow-ups for direct tasks", async () => {
  const run = async (coordinatedStep: boolean) => {
    const prompts: string[] = [];
    const engine = harness(async input => {
      prompts.push(input.prompt);
      return answer("两个宽度下工具区位移均为 0px。");
    }, { coordinatedStep });
    await engine.run();
    const result = engine.onTurnCompleted.mock.calls[0][0];
    expect(result.status).toBe("completed");
    expect(result.assistantOutput).toContain("0px");
    return { prompt: prompts[0], followUp: result.followUp };
  };
  const step = await run(true);
  expect(step.prompt).toContain("后续步骤和验收由总控推进");
  expect(step.prompt).not.toContain("ocira:next");
  expect(step.prompt?.match(/核对结果/g)).toHaveLength(1);
  expect(step.prompt).toContain("【详细执行指令】核对结果");
  expect(step.followUp).toBeUndefined();
  const direct = await run(false);
  expect(direct.prompt).toContain("ocira:next");
  expect(direct.followUp?.nextSteps.length).toBeGreaterThan(0);
});

it("keeps the sandbox ceiling on supplemental verification and combines observed receipts", async () => {
  const writes: boolean[] = [];
  const engine = harness(async input => {
    writes.push(input.allowWrite);
    input.node.toolEventsObservable = true;
    if (writes.length === 1) {
      input.node.toolLedger?.push({ toolName: "pty_execCommand", target: "pnpm test", status: "ok", evidence: "validation-command" });
      return answer("测试命令执行成功。");
    }
    return answer("测试命令执行成功。\n[VERIFY_PASSED]");
  }, { verify: true });
  await engine.run();
  expect(engine.onTurnCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
  expect(writes).toEqual([false, false]);
  expect(engine.onTurnCompleted).toHaveBeenCalledOnce();
});

it("settles setup failures as failed nodes with one final answer", async () => {
  const execute = vi.fn();
  const engine = harness(execute, { resolveTools: () => { throw new Error("catalog unavailable"); } });
  await expect(engine.run()).rejects.toThrow(/catalog unavailable/);
  expect(execute).not.toHaveBeenCalled();
  expect(engine.upsertDagNode).toHaveBeenLastCalledWith(expect.objectContaining({ status: "failed" }));
  expect(engine.events.filter(e => e.type === "task.final_answer").map(e => e.status)).toEqual(["failed"]);
});

it("turns an explicit text interview into one round-bound free response", async () => {
  const text = "当前配置未启用。是否启用自动总结？";
  const engine = harness(async () => answer(text), { clarify: true });
  await expect(engine.run()).resolves.toBe("waiting_input");
  const input = TaskInputSchema.parse(engine.onTurnCompleted.mock.calls[0][0].input);
  expect(input.round).toBe(1);
  expect(input.sections).toEqual([{ nodeId: "verify", questions: [{ question: text }] }]);
  const ordinary = harness(async () => answer(text));
  await ordinary.run();
  expect(ordinary.onTurnCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: "completed", input: undefined }));
});

it("does not publish a waiting state when an interview offers no question", async () => {
  const engine = harness(async () => answer("当前配置未启用。"), { clarify: true });
  await expect(engine.run()).rejects.toThrow(/可回答的问题/);
  expect(engine.events.some(e => e.status === "waiting_input")).toBe(false);
});

it("preserves a user question raised during supplemental verification", async () => {
  let attempts = 0;
  const engine = harness(async input => {
    input.node.toolEventsObservable = true;
    if (++attempts === 1) {
      input.node.toolLedger?.push({ toolName: "pty_execCommand", target: "pnpm test", status: "ok", evidence: "validation-command" });
      return answer("测试命令执行成功。");
    }
    const question = "是否继续核对第二个项目？";
    const ctx = { toolCallId: "verify-question", messages: [] };
    if (!input.tools.user_ask) await input.tools.tools_select.execute!({ name: "user.ask" }, ctx);
    await input.getStepTools!().user_ask.execute!({ questions: [{ question }] }, ctx);
    return answer(question);
  }, { verify: true });
  await expect(engine.run()).resolves.toBe("waiting_input");
  expect(attempts).toBe(2);
  expect(TaskInputSchema.parse(engine.onTurnCompleted.mock.calls[0][0].input).sections[0].questions[0].question)
    .toBe("是否继续核对第二个项目？");
});

it.each([
  { outputs: ["plans/report.md"], docs: true },
  { outputs: ["plans/report.md", "src/menu.ts"], docs: false },
  { outputs: [], docs: false }
])("keeps scope during check recovery for $outputs", async ({ outputs, docs }) => {
  const prompts: string[] = [];
  const engine = harness(async input => {
    prompts.push(input.prompt);
    return answer("已核对当前交付和检查结果。");
  }, {
    outputs,
    verifyWorkspaceChecks: async () => prompts.length < 2
      ? [{ key: "k", runner: "pnpm", status: "blocked", reason: "timeout", exitCode: -1 }]
      : [{ key: "k", runner: "pnpm", status: "passed", exitCode: 0 }]
  });
  await engine.run();
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) expect(prompt.includes("【文档验收范围】")).toBe(docs);
  if (docs) expect(prompts[1]).toContain("plans/report.md");
  expect(prompts[1]).toContain("不得用缩小范围");
});

it("runs one in-loop check_reverify pass for stale or timed-out checks, but never retries user-rejected checks", async () => {
  let staleCalls = 0;
  let fixed = false;
  const staleEngine = harness(async input => {
    staleCalls++;
    if (input.node.id === "check_reverify") {
      expect(input.prompt).toContain("闭环自检");
      expect(input.prompt).toContain("pnpm --filter app test 2>&1");
      expect((input.node as { instruction?: string }).instruction).not.toContain("--filter app");
      fixed = true;
      return answer("已在最终文件版本重新运行 pnpm test 并全部通过。");
    }
    return answer("已完成代码改动。");
  }, {
    getCheckInvocation: (_, key) => key === "k" ? { command: "pnpm --filter app test 2>&1" } : undefined,
    verifyWorkspaceChecks: async () => fixed
      ? [{ key: "k", runner: "pnpm", status: "passed", exitCode: 0 }]
      : [{ key: "k", runner: "pnpm", status: "stale", reason: "files_changed", exitCode: 0 }]
  });
  await staleEngine.run();
  expect(staleCalls).toBe(2);
  expect(staleEngine.onTurnCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));

  let rejectedCalls = 0;
  const rejectedEngine = harness(async () => {
    rejectedCalls++;
    return answer("已完成代码改动，测试命令被用户拒绝。");
  }, {
    verifyWorkspaceChecks: async () => [{ key: "k", runner: "pnpm", status: "blocked", reason: "rejected", exitCode: -1 }]
  });
  await rejectedEngine.run();
  expect(rejectedCalls).toBe(1);
  expect(rejectedEngine.onTurnCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
});

it("retains exact original checks and their confinement across a DAG with path-scoped steps", async () => {
  let rechecked = false;
  const command = "pnpm --filter app test 2>&1";
  const formatter = "pnpm exec prettier --write . && pnpm test";
  const engine = harness(async input => {
    if (input.node.id === "check_reverify") {
      expect(input.prompt).toContain(command);
      expect(input.tools.fs_writeFile).toBeUndefined();
      expect(input.tools.job_kill).toBeUndefined();
      const call = (cmd: string, readOnly = true) => input.tools.pty_execCommand.execute!(
        { command: cmd, readOnly }, { toolCallId: "retry", messages: [] });
      expect(await call(command, false)).toMatchObject({ code: "COMMAND_SCOPE" });
      expect(await call(command + " && echo extra")).toMatchObject({ code: "COMMAND_SCOPE" });
      expect(await call(formatter)).toMatchObject({ code: "COMMAND_SCOPE" });
      expect(await Promise.all([call(command), call(command)])).toEqual(["ok", expect.objectContaining({ code: "COMMAND_SCOPE" })]);
      rechecked = true;
    }
    return answer("已核对本轮结果。");
  }, {
    declared: true,
    getCheckInvocation: (_, key) => key === "k" ? { command, readOnly: true } : { command: formatter },
    verifyWorkspaceChecks: async () => rechecked ? [] : ["k", "f"].map(key =>
      ({ key, runner: "pnpm", status: "stale", reason: "files_changed", exitCode: 0 }))
  });
  await engine.run();
  expect(rechecked).toBe(true);
  expect(engine.onTurnCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
});

it("exposes workflow_readHandoff to downstream DAG nodes for lossless recovery of truncated upstream evidence and preserves browser guidance on follow-up turns", async () => {
  const events: Record<string, unknown>[] = [];
  const onTurnCompleted = vi.fn();
  const stub = tool({ parameters: z.object({}), execute: async () => ({ ok: true }) });
  const tools = { "browser.search": stub, "browser.fetch": stub, "browser.open": stub, "fs.readFile": stub, "fs.writeFile": stub };
  const settings = engineSettings.get();
  const longBatch = Array.from({ length: 12 }, (_, idx) =>
    `[${idx + 7}] 篇名${idx + 7} | URL=https://portal${idx + 7}.cbpt.cnki.net/article/${idx + 7} | ` + "详细字段".repeat(90)
  ).join("\n");
  const seenPrompts = new Map<string, string>();
  const seenSystems = new Map<string, string>();
  const seenToolNames = new Map<string, string[]>();
  let recoveredMiddle = "";
  let rejectedUnrelated = false;

  const orchestrator = new MultiExpertDagOrchestrator({
    getAllSystemTools: () => tools as ReturnType<DagEngineHooks["getAllSystemTools"]>,
    getTurnIntent: () => "default",
    broadcast: event => events.push(event),
    onTurnCompleted,
    runAgentLoop: async input => {
      seenPrompts.set(input.node.id, input.prompt);
      seenSystems.set(input.node.id, input.systemPrompt);
      seenToolNames.set(input.node.id, Object.keys(input.tools));
      if (input.node.id === "step_1") return answer("主站触发滑块验证，[1]-[6] 待查。");
      if (input.node.id === "step_2") return answer(longBatch);
      if (input.node.id === "step_3") {
        const read = input.tools.workflow_readHandoff?.execute;
        expect(read).toBeTypeOf("function");
        await expect(read!({ nodeId: "nonexistent" }, { toolCallId: "bad", messages: [] }))
          .rejects.toThrow("直接前置依赖范围");
        rejectedUnrelated = true;
        let offset: number | null = 0;
        while (offset !== null) {
          const page = await read!({ nodeId: "step_2", offset, limit: 3_000 }, { toolCallId: "r", messages: [] }) as {
            text: string; nextOffset: number | null;
          };
          recoveredMiddle += page.text;
          offset = page.nextOffset;
        }
        return answer("已完整读取 step_2 的全部文献明细并汇总。");
      }
      return answer("ok");
    }
  }, {
    tasks: { getTask: () => undefined, getBot: () => undefined, upsertDagNode: vi.fn(), getTaskRound: () => undefined },
    models: {
      generateStructuredWithFallback: vi.fn() as never,
      streamWithFallback: vi.fn() as never,
      resolveContextWindow: () => 8_192
    },
    settings: { get: () => settings },
    resolveTools: () => ({ tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools) }),
    skills: { skillSources: () => [] }
  });

  vi.spyOn(orchestrator, "planDag").mockResolvedValue({
    goalSummary: "分批核验 15 条知网文献并汇总",
    nodes: [
      { id: "step_1", title: "检索并核验[1]-[6]", expertId: DEFAULT_GENERAL_EXPERT_ID,
        instruction: "联网检索并核对知网文献 [1]-[6] 的收录与字段", dependsOn: [], isVerificationStep: false },
      { id: "step_2", title: "检索并核验[7]-[18]", expertId: DEFAULT_GENERAL_EXPERT_ID,
        instruction: "联网检索并核对知网文献 [7]-[18] 的收录与字段", dependsOn: [], isVerificationStep: false },
      { id: "step_3", title: "汇总核验报告", expertId: DEFAULT_GENERAL_EXPERT_ID,
        instruction: "汇总全部文献核验明细并输出报告", dependsOn: ["step_1", "step_2"], isVerificationStep: false }
    ]
  });

  // Follow-up prompt carries no explicit web-search keywords, yet node instructions do.
  await orchestrator.executeTask("cnki-handoff", "目前存在 [1]...[15] 这是我的所有文献", os.homedir());

  expect(seenToolNames.get("step_1")).not.toContain("workflow_readHandoff");
  expect(seenToolNames.get("step_3")).toContain("workflow_readHandoff");
  expect(seenPrompts.get("step_3")).toContain("【完整交接读取】");
  expect(seenPrompts.get("step_3")).toContain('workflow_readHandoff({ nodeId: "step_2"');
  // Multi-turn follow-up still injects full browser anti-bot/pivot guidance from node instruction.
  expect(seenSystems.get("step_1")).toContain("accessBarrier");
  expect(seenSystems.get("step_1")).toContain("browser_search");
  expect(rejectedUnrelated).toBe(true);
  expect(recoveredMiddle).toBe(longBatch);
  expect(recoveredMiddle).toContain("https://portal13.cbpt.cnki.net/article/13");
  expect(recoveredMiddle).toContain("https://portal14.cbpt.cnki.net/article/14");
});

it("uses a confirmed background exit even at the step boundary, without replaying the build", async () => {
  const command = "pnpm build";
  const historical = classifyToolReceipt("pty_execCommand", "pnpm lint", { exitCode: 1 });
  const complete = classifyToolReceipt("pty_execCommand", command, { exitCode: 0 });
  const execute = vi.fn<NonNullable<DagEngineHooks["runAgentLoop"]>>(async input => {
    input.node.toolLedger!.push(historical);
    input.node.toolLedger!.push(classifyToolReceipt("pty_execCommand", command, { status: "running", jobId: "build" }));
    return { fullOutput: "", finalText: "", continuedBody: "", finishReason: "tool-calls" };
  });
  const engine = harness(execute, { verify: true, verifyWorkspaceChecks: async () => [
    { key: historical.checkKey!, runner: "pnpm", status: "failed", exitCode: 1, digest: "1".repeat(64), superseded: true },
    { key: complete.checkKey!, runner: "pnpm", status: "passed", exitCode: 0, digest: "2".repeat(64) }
  ], inspectTerminalJob: () => ({
    id: "build", taskId: "test", command, status: "completed", exitCode: 0
  }) });
  await engine.run();
  expect(execute).toHaveBeenCalledOnce();
  expect(engine.onTurnCompleted).toHaveBeenCalledWith(expect.objectContaining({
    status: "completed", assistantOutput: expect.stringContaining("退出码 0")
  }));
});

it.each(["analysis", "verify", undefined] as const)("normalizes an impossible empty operation scope, preserving host restrictions (%s)", async group => {
  const stub = tool({ parameters: z.object({}), execute: async () => "ok" });
  const tools = { "fs.readFile": stub, "fs.writeFile": stub, "pty.execCommand": stub };
  const engine = harness(async input => {
    expect(input.tools.fs_writeFile).toBeUndefined();
    if (group === "analysis") {
      expect(input.tools.pty_execCommand).toBeUndefined();
      return answer("已只读分析项目。");
    }
    expect(input.tools.pty_execCommand).toBeDefined();
    input.node.toolLedger!.push(classifyToolReceipt("pty_execCommand", group ? "pnpm desktop:dev" : "node -v",
      { exitCode: 0, output: "v22.0.0" }));
    return answer("已经核对运行环境。");
  }, { group, resolveTools: () => ({ tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools) }) });
  vi.mocked(engine.orchestrator.planDag).mockResolvedValue({ goalSummary: "检查环境", nodes: [{
    id: "verify", title: "核对运行环境", expertId: DEFAULT_GENERAL_EXPERT_ID, instruction: "核对运行环境",
    isVerificationStep: true, verificationKind: "operation", writePaths: [], dependsOn: []
  }] });
  await engine.run();
  const event = engine.events.find(e => e.type === "dag.plan_created")!;
  const node = (event.plan as { nodes: { verificationKind?: string; writePaths?: string[] }[] }).nodes[0];
  expect(node.verificationKind).toBe(group === "analysis" ? undefined : "operation");
  if (node.verificationKind) expect(node.writePaths).toBeUndefined();
});

it.each(["analysis", undefined] as const)("keeps a planner operation inside the permitted file scope (%s)", async group => {
  const stub = tool({ parameters: z.object({}), execute: async () => "ok" });
  const tools = { "fs.readFile": stub, "fs.writeFile": stub, "group.readSource": stub, "pty.execCommand": stub };
  const ran = vi.fn();
  const engine = harness(async ({ tools }) => {
    ran(Object.keys(tools));
    return answer("已核对分配的文件。");
  }, { group, resolveTools: () => ({ tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools) }) });
  vi.mocked(engine.orchestrator.planDag).mockResolvedValue({ goalSummary: "处理指定文件", nodes: [{
    id: "review", title: "处理文件", expertId: DEFAULT_GENERAL_EXPERT_ID, instruction: "仅处理分配的文件",
    isVerificationStep: true, verificationKind: "operation", writePaths: ["notes/report.md"], dependsOn: []
  }] });
  // The writer cannot fulfill an assigned delivery with a text-only response.
  // The same mistaken assignment must never require a write for group analysis.
  if (group) await engine.run();
  else await expect(engine.run()).rejects.toThrow(/未取得范围内的成功写入回执/u);
  const writePaths = group ? [] : ["notes/report.md"];
  const event = engine.events.find(e => e.type === "dag.plan_created");
  expect(event).toMatchObject({ plan: { nodes: [{ isVerificationStep: false, writePaths }] } });
  expect(event).not.toHaveProperty("plan.nodes.0.verificationKind");
  expect(ran).toHaveBeenCalledWith(expect.not.arrayContaining(["pty_execCommand"]));
  if (group) expect(ran.mock.calls[0][0]).toContain("group_readSource");
});
