import { describe, expect, it } from "vitest";
import { formatTaskInputReply, TaskInputSchema } from "@myagent/protocol-sdk";
import { applyTaskEvent, emptyDetail, type ApprovalItem } from "./workspace-types";
import { chatGitDecisionTasks, completeAnswer, decisionQueue, reviewable } from "./decision-queue";

const task = { id: "alpha", status: "waiting_input", round: 1 };
const key = { requestId: "c0bb98d4-98dd-4f55-bd2e-438804548f50", round: 1 };
const input = { ...key, sections: [
  { nodeId: "first", questions: [{ id: "Q1", question: "显示方式", options: ["列表", "表格"], recommendation: "列表" }] },
  { nodeId: "second", questions: [{ id: "Q1", question: "标题" }] }
] };
const event = { type: "task.finished", taskId: task.id, status: "waiting_input", input, seq: 5 };
const waiting = applyTaskEvent(emptyDetail(true), event);
const approval: ApprovalItem = { taskId: task.id, actionType: "fs.writeFile", approvalId: "a", summary: "修改标题",
  payload: { filePath: "example.txt", unifiedDiff: "+Title" } };

describe("conversation decision queue", () => {
  it("keeps a live Git ticket through task completion until that ticket expires or resolves", () => {
    const git = { ...approval, approvalId: "git_one", actionType: "git.commit", payload: { identity: "user", planId: "one" } };
    const completed = { ...task, status: "completed" };
    let detail = applyTaskEvent(emptyDetail(true), { type: "approval.required", ...git });
    detail = applyTaskEvent(detail, { type: "approval.required", ...approval });
    detail = applyTaskEvent(detail, { type: "task.finished", taskId: task.id, status: "completed" });
    expect(decisionQueue([completed], { alpha: detail }, [git, approval])).toMatchObject([{ approval: git }]);
    expect(decisionQueue([completed], { alpha: detail }, [])).toEqual([]);
    for (const type of ["approval.expired", "approval.resolved"]) {
      const ended = applyTaskEvent(detail, { type, taskId: task.id, approvalId: git.approvalId, approved: true });
      expect(decisionQueue([completed], { alpha: ended }, [git])).toEqual([]);
    }
  });
  it("only shows the originating chat's pending plans when several sessions and the Git panel share a repo", () => {
    const git = { ...approval, taskId: "git:repo", actionType: "git.push", approvalId: "git_a",
      payload: { identity: "owner", planId: "a", chatSessionId: "a" } };
    const other = { ...git, approvalId: "git_b", payload: { ...git.payload, planId: "b", chatSessionId: "b" } };
    const panel = { ...git, approvalId: "git_panel", payload: { planId: "panel" } };
    const list = [other, panel, git];
    const messages = [{ role: "assistant", content: "执行已审批计划 b" }];
    const visible = chatGitDecisionTasks(list, messages, "session A", "a");
    expect(decisionQueue(visible, {}, list)).toMatchObject([{ approval: git }]);
    expect(chatGitDecisionTasks(list, messages, "unrelated", "c")).toEqual([]);
    const legacy = [git, other].map(item => ({ ...item, payload: { ...item.payload, chatSessionId: undefined } }));
    expect(decisionQueue(chatGitDecisionTasks(legacy, messages), {}, legacy)).toMatchObject([{ approval: legacy[1] }]);
  });
  it("accepts a real wait only for the task and turn on screen; replay is idempotent", () => {
    expect(decisionQueue([task,task], { alpha: waiting }, [])).toHaveLength(1);
    expect(decisionQueue([{ ...task, id: "beta" }], { alpha: waiting }, [])).toHaveLength(0);
    expect(decisionQueue([{ ...task, round: 2 }], { alpha: waiting }, [])).toHaveLength(0);
    expect(applyTaskEvent(waiting, event)).toBe(waiting);
    expect(decisionQueue([task], { alpha: waiting }, [approval])[0].kind).toBe("question");
  });
  it("never parses prose or revives a decision after reply, cancellation, edit or recall", () => {
    for (const update of [{ type: "task.follow_up", round: 2 }, { type: "task.turn_edited" },
      { type: "task.round_recalled", round: 1 }, { type: "task.started" }, { ...event, status: "cancelled" },
      { ...event, input: undefined }, { ...event, input: { ...key, sections: [] } }]) {
      const next = applyTaskEvent(waiting, { ...update, seq: 6 });
      expect(next.input).toBeUndefined();
      expect(applyTaskEvent(next, event).input).toBeUndefined();
    }
    expect(applyTaskEvent(emptyDetail(true), { type: "dag.node_update", nodeId: "1", outputChunk: JSON.stringify(event) }).input).toBeUndefined();
  });
  it("requires a scoped worker instruction and exact Git revision for CLI completion", () => {
    const request = { ...approval, actionType: "terminal.complete", payload: {
      workerId: "w", instructionId: 12, round: 1, branch: "topic", parent: "1".repeat(40), tree: "a".repeat(40)
    }};
    expect(decisionQueue([{ ...task, status: "running" }], {}, [request])).toHaveLength(1);
    expect(reviewable(request)).toBe(true);
    expect(reviewable({...request, payload:{...request.payload, tree: ""}})).toBe(false);
    expect(decisionQueue([{ ...task, status: "running", round: 2 }], {}, [request])).toEqual([]);
  });
  it("offers a live scoped approval once, never replays a stale action or takes over computer use", () => {
    const running = { ...task, status: "running" };
    const detail = applyTaskEvent(emptyDetail(true), { ...approval, type: "approval.required" });
    const resolved = applyTaskEvent(detail, { type: "approval.resolved", approvalId: "a", approved: false });
    expect(decisionQueue([running], { alpha: detail }, [])).toHaveLength(0);
    expect(decisionQueue([running], { alpha: resolved }, [approval])).toHaveLength(0);
    expect(decisionQueue([running], { alpha: detail }, [approval, { ...approval, taskId: "other" },
      { ...approval, actionType: "computer.session" }, { ...approval, actionType: "terminal.input" },
      { ...approval, actionType: "plan.review", payload: { round: 2 } }])).toHaveLength(1);
    expect(reviewable(approval)).toBe(true);
    expect(reviewable({ ...approval, payload: { filePath: "no-diff" } })).toBe(false);
    expect(reviewable({ ...approval, actionType: "computer.session" })).toBe(false);
    expect(reviewable({
      ...approval,
      actionType: "mcp.tool",
      summary: "调用 MCP 工具 GitHub/list_pulls",
      payload: { serverName: "GitHub", toolName: "list_pulls", readOnlyMcp: true, args: {} }
    })).toBe(true);
  });
  it.each([
    { type: "approval.expired", actionType: "fs.writeFile" },
    { type: "plan.review_expired", actionType: "plan.review", round: 1 }
  ])("removes only the matching decision on $type even if approval.list is stale", (expiry) => {
    const running = { ...task, status: "running" };
    const stale = { ...approval, actionType: expiry.actionType, payload: expiry.round ? { round: expiry.round } : approval.payload };
    const live = { ...approval, approvalId: "b" };
    let detail = applyTaskEvent(emptyDetail(true), { type: "approval.required", ...stale, seq: 1 });
    detail = applyTaskEvent(detail, { type: "approval.required", ...live, seq: 2 });
    const expired = { ...expiry, taskId: task.id, approvalId: stale.approvalId, reason: "daemon-restart", seq: 3 };
    detail = applyTaskEvent(detail, expired);

    expect(decisionQueue([running], { alpha: detail }, [stale, live])).toMatchObject([{ approval: live }]);
    const item = detail.items[0];
    expect(item).toMatchObject({ kind: "approval", expired: true });
    expect(item).not.toHaveProperty("approved", expect.any(Boolean));
    expect(applyTaskEvent(detail, expired)).toBe(detail);
  });
  it("matches parallel questions by position even for duplicate model IDs; no recommendation is preselected", () => {
    expect(completeAnswer(undefined)).toBe(false);
    expect(completeAnswer({ text: "  " })).toBe(false);
    expect(completeAnswer({ choice: 0 })).toBe(true);
    const answers = [{ choice: 1 }, { text: "  交付清单  " }];
    const prompt = formatTaskInputReply(TaskInputSchema.parse(input), { ...key, answers });
    expect(prompt).toContain('Q1：选择第 2 项 "表格"');
    expect(prompt).toContain('Q2："交付清单"');
    expect(prompt).not.toContain("列表");
    for (const value of [{ ...key, answers, approved: true }, { ...key, answers, round: 2 },
      { ...key, answers: [{ choice: 2 }, { text: "x" }] }, { ...key, answers: [{ choice: 1 }] },
      { ...key, answers: [{ choice: 1 }, { text: " " }] }, { ...key, answers: [{ choice: 1 }, { choice: 0 }] }]) {
      expect(() => formatTaskInputReply(input, value)).toThrow();
    }
  });
});
