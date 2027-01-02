import { describe, expect, it, vi } from "vitest";
import { tool, type CoreMessage } from "ai";
import { z } from "zod";
import type { ModelStreamPart, StreamWithFallbackParams } from "../../model-pool/gateway/types.js";
import { AgentExecutionGovernor } from "./governor.js";
import { nodeLimits, runAgent, type AgentModels } from "./runtime.js";

function stepMessages(toolName: string, args: unknown, result: unknown = { ok: true }, id = "c1"): CoreMessage[] {
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName, args }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName, result }] }
  ];
}

describe("AgentExecutionGovernor", () => {
  it("bounds different rejected commands even without write expectations and resets after progress", () => {
    for (const expectation of [{}, { verification: true }, { workspaceWrite: true }]) {
      const governor = new AgentExecutionGovernor(expectation);
      const tools = ["pty_execCommand", "fs_readFile"];
      let seq = 0;
      const denied = () => governor.evaluate(stepMessages("pty_execCommand", { command: "tool " + ++seq },
        { exitCode: -1, status: "rejected" }), tools);
      expect(denied().action).toBe("continue");
      expect(denied()).toMatchObject({ action: "nudge", reason: "blocked-tools" });
      governor.evaluate(stepMessages("fs_readFile", { filePath: "a" }, { content: "ok" }), tools);
      expect(denied().action).toBe("continue");
      expect(denied()).toMatchObject({ action: "nudge", reason: "blocked-tools" });
      expect(denied().action).not.toBe("stop");
      expect(denied()).toMatchObject({ action: "stop", reason: "blocked-tools" });
      governor.reset();
      expect(denied().action).toBe("continue");
    }
  });

  it("detects repeated identical shell commands and escalates from nudge to circuit-breaker stop", () => {
    const governor = new AgentExecutionGovernor({ workspaceWrite: true });
    const tools = ["fs_readFile", "fs_editFile", "fs_writeFile", "pty_execCommand"];

    expect(governor.evaluate(stepMessages("pty_execCommand", { command: "git status" }, { exitCode: 0 }, "c1"), tools)).toEqual({ action: "continue" });
    expect(governor.evaluate(stepMessages("pty_execCommand", { command: "git status" }, { exitCode: 0 }, "c2"), tools)).toEqual({ action: "continue" });

    const nudge = governor.evaluate(stepMessages("pty_execCommand", { command: "git status" }, { exitCode: 0 }, "c3"), tools);
    expect(nudge).toMatchObject({ action: "nudge", reason: "duplicate-loop" });

    const stop = governor.evaluate(stepMessages("pty_execCommand", { command: "git status" }, { exitCode: 0 }, "c4"), tools);
    expect(stop).toMatchObject({ action: "stop", reason: "duplicate-loop" });
  });

  it("nudges read-only web research nodes to pivot away from CAPTCHA-blocked hosts and resets after productive search", () => {
    const governor = new AgentExecutionGovernor({});
    const tools = ["browser_fetch", "browser_search", "browser_open", "user_ask"];

    const first = governor.evaluate(stepMessages("browser_fetch", { url: "https://kns.cnki.net/kns8s" }, {
      ok: false, accessBarrier: "captcha", barrierHost: "kns.cnki.net", error: "人机验证拦截"
    }, "b1"), tools);
    expect(first).toEqual({ action: "continue" });

    const pivot = governor.evaluate(stepMessages("browser_fetch", { url: "https://kns.cnki.net/AdvSearch" }, {
      ok: false, accessBarrier: "captcha", barrierHost: "kns.cnki.net", shortCircuited: true, error: "已熔断"
    }, "b2"), tools);
    expect(pivot).toMatchObject({ action: "nudge", reason: "blocked-tools" });
    if (pivot.action === "nudge") {
      expect(pivot.message).toContain("kns.cnki.net");
      expect(pivot.message).toContain("browser_search");
    }

    // Switching to browser_search resets the barrier spin counter.
    expect(governor.evaluate(stepMessages("browser_search", { query: "三维建模 虚拟试衣 纺织科技进展" }, {
      ok: true, kind: "search_results", links: [{ url: "https://fzkj.cbpt.cnki.net/1", title: "ok" }]
    }, "b3"), tools)).toEqual({ action: "continue" });

    // Persistent unpivoted barrier hits eventually stop cleanly instead of burning all steps.
    for (let i = 1; i <= 3; i++) {
      governor.evaluate(stepMessages("browser_fetch", { url: `https://kns.cnki.net/p${i}` }, {
        ok: false, accessBarrier: "captcha", barrierHost: "kns.cnki.net", shortCircuited: true, error: "已熔断"
      }, `s${i}`), tools);
    }
    const stopped = governor.evaluate(stepMessages("browser_fetch", { url: "https://kns.cnki.net/p4" }, {
      ok: false, accessBarrier: "captcha", barrierHost: "kns.cnki.net", shortCircuited: true, error: "已熔断"
    }, "s4"), tools);
    expect(stopped).toMatchObject({ action: "stop", reason: "blocked-tools" });
  });

  it("does not misclassify legitimate background job polling as a duplicate loop", () => {
    const governor = new AgentExecutionGovernor({ verification: true });
    for (let i = 1; i <= 6; i++) {
      expect(
        governor.evaluate(stepMessages("job_status", { jobId: "job_1" }, { status: "running" }, `c${i}`), ["job_status"])
      ).toEqual({ action: "continue" });
    }
  });

  it("detects consecutive tools_select churn and tells the model which tools are already loaded", () => {
    const governor = new AgentExecutionGovernor({ workspaceWrite: true });
    const loaded = ["fs_readFile", "fs_editFile", "fs_writeFile", "tools_select"];

    expect(governor.evaluate(stepMessages("tools_select", { profile: "read" }, { loaded: ["fs_searchCode"] }, "s1"), loaded)).toEqual({ action: "continue" });
    const nudge = governor.evaluate(stepMessages("tools_select", { profile: "edit" }, { loaded: ["fs_editFile"] }, "s2"), loaded);
    expect(nudge).toMatchObject({ action: "nudge", reason: "tool-select-churn" });
    if (nudge.action === "nudge") expect(nudge.message).toContain("fs_editFile");

    expect(governor.evaluate(stepMessages("tools_select", { profile: "terminal" }, { loaded: ["pty_execCommand"] }, "s3"), loaded)).toEqual({ action: "continue" });
    expect(governor.evaluate(stepMessages("tools_select", { profile: "git" }, { loaded: ["git_status"] }, "s4"), loaded)).toMatchObject({
      action: "stop",
      reason: "tool-select-churn"
    });
  });

  it("only advances the stop window for consecutive idle results, and clears it on new evidence", () => {
    const governor = new AgentExecutionGovernor({ documentOutput: true },
      { shellNudgeAfter: 2, exploreNudgeAfter: 3, secondNudgeGap: 2, stopAfterSecondNudge: 2 });
    const tools = ["fs_readFile", "create_document", "pty_execCommand"];
    let seq = 0;
    const stalled = () => governor.evaluate(stepMessages("pty_execCommand", { command: "missing-" + ++seq },
      { exitCode: 127 }), tools);
    expect(stalled().action).toBe("continue");
    expect(stalled()).toMatchObject({ action: "nudge", reason: "stalled-exploration" });
    for (let i = 0; i < 140; i++) {
      const result = governor.evaluate(stepMessages("fs_readFile", { filePath: i + ".ts" }, { content: "new" }), tools);
      expect(result.action).not.toBe("stop");
    }
    expect(stalled().action).toBe("continue");
    expect(stalled()).toMatchObject({ action: "nudge", reason: "stalled-exploration" });
    expect(stalled().action).toBe("continue");
    expect(stalled()).toMatchObject({ action: "nudge", reason: "final-action-warning" });
    expect(stalled().action).toBe("continue");
    expect(stalled()).toMatchObject({ action: "stop", reason: "stalled-no-action" });
  });

  it("keeps a changing build, active polls and parallel writes alive past every old cutoff", () => {
    const governor = new AgentExecutionGovernor({ workspaceWrite: true });
    const tools = ["fs_editFile", "pty_execCommand", "job_status"];
    for (let i = 0; i < 150; i++) {
      const step = i % 2 ? stepMessages("job_status", { jobId: "job" }, { status: "running" })
        : stepMessages("pty_execCommand", { command: "pnpm typecheck" }, { exitCode: 1, output: "error at " + i });
      expect(governor.evaluate(step, tools).action).not.toBe("stop");
    }
    expect(governor.telemetry().stalledSteps).toBe(0);
    const status = stepMessages("pty_execCommand", { command: "git status" }, { exitCode: 0 });
    for (let i = 0; i < 3; i++) governor.evaluate(status, tools);
    expect(governor.evaluate([...status, ...stepMessages("fs_editFile", { filePath: "a.ts" }, { status: "applied" }, "w")], tools))
      .toEqual({ action: "continue" });
    expect(governor.evaluate(status, tools)).toEqual({ action: "continue" });
  });

  it("integrates with runAgent to inject a convergence nudge with tools intact, then stops cleanly if loop persists", async () => {
    const requests: StreamWithFallbackParams[] = [];
    const segments: ModelStreamPart[][] = [
      [
        { type: "tool-call", toolCallId: "c1", toolName: "pty_execCommand", args: { command: "ls -la" } },
        { type: "tool-result", toolCallId: "c1", toolName: "pty_execCommand", result: { exitCode: 0, output: "a.ts" } },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ],
      [
        { type: "tool-call", toolCallId: "c2", toolName: "pty_execCommand", args: { command: "ls -la" } },
        { type: "tool-result", toolCallId: "c2", toolName: "pty_execCommand", result: { exitCode: 0, output: "a.ts" } },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ],
      [
        { type: "tool-call", toolCallId: "c3", toolName: "pty_execCommand", args: { command: "ls -la" } },
        { type: "tool-result", toolCallId: "c3", toolName: "pty_execCommand", result: { exitCode: 0, output: "a.ts" } },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ],
      [
        { type: "tool-call", toolCallId: "c4", toolName: "pty_execCommand", args: { command: "ls -la" } },
        { type: "tool-result", toolCallId: "c4", toolName: "pty_execCommand", result: { exitCode: 0, output: "a.ts" } },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ],
      [
        { type: "text-delta", textDelta: "已停止重复命令，未做修改。" },
        { type: "finish", finishReason: "stop" }
      ]
    ];
    const models: AgentModels = {
      streamWithFallback(params) {
        const parts = segments[requests.length];
        if (!parts) throw new Error(`unexpected segment ${requests.length}`);
        requests.push({ ...params, messages: params.messages?.slice() });
        params.onRoute?.({ endpointId: "ep", logicalModelId: "m", toolEventsObservable: true });
        return {
          fullStream: (async function* () { yield* parts; })(),
          textStream: (async function* () {})(),
          usage: Promise.resolve(undefined)
        };
      }
    };
    const dummy = tool({ parameters: z.object({}), execute: async () => "ok" });
    const governed = vi.fn();
    const summarizing = vi.fn();
    const res = await runAgent(models, {
      request: { system: "sys", traceId: "t", expertId: "e" },
      messages: [{ role: "user", content: "修复 bug" }],
      tools: () => ({ fs_editFile: dummy, pty_execCommand: dummy }),
      allowWrite: () => true,
      expectation: { workspaceWrite: true },
      limits: nodeLimits(24),
      observer: { governed, summarizing }
    });

    expect(res.finalText).toBe("已停止重复命令，未做修改。");
    expect(governed).toHaveBeenCalledTimes(2);
    expect(governed.mock.calls[0][0]).toMatchObject({ action: "nudge", reason: "duplicate-loop" });
    expect(governed.mock.calls[1][0]).toMatchObject({ action: "stop", reason: "duplicate-loop" });
    expect(summarizing).toHaveBeenCalledOnce();
    // Nudge turn keeps tools available so the model can actually pivot to editing.
    expect(requests[3].tools).toHaveProperty("fs_editFile");
    // Circuit-breaker stop closes tools cleanly for the final summary turn.
    expect(requests[4].tools).toEqual({});
    expect(requests[4].allowWrite).toBe(false);
    // Structured stop telemetry is surfaced to downstream DAG settlement.
    expect(res.executionStop).toMatchObject({ reason: "duplicate-loop" });
    expect(res.executionTelemetry).toBeDefined();
  });

  it("gives productive novel multi-file discovery a wider budget than stalled/empty exploration", () => {
    const governor = new AgentExecutionGovernor({ workspaceWrite: true });
    const tools = ["fs_readFile", "fs_editFile", "fs_searchCode", "fs_listDir"];

    // 15 distinct novel file reads should NOT prematurely nudge at step 10.
    for (let i = 1; i <= 15; i++) {
      const decision = governor.evaluate(
        stepMessages("fs_readFile", { filePath: `src/module-${i}.ts` }, { content: `export const x${i} = ${i};` }, `r${i}`),
        tools
      );
      expect(decision, `step ${i}`).toEqual({ action: "continue" });
    }
    expect(governor.telemetry()).toMatchObject({
      nonMutatingSteps: 15,
      productiveDiscoverySteps: 15,
      stalledSteps: 0
    });

    // Reaching discoveryNudgeAfter (default 40) eventually nudges cleanly.
    let nudgedAt = 0;
    for (let i = 16; i <= 45; i++) {
      const decision = governor.evaluate(
        stepMessages("fs_readFile", { filePath: `src/module-${i}.ts` }, { content: `export const x${i} = ${i};` }, `r${i}`),
        tools
      );
      if (decision.action === "nudge") {
        nudgedAt = i;
        expect(decision.reason).toBe("stalled-exploration");
        break;
      }
    }
    expect(nudgedAt).toBe(40);
  });

  it("does not treat an edit -> typecheck TDD cycle as a duplicate loop", () => {
    const governor = new AgentExecutionGovernor({ workspaceWrite: true });
    const tools = ["fs_readFile", "fs_editFile", "pty_execCommand"];
    for (let i = 1; i <= 6; i++) {
      expect(governor.evaluate(stepMessages("fs_editFile", { filePath: "src/a.ts", edit: i }, { status: "applied" }, `e${i}`), tools))
        .toEqual({ action: "continue" });
      expect(governor.evaluate(stepMessages("pty_execCommand", { command: "pnpm typecheck" }, { exitCode: i < 6 ? 1 : 0 }, `t${i}`), tools))
        .toEqual({ action: "continue" });
    }
  });

  it("counts novel substantive toolchain commands as progress instead of a stall", () => {
    const governor = new AgentExecutionGovernor({ workspaceWrite: true });
    const tools = ["fs_readFile", "fs_editFile", "pty_execCommand"];
    const commands = [
      "pnpm install", "cargo build", "pnpm build", "pnpm --filter app test", "npx tsc --noEmit",
      "cargo test", "pnpm lint", "go build ./...", "python -m pytest", "pnpm tauri build --debug",
      "swift build", "make", "pnpm exec vitest run", "cargo clippy", "pnpm typecheck",
      "npm run build", "bun test", "gradle assemble", "xcodebuild -list", "pnpm dev:check"
    ];
    commands.forEach((command, i) => {
      expect(governor.evaluate(stepMessages("pty_execCommand", { command }, { exitCode: 0 }, `s${i}`), tools), command)
        .toEqual({ action: "continue" });
    });
  });

  it("emits a targeted blocked-tools nudge when consecutive steps hit denials or zero-hit searches", () => {
    const governor = new AgentExecutionGovernor({ workspaceWrite: true });
    const tools = ["fs_readFile", "fs_editFile", "fs_searchCode", "pty_execCommand"];

    expect(governor.evaluate(
      stepMessages("pty_execCommand", { command: "wc -l a.ts" }, { exitCode: -1, status: "rejected", output: "policy denied" }, "b1"),
      tools
    )).toEqual({ action: "continue" });
    expect(governor.evaluate(
      stepMessages("fs_searchCode", { query: "foo|bar" }, { matches: "未找到匹配项" }, "b2"),
      tools
    )).toEqual({ action: "continue" });
    expect(governor.evaluate(
      stepMessages("fs_searchCode", { query: "baz|qux" }, { matches: "未找到匹配项" }, "b3"),
      tools
    )).toEqual({ action: "continue" });

    const nudge = governor.evaluate(
      stepMessages("fs_searchCode", { query: "abc|def" }, { matches: "未找到匹配项" }, "b4"),
      tools
    );
    expect(nudge).toMatchObject({ action: "nudge", reason: "blocked-tools" });
    if (nudge.action === "nudge") {
      expect(nudge.message).toContain("策略/权限拒绝 1 次");
      expect(nudge.message).toContain("空命中检索 3 次");
    }
    expect(governor.telemetry()).toMatchObject({
      rejectedToolSteps: 1,
      emptySearchSteps: 3,
      productiveDiscoverySteps: 0,
      stalledSteps: 4
    });
  });

  it("nudges repeated OS sandbox denials toward Codex-style escalated approval instead of misclassifying them as human rejections", () => {
    const governor = new AgentExecutionGovernor({ verification: true });
    const tools = ["pty_execCommand", "job_status"];
    let seq = 0;
    const denied = () => governor.evaluate(stepMessages("pty_execCommand", { command: "xcrun devicectl " + ++seq }, {
      exitCode: 1,
      sandboxDenied: true,
      denialCategory: "host-service",
      output: "CoreDeviceService denied"
    }, `sd${seq}`), tools);

    expect(denied()).toEqual({ action: "continue" });
    const nudge = denied();
    expect(nudge).toMatchObject({ action: "nudge", reason: "blocked-tools" });
    if (nudge.action === "nudge") {
      expect(nudge.message).toContain("escalated=true");
      expect(nudge.message).toContain("justification");
    }

    // Successful escalated execution resets the sandbox-denial counter
    expect(governor.evaluate(stepMessages("pty_execCommand", {
      command: "xcrun devicectl list devices", escalated: true, justification: "真机验证"
    }, { exitCode: 0, escalated: true, output: "iPhone connected" }, "ok1"), tools)).toEqual({ action: "continue" });

    // Persistent unpivoted sandbox denials still stop cleanly at step 4
    expect(denied()).toEqual({ action: "continue" });
    expect(denied()).toMatchObject({ action: "nudge", reason: "blocked-tools" });
    expect(denied()).toEqual({ action: "continue" });
    expect(denied()).toMatchObject({ action: "stop", reason: "blocked-tools" });
  });
});
