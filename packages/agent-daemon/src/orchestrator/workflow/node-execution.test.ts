import os from "node:os";
import { tool } from "ai";
import { z } from "zod";
import { DEFAULT_GENERAL_EXPERT_ID, TaskInputSchema } from "@myagent/protocol-sdk";
import { expect, it, vi } from "vitest";
import { MultiExpertDagOrchestrator, type DagEngineHooks } from "../dag-engine.js";
import { engineSettings } from "../../system/settings.js";
import type { WorkflowServices } from "./services.js";

function harness(runAgentLoop: NonNullable<DagEngineHooks["runAgentLoop"]>, options: {
  clarify?: boolean; verify?: boolean; coordinatedStep?: boolean; resolveTools?: WorkflowServices["resolveTools"];
  verifyWorkspaceChecks?: DagEngineHooks["verifyWorkspaceChecks"];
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
    broadcast: event => events.push(event), runAgentLoop, onTurnCompleted
  }, {
    tasks: {
      getTask: () => undefined, getBot: () => undefined, upsertDagNode,
      getTaskRound: () => options.coordinatedStep ? { groupStepKind: "verify", prompt: "复测布局", attachmentIds: [] } : undefined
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
  }] });
  return { events, onTurnCompleted, upsertDagNode, run: () => orchestrator.executeTask("test", "核对结果", os.homedir()) };
}

const answer = (text: string) => ({ fullOutput: text, finalText: text, continuedBody: "", finishReason: "stop" });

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

it("runs one in-loop check_reverify pass for stale or timed-out checks, but never retries user-rejected checks", async () => {
  let staleCalls = 0;
  let fixed = false;
  const staleEngine = harness(async input => {
    staleCalls++;
    if (input.node.id === "check_reverify") {
      expect(input.prompt).toContain("闭环自检");
      expect(input.prompt).toContain("pnpm");
      fixed = true;
      return answer("已在最终文件版本重新运行 pnpm test 并全部通过。");
    }
    return answer("已完成代码改动。");
  }, {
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
