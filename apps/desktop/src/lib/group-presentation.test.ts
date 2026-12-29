import { describe, expect, it } from "vitest";
import type { GroupBoardTaskView, GroupMessageView } from "./workspace-types";
import { groupAnswer, groupBoardColumns, groupPlanDisplay, groupReviewSummary, latestGroupPreview, messagePreview, recentGroupAssets } from "./group-presentation";

function message(content: string, overrides: Partial<GroupMessageView> = {}): GroupMessageView {
  return {
    id: 1, groupId: "g", sender: "bot", botId: "b", kind: "text", content, taskId: null,
    meta: null, createdAt: 10, ...overrides
  };
}

function task(status: GroupBoardTaskView["status"], output: string | null = null): GroupBoardTaskView {
  return {
    id: status, groupId: "g", title: "检查登录", instruction: "补上单测", publisher: "user",
    status, claimedByBotId: null, taskId: null, progress: [], output, error: null,
    createdAt: 0, updatedAt: 30, completedAt: null
  };
}

const notice = (name: string, size: number) =>
  "**已生成素材（已写入项目目录）**\n- `assets/" + name + "`（图片，" + size + " B）";

describe("群聊工作区", () => {
  it("验收先展示剩余阻塞，折叠前文，复制和搜索保留完整的公开结论", () => {
    const details = "### 已通过\n\n停止和发送相邻。";
    const blocker = "### 剩余阻塞\n\n在 900px 和 620px 下工具区会上移。";
    const raw = "【验收阶段】【总控】" + details + "\n\n" + blocker + "\n\nREVIEW: BLOCKED";
    const answer = groupAnswer(raw);
    expect(groupReviewSummary(answer)).toEqual({ summary: blocker, details });
    expect(answer.body).toBe(details + "\n\n" + blocker);
    expect(messagePreview(message(raw))).toContain("停止和发送相邻");
    expect(messagePreview(message(raw))).not.toContain("REVIEW:");
    expect(messagePreview(message(raw, { sender: "user" }))).toContain("REVIEW:");
    expect(groupAnswer("REVIEW: PASS").body).toBe("验收通过");
    const accepted = "### 四、最终结论\n\n验收通过，待确认是否合并。";
    expect(groupReviewSummary(groupAnswer(details + "\n\n" + accepted + "\nREVIEW: PASS")))
      .toEqual({ summary: accepted, details });
    expect(groupReviewSummary(groupAnswer("无需修改，仅缺复测。\nREVIEW: BLOCKED"))).toBeUndefined();
    expect(groupAnswer("REVIEW: PASS\nREVIEW: BLOCKED").verdict).toBeUndefined();
    expect(groupAnswer("示例\n> REVIEW: PASS").body).toContain("> REVIEW: PASS");
  });

  it("只把当前计划最近一次验收绑定的受阻回执当作未通过，兼容旧记录", () => {
    const review = message("验收中", { id: 2, sender: "system", meta: { sourceMessageId: 1, planState: "reviewing" } });
    const response = message("工具区回弹\nREVIEW: BLOCKED", { id: 3, meta: { replyToId: review.id } });
    const paused = message("总控未确认验收通过，已保留全部交付。", {
      id: 4, sender: "system", meta: { sourceMessageId: 1, planState: "paused" }
    });
    const history = [review, response, paused];
    expect(groupPlanDisplay([review], 1, "b").hiddenNotices.size).toBe(0);
    expect(groupPlanDisplay(history, 1, "b")).toEqual({ state: "paused", blocked: true, hiddenNotices: new Set([2, 4]) });
    expect(groupPlanDisplay(history, 1, "other").blocked).toBe(false);
    expect(groupPlanDisplay(history, 2, "b").blocked).toBe(false);
    expect(groupPlanDisplay([review, { ...response, meta: { replyToId: 1 } }, paused], 1, "b").blocked).toBe(false);
    expect(groupPlanDisplay([{ ...paused, meta: { ...paused.meta, reviewBlocked: true } }], 1).blocked).toBe(true);
    const running = message("继续修复", { id: 5, sender: "system", meta: { sourceMessageId: 1, planState: "executing" } });
    expect(groupPlanDisplay([...history, running], 1, "b"))
      .toEqual({ state: "executing", blocked: false, hiddenNotices: new Set([2, 4]) });
  });

  it("复制使用完整公开正文，排除编排、派发和素材清单", () => {
    const body = "结论\n\n" + "保留全文".repeat(180);
    const answer = groupAnswer("▶ [启动节点 1]\n" + body + "\n\n" + notice("test.png", 3) +
      "\n\n```group-dispatch\ninternal\n```");
    expect(answer.body).toBe(body);
    expect(answer.assets).toHaveLength(1);
  });

  it("更正和撤回后预览跳过失效回复，不会搜索到旧文本", () => {
    const source = message("已更正", { sender: "user", meta: { editState: "discussion", revision: 2 } });
    const hidden = message("旧回复", { id: 2, meta: { editState: "superseded", revision: 2 } });
    expect(latestGroupPreview([source, hidden])).toBe(source);
    expect(latestGroupPreview([source, hidden], "旧回复")).toBeUndefined();
    const recalled = message("已更正", { sender: "user", meta: { editState: "recalled", revision: 3 } });
    expect(messagePreview(latestGroupPreview([recalled, hidden])!)).toBe("已撤回一条消息");
    expect(latestGroupPreview([recalled, hidden], "已更正")).toBeUndefined();
  });

  it("任务状态在四列间不重不漏，保留派发与审核的先后顺序", () => {
    const states: GroupBoardTaskView["status"][] = [
      "open", "queued", "claimed", "pending_approval", "approved", "running", "revising",
      "waiting_dependency", "submitted", "completed", "failed", "cancelled"
    ];
    const tasks = states.map(status => task(status));
    expect(groupBoardColumns(tasks).map(c => c.tasks.map(t => t.status))).toEqual([
      ["open", "approved", "waiting_dependency"], ["queued", "claimed", "running", "revising"],
      ["pending_approval", "submitted"], ["completed", "failed", "cancelled"]
    ]);
    expect(tasks.map(t => t.status)).toEqual(states);
  });

  it("搜索和群预览隐藏完整及尚未闭合的派发指令", () => {
    for (const block of ["```group-dispatch\nsecret\n```", "```options\nsecret"]) {
      expect(messagePreview(message("回复\n\n   内容\n" + block))).toBe("回复 内容");
    }
  });

  it("共享文件按最近生成顺序合并任务、消息和结果，同一路径保留最新版", () => {
    const messages = [
      message(notice("hero.png", 1)),
      message("执行结束", { sender: "system", kind: "result", meta: { result: notice("logo.svg", 2) } }),
      message(notice("draft.png", 4), { sender: "user" })
    ];
    const files = recentGroupAssets(messages, [task("completed", notice("hero.png", 3))]);
    expect(files.map(f => [f.path, f.bytes])).toEqual([["assets/hero.png", 3], ["assets/logo.svg", 2]]);
  });

  it("普通文件引用不会被误识别为已落盘的共享文件", () => {
    expect(recentGroupAssets([message("请参考 assets/example.png")], [task("open")])).toEqual([]);
  });
});

it("uses the engine snapshot even without review text and formats metadata-only verdicts", () => {
  const plan = { groupId: "g", threadId: "thread", sourceId: 1, version: 3, state: "paused" as const,
    reviewCount: 1, continuation: "verify" as const };
  expect(groupPlanDisplay([], 1, "b", plan)).toMatchObject({ state: "paused", blocked: true });
  expect(groupPlanDisplay([], 2, "b", plan).blocked).toBe(false);
  const old = message("旧状态", { id: 2, sender: "system", meta: { sourceMessageId: 1, planState: "paused", reviewBlocked: true } });
  expect(groupPlanDisplay([old], 1, "b", { ...plan, state: "executing", continuation: undefined }))
    .toMatchObject({ state: "executing", blocked: false });
  expect(groupAnswer("Still moving.", "BLOCKED")).toMatchObject({ body: "Still moving.", verdict: "BLOCKED" });
  expect(groupAnswer("", "PASS").body).toBe("验收通过");
});
