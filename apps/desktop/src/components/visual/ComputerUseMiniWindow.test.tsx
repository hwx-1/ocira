import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { applyTaskEvent, emptyDetail, type ApprovalItem, type TaskDetail } from "../../lib/workspace-types";
import { actionsFor, actionStatus, formatAppLabel, selectComputerActivity } from "../../lib/computer-preview";
import { ComputerUseContext, ComputerUseMiniWindow, ComputerUseRecap, RemoteComputerApproval } from "./ComputerUseMiniWindow";

const task = { id: "task-a", status: "running" };
const event = {
  type: "computer.action", taskId: task.id, actionId: "a", actionType: "computer.type",
  frontApp: "com.example.Editor", timestamp: 100, status: "running",
  text: "secret", keys: "secret", summary: "secret", reason: "secret", description: "secret", error: "secret"
};
const approval: ApprovalItem = {
  approvalId: "a1", taskId: task.id, actionType: "computer.type", summary: "secret",
  payload: { text: "secret", reason: "secret", command: "secret", source: "agent", frontApp: "com.example.Editor" }
};
const frame = "data:image/jpeg;base64,YWJj";
function build(...events: Record<string, unknown>[]) {
  return events.reduce<TaskDetail>(applyTaskEvent, emptyDetail(true));
}
function render(detail: TaskDetail, approvals: ApprovalItem[] = [], connected = true, remote = false) {
  const resolve = vi.fn();
  const cancel = vi.fn();
  const html = renderToStaticMarkup(
    <ComputerUseContext.Provider value={{ details: { [task.id]: detail }, approvals, connected, busy: {},
      resolve, cancel, ensureDetail: vi.fn() }}>
      <ComputerUseMiniWindow tasks={[task]} />
      <ComputerUseRecap task={task} />
      {remote && <RemoteComputerApproval />}
    </ComputerUseContext.Provider>
  );
  expect(resolve).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  return html;
}
describe("scoped computer use", () => {
  it("does not retain the live approval payload in timeline items", () => {
    const detail = build({ ...approval, type: "approval.required", desktopOnly: true, summary: "输入文本" });
    expect(JSON.stringify(detail.items)).not.toContain("secret");
    expect(detail.items[0]).toMatchObject({ kind: "approval", approval: { approvalId: "a1", payload: {} } });
    expect(render(detail, [approval])).toContain("查看申请");
  });
  it("uses only running tasks belonging to this conversation", () => {
    const other = { ...event, taskId: "b" };
    const details = { [task.id]: build(other), b: build(other) };
    const list = [{ ...approval, taskId: "b" }, { ...approval, taskId: "remote_b" }];
    expect(selectComputerActivity([task], details, list)).toEqual({ pending: [], executing: [] });
    expect(render(details[task.id], list)).toBe("");
  });
  it("keeps action ids distinct across tasks and ignores malformed events", () => {
    const result = build(event, { ...event, taskId: "b" }, { ...event, taskId: "remote_b" },
      { ...event, actionId: "" }, { ...event, actionId: "bad", status: "unknown" },
      { ...event, actionId: "bad", actionType: "computer.session" });
    expect(result.computerActions?.map(a => a.taskId)).toEqual(["task-a", "b"]);
  });
  it("separates pending approval from completion and never exposes typed text or screen by default", () => {
    const detail = build({ ...event, status: "awaiting_approval", screenshotDataUrl: frame },
      { type: "approval.resolved", approved: true, approvalId: "a1" });
    expect(detail.computerActions?.[0].status).toBe("awaiting_approval");
    expect(JSON.stringify(detail.computerActions)).not.toMatch(/secret|data:image/);
    const html = render(detail, [approval]);
    expect(html).toContain("查看申请");
    expect(html).toContain("等待审批");
    expect(html).not.toMatch(/secret|允许一次|data:image|<img/);
  });
  it("never uses another action, a remote stream, SVG or an external URL as a preview", () => {
    for (const screenshotDataUrl of ["https://invalid.test/s.png", "data:image/svg+xml;base64,YWJj",
      "data:image/png;base64,<img>", "data:image/jpeg;base64," + "A".repeat(4200000)]) {
      const detail = build({ type: "computer.frame", dataUrl: frame }, { ...event, screenshotDataUrl });
      expect(detail.computerActions?.[0].screenshotDataUrl).toBeUndefined();
      expect(render(detail)).not.toContain("查看本步快照");
    }
    const detail = build({ ...event, screenshotDataUrl: frame });
    expect(render(detail)).toContain("查看本步快照");
    expect(render(detail)).not.toMatch(/secret|data:image|<img/);
  });
  it("keeps only two recent frames without dropping the first turn's summary", () => {
    const detail = build(...Array.from({ length: 45 }, (_, n) => ({
      ...event, status: "completed", actionId: String(n), screenshotDataUrl: frame
    })), { type: "task.follow_up", round: 3 }, { ...event, actionId: "latest" });
    expect(actionsFor(task.id, detail, 1)).toHaveLength(45);
    expect(actionsFor(task.id, detail, 3)).toHaveLength(1);
    expect(actionsFor(task.id, detail).filter(a => a.screenshotDataUrl)).toHaveLength(2);
    expect(render(detail)).not.toContain("查看本步快照");
  });
  it("does not reopen completed results on replay, stale seq, terminal regression or follow-up", () => {
    const detail = build({ ...event, seq: 1 }, { ...event, seq: 2, status: "completed" },
      { ...event, seq: 2 }, { ...event, seq: 3 });
    const html = render(detail);
    expect(html).toContain("完成 1");
    expect(html).not.toContain("data-computer-preview");
    const follow = build(event, { type: "task.finished", status: "interrupted" }, { type: "task.follow_up" });
    expect(render(follow)).toContain("未完成 1");
    expect(render(follow)).not.toContain("data-computer-preview");
  });
  it("settles incomplete actions, including when cancellation has no terminal action event", () => {
    for (const status of ["failed", "cancelled", "completed", "waiting_input", "interrupted"]) {
      const detail = build(event, { type: "task.finished", status }, { ...event, status: "completed" });
      const html = render(detail, [approval]);
      expect(html).toContain("未完成 1");
      expect(html).not.toMatch(/data-computer-preview|允许一次|停止整个任务/);
    }
  });
  it("keeps remote requests isolated, identifies scope and prevents stale offline actions", () => {
    const remote: ApprovalItem = { ...approval, actionType: "computer.session", taskId: "remote_abc",
      payload: { mode: "view", durationMinutes: 5, source: "remote" } };
    const html = render(emptyDetail(true), [remote], true, true);
    expect(html).toContain("仅观看屏幕");
    expect(html).toContain("5 分钟");
    expect(html).not.toContain("data-computer-preview");
    expect(render(build(event), [approval, remote], false, true)).not.toMatch(/查看申请|data-computer-preview|停止整个任务/);
  });
  it("differentiates refusal, failure, disconnection and interruption", () => {
    const detail = build({ ...event, status: "failed", error: "用户拒绝该动作：secret" },
      { ...event, actionId: "b", status: "failed" }, { ...event, actionId: "c" });
    const [refused, failed, running] = actionsFor(task.id, detail);
    expect(actionStatus(refused, false, true)).toBe("已拒绝");
    expect(actionStatus(failed, false, true)).toBe("失败");
    expect(actionStatus(running, true, false)).toBe("连接已断开");
    expect(actionStatus(running, false, true)).toBe("未完成");
    expect(render(detail)).not.toContain("secret");
  });
  it("identifies the actual app and shows only safe failure reasons in replay", () => {
    expect(formatAppLabel("com.figma.Desktop")).toBe("Figma");
    expect(formatAppLabel("com.myagent.desktop")).toBe("Ocira");
    expect(formatAppLabel("com.apple.systempreferences")).toBe("系统设置");
    const shot = { ...event, actionType: "computer.screenshot", status: "failed" };
    const detail = build(...["screen_recording", "target_changed", "vision_failed", "secret"].map((failureCode, index) =>
      ({ ...shot, failureCode, actionId: String(index) })));
    const [permission, focus, vision, unknown] = actionsFor(task.id, detail);
    expect(permission.failureHint).toContain("屏幕录制权限");
    expect(focus.failureHint).toContain("切回目标窗口");
    expect(vision.failureHint).toContain("视觉模型");
    expect(unknown.failureHint).toBeUndefined();
    expect(JSON.stringify(detail.computerActions)).not.toContain("secret");
  });
});

it("shows both drag endpoints and the scroll location and direction without exposing command text", () => {
  const detail = build({ ...event, actionType: "computer.drag", x: 91, y: 41, toX: 215, toY: 67 });
  const drag = render(detail);
  expect(drag).toContain("鼠标拖动");
  expect(drag).toContain("(91, 41) → (215, 67)");
  const scroll = render(build({ ...event, actionType: "computer.scroll", x: 41, y: 10, direction: "left", amount: 3 }));
  expect(scroll).toContain("(41, 10) · 向左 × 3");
  expect(scroll).not.toContain("secret");
});
