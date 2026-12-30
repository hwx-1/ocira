import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, getFinalAnswer, getNodeResultText, isSystemNodeId, stripStatusBanners, swarmForRound } from "./workspace-types";

describe("workspace-types task timeline reducer", () => {
  it("separates interleaved sandbox output and keeps older untagged streams readable", () => {
    let detail = emptyDetail(true);
    for (const [sandboxId, chunk] of [["a", "A1"], ["b", "B1"], ["a", "A2"], ["b", "B2"], ["", "old"], ["", "!"]]) {
      detail = applyTaskEvent(detail, { type: "pty.stdout", chunk, ...(sandboxId && { sandboxId, toolCallId: "call-" + sandboxId }) });
    }
    expect(detail.items).toMatchObject([
      { kind: "terminal", sandboxId: "a", toolCallId: "call-a", text: "A1A2" },
      { kind: "terminal", sandboxId: "b", toolCallId: "call-b", text: "B1B2" },
      { kind: "terminal", text: "old!" }
    ]);
  });

  it("uses one authoritative failure and does not present an unverified dirty tree as fact", () => {
    const proposal = applyTaskEvent(emptyDetail(true), { type: "task.final_answer", round: 1, finalAnswer: "已完成修改" });
    const failure = { type: "task.finished", status: "failed", error: "写入未获授权", round: 1,
      checkpoint: { possibleChanges: true, delivery: "draft" } };
    const old = applyTaskEvent(proposal, { ...failure, finalAnswer: failure.error, receiptSummary: "请检查未提交的改动" });
    expect(getFinalAnswer(old, 1)).toBe("");
    expect(old.items.at(-1)).toMatchObject({ kind: "finished", error: failure.error, receiptSummary: "历史回执未核实是否存在文件改动" });
    const files = { outcome: "blocked", reason: "policy_denied", applied: 0, required: 1, missing: 1, dirty: false };
    const current = applyTaskEvent(proposal, { ...failure, files });
    expect(getFinalAnswer(current, 1)).toBe("");
    expect(current.items.at(-1)).toEqual({ kind: "finished", status: "failed", error: failure.error, files });
    expect(getFinalAnswer(proposal, 1)).toBe("已完成修改");
    const interrupted = applyTaskEvent(proposal, { type: "task.finished", status: "interrupted", round: 1,
      files: { ...files, outcome: "uncertain", reason: "write_unknown" } });
    expect(getFinalAnswer(interrupted, 1)).toBe("");
    const nonFile = applyTaskEvent(proposal, { ...failure, receiptSummary: "检查通过 1/2" });
    expect(nonFile.items.at(-1)).toMatchObject({ receiptSummary: "检查通过 1/2" });
  });
  it.each(["task.finished", "task.round_settled"])("keeps only the host failure report when replaying %s", type => {
    const proposal = applyTaskEvent(emptyDetail(true), { type: "task.final_answer", round: 1, status: "completed",
      finalAnswer: "已成功", sourceNodeId: "old" });
    const terminal = { type, round: 1, status: "failed", error: "验证失败", finalAnswerKind: "failure_report",
      finalAnswer: "完成了第一步，后续命令退出码 9。" };
    for (const initial of [proposal, emptyDetail(true)]) {
      const state = applyTaskEvent(initial, terminal);
      expect(state.finalAnswers?.[1]).toEqual({ round: 1, text: terminal.finalAnswer, status: "failed" });
      expect(getFinalAnswer(applyTaskEvent(initial, { ...terminal, finalAnswer: "" }), 1)).toBe("");
      expect(getFinalAnswer(applyTaskEvent(initial, { ...terminal, finalAnswerKind: undefined }), 1)).toBe("");
    }
  });

  it("replays a Guardian review as a single non-interactive item and settles interrupted reviews", () => {
    const base = { taskId: "t", approvalId: "g1", reviewedPath: "docs/notes.md", round: 1, reviewer: "codex-guardian" };
    const started = { ...base, type: "approval.review_started", reviewStatus: "inProgress", seq: 1 };
    let state = applyTaskEvent(emptyDetail(true), started);
    expect(state.items).toEqual([{ kind: "guardian-review", approvalId: "g1", path: "docs/notes.md", round: 1, status: "inProgress" }]);
    expect(applyTaskEvent(state, { type: "task.finished", seq: 2, status: "interrupted" }).items[0]).toMatchObject({ status: "aborted" });
    const timeout = { ...base, type: "approval.resolved", seq: 3, approved: false, reviewStatus: "timedOut" };
    state = applyTaskEvent(state, timeout);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ kind: "guardian-review", status: "timedOut" });
    state = applyTaskEvent(state, { ...started, seq: 4 });
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ status: "timedOut" });
  });

  it("preserves the host receipt once across reconnects, and supports older daemons", () => {
    const summary = "检查通过 2/2 · 任务分支 a1f5bee9";
    const event = { type: "task.finished", seq: 2, status: "completed", receiptSummary: summary };
    const result = applyTaskEvent(applyTaskEvent(emptyDetail(), event), event);
    expect(result.items).toEqual([{ kind: "finished", status: "completed", receiptSummary: summary }]);
    expect(applyTaskEvent(emptyDetail(), { type: "task.finished", status: "cancelled" }).items)
      .toEqual([{ kind: "finished", status: "cancelled" }]);
  });

  it("keeps a single transient compaction state and clears it on resume or cancellation", () => {
    const base = { type: "dag.node_update", nodeId: "step", status: "running", chunkKind: "status" };
    const start = { ...base, contextCompacting: true };
    let detail = applyTaskEvent(applyTaskEvent(emptyDetail(true), start), start);
    expect(detail.items).toHaveLength(1);
    expect(detail.nodes.step).toMatchObject({ contextCompacting: true, output: "", steps: [], resultText: "" });
    const cancelled = applyTaskEvent(detail, { type: "task.finished", status: "cancelled" });
    expect(cancelled.nodes.step.contextCompacting).toBe(false);
    detail = applyTaskEvent(detail, { ...base, contextCompacting: false });
    detail = applyTaskEvent(detail, { ...base, chunkKind: "text", outputChunk: "验证通过" });
    expect(detail.nodes.step.contextCompacting).toBe(false);
    expect(getNodeResultText(detail.nodes.step)).toBe("验证通过");
    expect(detail.nodes.step.steps).toHaveLength(1);
  });

  it("hides legacy continuation counters and status-only output, preserving genuine model text", () => {
    const node = { type: "dag.node_update", nodeId: "work", status: "running" };
    let detail = emptyDetail(true);
    for (let i = 1; i <= 95; i++) {
      detail = applyTaskEvent(detail, { ...node, chunkKind: i % 2 ? "status" : undefined,
        outputChunk: `\n↪ [继续执行 fix_r11_step_1cbd8] 本段达到模型限制，保留上下文继续执行（${i}/95）。\n` });
    }
    detail = applyTaskEvent(detail, { ...node, chunkKind: "status", outputChunk: "🗜️ [上下文已压缩] 继续执行。" });
    detail = applyTaskEvent(detail, { ...node, status: "failed", chunkKind: "status", outputChunk: "真实错误" });
    expect(detail.nodes.work.output).toBe("真实错误");
    expect(getNodeResultText(detail.nodes.work)).toBe("");
    expect(detail.nodes.work.steps).toEqual([]);
    const text = "↪ [继续执行 x] 这是一条模型引用的例子（1/95）。";
    detail = applyTaskEvent(detail, { ...node, chunkKind: "text", outputChunk: text });
    expect(getNodeResultText(detail.nodes.work)).toBe(text);
  });

  it("shows reconnect progress without counting it as a tool or appending it to the final answer", () => {
    const node = { type: "dag.node_update", nodeId: "work", status: "running" };
    let detail = applyTaskEvent(emptyDetail(true), { ...node, chunkKind: "text", outputChunk: "已查看" });
    detail = applyTaskEvent(detail, { ...node, phase: "写入文件", toolCallId: "write" });
    detail = applyTaskEvent(detail, { ...node, toolStatus: "completed", toolCallId: "write" });
    detail = applyTaskEvent(detail, { ...node, chunkKind: "text", outputChunk: "初步判断" });
    const retry = { ...node, seq: 10, chunkKind: "status", outputChunk: "自动重试", timestamp: 1000,
      modelRetry: { phase: "stream", reason: "ECONNRESET", attempt: 1, limit: 5, delayMs: 800 } };
    detail = applyTaskEvent(applyTaskEvent(detail, retry), retry);
    expect(detail.nodes.work).toMatchObject({ modelRetry: retry.modelRetry, retryCount: 1, updatedAt: 1000 });
    expect(detail.nodes.work.phases).toEqual(["写入文件"]);
    detail = applyTaskEvent(detail, { ...node, chunkKind: "text", outputChunk: "\n\n验证通过" });
    expect(detail.nodes.work.modelRetry).toBeUndefined();
    detail = applyTaskEvent(detail, { ...node, textCorrection: { removeChars: 10, text: "验证通过" } });
    expect(getNodeResultText(detail.nodes.work)).toBe("已查看验证通过");
    expect(detail.nodes.work.steps).toMatchObject([
      { kind: "text", text: "已查看" }, { kind: "tool", callId: "write", status: "completed" }, { kind: "text", text: "验证通过" }
    ]);
  });

  it("tracks thinking, phased tool progress, and clean final result separately", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.plan_created",
      plan: {
        goalSummary: "修复展示问题",
        nodes: [{ id: "step_1", title: "分析代码", expertId: "expert-coder", instruction: "分析", dependsOn: [] }]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      title: "分析代码",
      status: "running",
      chunkKind: "status",
      outputChunk: "\n▶ [启动节点 step_1: 分析代码] 分配专家: 编码专家\n"
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "running",
      thinkingChunk: "先检查 TaskThread 的折叠逻辑"
    });
    detail = applyTaskEvent(detail, {
      seq: 4,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "running",
      phase: "读取文件 apps/desktop/src/components/TaskThread.tsx"
    });
    detail = applyTaskEvent(detail, {
      seq: 5,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "running",
      chunkKind: "text",
      outputChunk: "已完成修复：\n1. 结果直接展示\n2. 过程默认折叠"
    });
    detail = applyTaskEvent(detail, {
      seq: 6,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "expert-coder",
      status: "completed",
      chunkKind: "status",
      outputChunk: "\n✅ [节点完成 step_1]\n"
    });

    const node = detail.nodes.step_1;
    expect(node.thinking).toBe("先检查 TaskThread 的折叠逻辑");
    expect(node.phases).toEqual(["读取文件 apps/desktop/src/components/TaskThread.tsx"]);
    expect(getNodeResultText(node)).toBe("已完成修复：\n1. 结果直接展示\n2. 过程默认折叠");
  });

  it("extracts clean result text from legacy task events without chunkKind", () => {
    const legacyRaw = [
      "▶ [启动节点 step_1: 调研] 分配专家: 架构师",
      "这是最终的调研结论。",
      "- 结论一",
      "✅ [节点完成 step_1]"
    ].join("\n");
    expect(stripStatusBanners(legacyRaw)).toBe("这是最终的调研结论。\n- 结论一");
  });

  it("identifies system orchestrator nodes across follow-up rounds", () => {
    expect(isSystemNodeId("planner")).toBe(true);
    expect(isSystemNodeId("r2_planner")).toBe(true);
    expect(isSystemNodeId("summary")).toBe(true);
    expect(isSystemNodeId("r3_orchestrator-error")).toBe(true);
    expect(isSystemNodeId("step_1")).toBe(false);
    expect(isSystemNodeId("r2_step_1")).toBe(false);
  });

  it("keeps an interview distinct from delivery until the next user turn", () => {
    let detail = applyTaskEvent(emptyDetail(true), { type: "task.finished", status: "waiting_input" });
    expect(detail.finished).toBe("waiting_input");
    detail = applyTaskEvent(detail, { type: "task.follow_up", prompt: "全部按推荐", round: 2 });
    expect(detail.finished).toBeUndefined();
    detail = applyTaskEvent(detail, { type: "task.finished", status: "completed" });
    expect(detail.items.filter((item) => item.kind === "finished")).toEqual([
      { kind: "finished", status: "waiting_input" }, { kind: "finished", status: "completed" }
    ]);
  });

  it("only surfaces the swarm a new round actually used", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, { seq: 1, type: "ephemeral.agent_created", agentId: "lead_1", name: "组长", role: "lead" });
    detail = applyTaskEvent(detail, { seq: 2, type: "ephemeral.task_published", boardTaskId: "t1", title: "子任务", publisherAgentId: "lead_1" });
    detail = applyTaskEvent(detail, { seq: 3, type: "ephemeral.swarm_destroyed", destroyedCount: 1 });
    expect(swarmForRound(detail.swarm, 1)?.tasks.map((t) => t.id)).toEqual(["t1"]);
    expect(swarmForRound(detail.swarm, 1)?.actions?.map((a) => a.kind)).toEqual([
      "agent_created",
      "task_published"
    ]);
    expect(swarmForRound(detail.swarm, 1)?.destroyed).toBe(true);

    // 第二轮跟进没有再用多 Agent：本轮不出现协同卡片
    detail = applyTaskEvent(detail, { seq: 4, type: "task.follow_up", prompt: "再补一句话", round: 2 });
    expect(swarmForRound(detail.swarm, 2)).toBeUndefined();

    // 第三轮真的用到了：只展示本轮新建的 Agent / 任务板
    detail = applyTaskEvent(detail, { seq: 5, type: "task.follow_up", prompt: "再并发查一次", round: 3 });
    detail = applyTaskEvent(detail, { seq: 6, type: "ephemeral.agent_created", agentId: "lead_2", name: "组长二", role: "lead" });
    detail = applyTaskEvent(detail, { seq: 7, type: "ephemeral.task_published", boardTaskId: "t2", title: "新子任务", publisherAgentId: "lead_2" });
    expect(swarmForRound(detail.swarm, 3)?.agents.map((a) => a.id)).toEqual(["lead_2"]);
    expect(swarmForRound(detail.swarm, 3)?.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(swarmForRound(detail.swarm, 3)?.destroyed).toBe(false);
    expect(swarmForRound(detail.swarm, 2)).toBeUndefined();
  });

  it("records task send and claim actions for the execution view", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "ephemeral.agent_created",
      agentId: "a1",
      name: "执行者",
      role: "worker"
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "ephemeral.task_published",
      boardTaskId: "t1",
      title: "子任务",
      publisherAgentId: "lead_1"
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "ephemeral.task_claimed",
      boardTaskId: "t1",
      agentId: "a1",
      agentName: "执行者"
    });

    expect(detail.swarm?.actions?.map((action) => action.kind)).toEqual([
      "agent_created",
      "task_published",
      "task_claimed"
    ]);
    expect(detail.swarm?.actions?.find((action) => action.kind === "task_claimed")).toMatchObject({
      boardTaskId: "t1",
      title: "子任务",
      agentId: "a1",
      agentName: "执行者"
    });
  });

  it("replays claim, actual start, reported progress, and verified terminal state separately", () => {
    let detail = emptyDetail(true);
    for (const [i, entry] of [
      { type: "ephemeral.task_published", title: "测试", publisherAgentId: "lead" },
      { type: "ephemeral.task_claimed", agentId: "worker", agentName: "执行者" }
    ].entries()) detail = applyTaskEvent(detail, { seq: i+1, boardTaskId: "x", ...entry });
    expect(detail.swarm?.tasks[0]?.status).toBe("claimed");
    detail = applyTaskEvent(detail, { seq: 3, boardTaskId: "x", type: "ephemeral.task_started", timestamp: 1000 });
    expect(detail.swarm?.tasks[0]?.status).toBe("running");
    detail = applyTaskEvent(detail, { seq: 4, boardTaskId: "x", type: "ephemeral.progress", phase: "验证", summary: "正在运行测试", percent: 90, timestamp: 2000 });
    detail = applyTaskEvent(detail, { seq: 5, boardTaskId: "x", type: "ephemeral.task_finished", status: "completed", outputSummary: "测试通过" });
    detail = applyTaskEvent(detail, { seq: 6, boardTaskId: "x", type: "ephemeral.progress", summary: "迟到的汇报" });
    expect(detail.swarm?.tasks[0]).toMatchObject({ status: "completed", outputSummary: "测试通过", progress: [{ percent: 90, timestamp: 2000 }] });
    expect(detail.swarm?.actions?.map((action) => action.kind)).toEqual([
      "task_published", "task_claimed", "task_started", "task_progress", "task_finished"
    ]);
  });

  it("does not release a busy Agent for a failed queued assignment or any other outstanding claim", () => {
    let detail = emptyDetail(true);
    for (const event of [
      { type: "ephemeral.agent_created", agentId: "a1" },
      { type: "ephemeral.task_published", boardTaskId: "active" },
      { type: "ephemeral.task_claimed", boardTaskId: "active", agentId: "a1" },
      { type: "ephemeral.task_started", boardTaskId: "active", agentId: "a1" },
      { type: "ephemeral.task_published", boardTaskId: "queued", assigneeAgentId: "a1" },
      { type: "ephemeral.task_finished", boardTaskId: "queued", status: "failed", agentId: "a1" },
      { type: "ephemeral.task_published", boardTaskId: "other" },
      { type: "ephemeral.task_claimed", boardTaskId: "other", agentId: "a1" },
      { type: "ephemeral.task_finished", boardTaskId: "active", status: "cancelled", agentId: "a1" }
    ]) detail = applyTaskEvent(detail, event);

    expect(detail.swarm?.agents[0]?.status).toBe("busy");
    expect(detail.swarm?.tasks.map(task => task.status)).toEqual(["cancelled", "failed", "claimed"]);
    detail = applyTaskEvent(detail, { type: "ephemeral.task_finished", boardTaskId: "other", status: "cancelled", agentId: "a1" });
    expect(detail.swarm?.agents[0]?.status).toBe("idle");
  });

  it("preserves an interrupted turn when replaying daemon restart recovery", () => {
    const detail = applyTaskEvent(emptyDetail(true), {
      type: "task.finished", taskId: "alpha", status: "interrupted", reason: "daemon-restart", seq: 1
    });
    expect(detail.finished).toBe("interrupted");
    expect(detail.items).toEqual([{ kind: "finished", status: "interrupted" }]);
  });

  it("preserves the daemon's final error even when all model steps finished", () => {
    const error = "工作树自动提交失败";
    const detail = applyTaskEvent(emptyDetail(true), { type: "task.finished", status: "failed", error });
    expect(detail.items).toEqual([{ kind: "finished", status: "failed", error }]);
  });

  it("shows a withdrawn command as expired rather than a user rejection", () => {
    const requested = applyTaskEvent(emptyDetail(true), {
      type: "approval.required", approvalId: "cmd", taskId: "alpha", actionType: "pty.execCommand"
    });
    const detail = applyTaskEvent(requested, { type: "approval.resolved", approvalId: "cmd",
      approved: false, auto: true, resolvedBy: "policy:terminal-profile-changed" });
    expect(detail.items[0]).toMatchObject({ expired: true });
    expect(detail.items[0]).not.toHaveProperty("approved");
  });

  it("expires only unanswered approvals if a recording ends without expiry events", () => {
    let detail = emptyDetail(true);
    for (const approvalId of ["a", "b"]) {
      detail = applyTaskEvent(detail, { type: "approval.required", approvalId, taskId: "alpha", actionType: "fs.writeFile" });
    }
    detail = applyTaskEvent(detail, { type: "approval.resolved", approvalId: "a", approved: true });
    detail = applyTaskEvent(detail, { type: "task.finished", status: "interrupted" });
    expect(detail.items[0]).toMatchObject({ resolved: true, approved: true });
    expect(detail.items[0]).not.toHaveProperty("expired");
    expect(detail.items[1]).toMatchObject({ expired: true });
    expect(detail.items[1]).not.toHaveProperty("approved");
  });

  it("settles lingering running nodes when task.finished arrives", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, {
      seq: 1,
      type: "dag.plan_created",
      plan: {
        goalSummary: "调研差异",
        nodes: [{ id: "step_1", title: "调研", expertId: "general-assistant", instruction: "调研", dependsOn: [] }]
      }
    });
    detail = applyTaskEvent(detail, {
      seq: 2,
      type: "dag.node_update",
      nodeId: "step_1",
      expertId: "general-assistant",
      status: "running",
      phase: "执行命令",
      timestamp: 1000
    });
    detail = applyTaskEvent(detail, {
      seq: 3,
      type: "task.finished",
      status: "completed",
      timestamp: 2000
    });
    expect(detail.nodes.step_1.status).toBe("completed");
    expect(detail.nodes.step_1.completedAt).toBe(2000);
    expect(detail.nodes.step_1.steps?.[0]?.endedAt).toBe(2000);
  });

  it("keeps one final answer per turn and replaces instead of appending", () => {
    let detail = emptyDetail(true);
    // 同一轮下发两次（实时 + 重放）：只保留最后一份，不叠加
    detail = applyTaskEvent(detail, { seq: 1, type: "task.final_answer", round: 1, status: "completed", finalAnswer: "## 结论\n\n先看代码。" });
    detail = applyTaskEvent(detail, { seq: 2, type: "task.final_answer", round: 1, status: "completed", finalAnswer: "## 结论\n\n最终答案。" });
    expect(getFinalAnswer(detail, 1)).toBe("## 结论\n\n最终答案。");
    expect(getFinalAnswer(detail, 2)).toBe("");

    // 跟进轮次各自一份，不互相覆盖
    detail = applyTaskEvent(detail, { seq: 3, type: "task.follow_up", prompt: "再改一处", round: 2 });
    detail = applyTaskEvent(detail, { seq: 4, type: "task.final_answer", round: 2, status: "completed", finalAnswer: "已改完。" });
    expect(getFinalAnswer(detail, 1)).toBe("## 结论\n\n最终答案。");
    expect(getFinalAnswer(detail, 2)).toBe("已改完。");
  });

  it("keeps an answer pending until host settlement and ignores replaced attempts", () => {
    let detail = applyTaskEvent(emptyDetail(true), { seq: 1, type: "task.started", round: 1, attemptId: "live" });
    const proposal = { type: "task.final_answer", round: 1, status: "completed", finalAnswer: "draft", attemptId: "live" };
    detail = applyTaskEvent(detail, { ...proposal, seq: 2 });
    expect(detail.finalAnswers?.[1]?.status).toBe("pending");
    detail = applyTaskEvent(detail, { ...proposal, type: "task.finished", seq: 3, attemptId: "old", status: "failed" });
    expect(detail.finished).toBeUndefined();
    detail = applyTaskEvent(detail, { ...proposal, type: "task.round_settled", seq: 4, status: "failed" });
    expect(detail.finished).toBeUndefined();
    expect(detail.finalAnswers?.[1]?.status).toBe("failed");
    detail = applyTaskEvent(detail, { ...proposal, seq: 5 });
    expect(detail.finalAnswers?.[1]?.status).toBe("failed");
  });

  it("uses the host settlement for live and replayed answers after a failed check", () => {
    const answer = { seq: 1, type: "task.final_answer", round: 1, status: "completed", finalAnswer: "draft", sourceNodeId: "n" };
    const terminal = { seq: 2, type: "task.finished", round: 1, status: "failed", finalAnswer: "checks failed" };
    const draft = applyTaskEvent(emptyDetail(true), answer);
    const live = applyTaskEvent(draft, terminal);
    expect(live.finalAnswers?.[1]).toEqual({ round: 1, text: "checks failed", status: "failed", sourceNodeId: "n" });
    expect(applyTaskEvent(emptyDetail(true), terminal).finalAnswers?.[1]?.status).toBe("failed");
    expect(applyTaskEvent(live, { ...answer, seq: 3 }).finalAnswers).toEqual(live.finalAnswers);
    expect(applyTaskEvent(draft, { ...terminal, finalAnswer: "" }).finalAnswers?.[1])
      .toMatchObject({ text: "draft", status: "failed" });
  });

  it("falls back to the terminal finalAnswer copy for daemons without task.final_answer", () => {
    const detail = applyTaskEvent(emptyDetail(true), {
      seq: 7, type: "task.finished", status: "completed", round: 1, finalAnswer: "已完成修复。[VERIFY_PASSED]"
    });
    expect(getFinalAnswer(detail, 1)).toBe("已完成修复。");
    // cancelled / interrupted 不带答案，不能凭空造出一份
    const cancelled = applyTaskEvent(emptyDetail(true), { seq: 8, type: "task.finished", status: "cancelled", finalAnswer: "半成品" });
    expect(getFinalAnswer(cancelled, 1)).toBe("");
  });

  it("drops superseded final answers when a turn is edited or recalled", () => {
    let detail = emptyDetail(true);
    detail = applyTaskEvent(detail, { seq: 1, type: "task.final_answer", round: 1, status: "completed", finalAnswer: "第一轮" });
    detail = applyTaskEvent(detail, { seq: 2, type: "task.follow_up", prompt: "继续", round: 2 });
    detail = applyTaskEvent(detail, { seq: 3, type: "task.final_answer", round: 2, status: "completed", finalAnswer: "第二轮" });
    detail = applyTaskEvent(detail, { seq: 4, type: "task.round_recalled", round: 2 });
    expect(getFinalAnswer(detail, 1)).toBe("第一轮");
    expect(getFinalAnswer(detail, 2)).toBe("");
    detail = applyTaskEvent(detail, { seq: 5, type: "task.turn_edited", round: 1 });
    expect(getFinalAnswer(detail, 1)).toBe("");
  });
});
