import { describe, expect, it } from "vitest";
import type { GroupChatStreamItem } from "../hooks/useCollab";
import type { BotInfo, GroupMessageView } from "./workspace-types";
import { buildDiscussionGroups, groupTaskOrigin, discussionTimeline, findDiscussionTurn, discussionPreview, stripMarkdownForPreview } from "./group-discussion";

const bot = (id: string, name: string): BotInfo => ({
  id,
  name,
  avatar: "bot",
  expertId: "expert",
  persona: "",
  preferredModelId: null,
  directory: "",
  projectPath: null,
  enabled: true,
  approvalMode: "policy",
  createdBy: "owner",
  createdAt: 0,
  updatedAt: 0
});

const bots = new Map<string, BotInfo>(
  [bot("b1", "前端审查官"), bot("b2", "后端运维"), bot("b3", "产品经理")].map((b) => [b.id, b])
);

const userMessage = (id = 1, content = "大家看下这个方案"): GroupMessageView => ({
  id,
  groupId: "g1",
  sender: "user",
  botId: null,
  kind: "text",
  content,
  taskId: null,
  meta: { mode: "chat" },
  createdAt: 1000
});

const botMessage = (id: number, botId: string, content: string, replyToId = 1): GroupMessageView => ({
  id,
  groupId: "g1",
  sender: "bot",
  botId,
  kind: "text",
  content,
  taskId: null,
  meta: { mode: "chat", replyToId, modelId: "glm-4-flash", thinking: `思考 ${botId}` },
  createdAt: 1000 + id
});

const stream = (streamId: string, botId: string, content: string, replyToId = 1): GroupChatStreamItem => ({
  streamId,
  botId,
  replyToId,
  thinking: "",
  thinkingStartedAt: null,
  content,
  startedAt: 1000
});

describe("buildDiscussionGroups", () => {
  it("单人回复与多人分屏共享忙碌状态，落库的回复优先于过时的流", () => {
    const active = stream("s1", "b1", "正在回复");
    const build = (messages: GroupMessageView[], streams: GroupChatStreamItem[]) =>
      buildDiscussionGroups({ messages: [userMessage(), ...messages], streams, bots, memberIds: ["b1", "b2"] });
    const one = build([], [active]);
    expect(one.threads.size).toBe(0);
    expect(one.replyingTo.has(1)).toBe(true);
    const done = botMessage(2, "b1", "已落库");
    expect(build([done], [active]).replyingTo.has(1)).toBe(false);
    const two = build([done], [active, stream("s2", "b2", "")]);
    expect(two.replyingTo.has(1)).toBe(true);
    expect(two.threads.get(1)?.live).toBe(true);
  });

  it("同一轮的多位 Bot 回复归组，并按群成员顺序排列", () => {
    const groups = buildDiscussionGroups({
      messages: [userMessage(), botMessage(2, "b2", "后端意见"), botMessage(3, "b1", "前端意见")],
      streams: [],
      bots,
      memberIds: ["b1", "b2", "b3"]
    });
    const thread = groups.threads.get(1);
    expect(thread?.participants.map((p) => p.botId)).toEqual(["b1", "b2"]);
    expect(thread?.participants[0].botName).toBe("前端审查官");
    expect(thread?.live).toBe(false);
    expect([...groups.hiddenMessageIds].sort()).toEqual([2, 3]);
  });

  it("部分回复中断时保留正文并显示失败", () => {
    const partial = botMessage(2, "b1", "已生成的一部分");
    partial.meta = { ...partial.meta, incomplete: true };
    const errorMsg: GroupMessageView = { id: 9, groupId: "g1", sender: "system", botId: "b1", kind: "text", content: "回复失败", taskId: null, createdAt: 1000, meta: { mode: "chat", replyToId: 1, error: "连接中断" } };
    const groups = buildDiscussionGroups({ messages: [userMessage(), partial, errorMsg, botMessage(3, "b2", "完成")], streams: [], bots, memberIds: ["b1", "b2"] });
    const p = groups.threads.get(1)?.participants.find((item) => item.botId === "b1");
    expect(p?.status).toBe("failed");
    expect(p?.content).toContain("已生成的一部分");
    expect(p?.error).toBe("连接中断");
  });

  it("只有一位 Bot 回复时不分屏，消息保持在原消息流", () => {
    const groups = buildDiscussionGroups({
      messages: [userMessage(), botMessage(2, "b1", "单独回复")],
      streams: [],
      bots,
      memberIds: ["b1", "b2"]
    });
    expect(groups.threads.size).toBe(0);
    expect(groups.hiddenMessageIds.size).toBe(0);
  });

  it("流式回复也归组，并标记为 live", () => {
    const groups = buildDiscussionGroups({
      messages: [userMessage()],
      streams: [stream("s1", "b1", "前端正在说"), stream("s2", "b2", "")],
      bots,
      memberIds: ["b1", "b2"]
    });
    const thread = groups.threads.get(1);
    expect(thread?.live).toBe(true);
    expect(thread?.participants.map((p) => p.status)).toEqual(["streaming", "streaming"]);
    expect([...groups.hiddenStreamIds].sort()).toEqual(["s1", "s2"]);
    expect(groups.hiddenMessageIds.size).toBe(0);
  });

  it("同一 Bot 既有最终消息又有残留流时，以最终消息为准", () => {
    const groups = buildDiscussionGroups({
      messages: [userMessage(), botMessage(2, "b1", "已完成回复"), botMessage(3, "b2", "另一条")],
      streams: [stream("s1", "b1", "旧流")],
      bots,
      memberIds: ["b1", "b2"]
    });
    const thread = groups.threads.get(1);
    const first = thread?.participants.find((p) => p.botId === "b1");
    expect(first?.content).toBe("已完成回复");
    expect(first?.status).toBe("completed");
    expect([...groups.hiddenStreamIds]).toEqual(["s1"]);
  });

  it("daemon 落库的失败消息按 replyToId 进入同一轮的失败格子", () => {
    const errorMsg: GroupMessageView = {
      id: 7,
      groupId: "g1",
      sender: "system",
      botId: "b2",
      kind: "text",
      content: "后端运维 回复失败：模型通道临时不可用",
      taskId: null,
      meta: { mode: "chat", replyToId: 1, error: "模型通道临时不可用" },
      createdAt: 1007
    };
    const groups = buildDiscussionGroups({
      messages: [userMessage(), botMessage(2, "b1", "前端意见"), errorMsg],
      streams: [],
      bots,
      memberIds: ["b1", "b2"]
    });
    const thread = groups.threads.get(1);
    expect(thread?.participants.map((p) => p.status)).toEqual(["completed", "failed"]);
    expect(thread?.participants[1].error).toContain("模型通道");
    expect(groups.hiddenMessageIds.has(7)).toBe(true);
    expect(discussionPreview(thread!.participants[1])).toContain("回复失败");
    expect(thread?.live).toBe(false);
  });

  it("旧版没有 replyToId 的错误消息不强行归组", () => {
    const legacyError: GroupMessageView = {
      id: 8,
      groupId: "g1",
      sender: "system",
      botId: "b2",
      kind: "text",
      content: "后端运维 回复失败：旧版错误",
      taskId: null,
      meta: { error: "旧版错误" },
      createdAt: 1008
    };
    const groups = buildDiscussionGroups({
      messages: [userMessage(), botMessage(2, "b1", "前端意见"), legacyError],
      streams: [],
      bots,
      memberIds: ["b1", "b2"]
    });
    expect(groups.threads.get(1)).toBeUndefined();
    expect(groups.threads.size).toBe(0);
    expect(groups.hiddenMessageIds.has(8)).toBe(false);
  });

  it("不同用户消息的回复不会串轮；任务结果不参与讨论归组", () => {
    const taskResult: GroupMessageView = {
      ...botMessage(9, "b1", "任务完成"),
      kind: "result",
      meta: { status: "completed", result: "任务完成", replyToId: 1 }
    };
    const groups = buildDiscussionGroups({
      messages: [userMessage(1), userMessage(4, "第二轮"), botMessage(5, "b1", "第一轮 A", 1), botMessage(6, "b2", "第一轮 B", 1), taskResult],
      streams: [],
      bots,
      memberIds: ["b1", "b2"]
    });
    expect([...groups.threads.keys()]).toEqual([1]);
    expect(groups.threads.get(1)?.participants).toHaveLength(2);
    expect(groups.hiddenMessageIds.has(9)).toBe(false);
  });
});

describe("discussionTimeline", () => {
  const timeline = (messages: GroupMessageView[], streams: GroupChatStreamItem[]) =>
    discussionTimeline(messages, streams, buildDiscussionGroups({ messages, streams, bots, memberIds: [...bots.keys()] }));

  it("keeps overlapping turns in question order through a late partial answer and error", () => {
    const first = userMessage();
    const second = userMessage(2, "新问题");
    const slow = stream("one", "b1", "长文".repeat(1000));
    const live = stream("two", "b1", "第二轮", 2);
    expect(timeline([first, second], [slow, live])).toEqual([first, slow, second, live]);
    const done = botMessage(3, "b1", "第二轮", 2);
    expect(timeline([first, second, done], [slow])).toEqual([first, slow, second, done]);
    const partial = botMessage(4, "b1", "中断前");
    partial.meta!.incomplete = true;
    const error = { ...botMessage(5, "b1", "失败"), sender: "system" as const, meta: { ...partial.meta, error: "失败" } };
    expect(timeline([first, second, done, partial, error], [])).toEqual([first, partial, error, second, done]);
  });

  it("keeps unpaired rows and task batches, rendering split replies only inside the question", () => {
    const old = botMessage(2, "b1", "历史");
    const question = userMessage(3);
    const batch = { ...botMessage(4, "b1", "派活", 3), sender: "system" as const, meta: { taskSessionBatch: true, replyToId: 3 } };
    const orphan = stream("old", "b2", "旧消息");
    expect(timeline([old, question, batch, botMessage(5, "b1", "回复", 3)], [stream("s", "b2", "", 3), orphan]))
      .toEqual([old, question, batch, orphan]);
  });
});

describe("discussionPreview", () => {
  it("优先展示正文；旧引擎只展示阶段，不回显原始推理", () => {
    expect(discussionPreview({ botId: "b1", botName: "A", status: "completed", content: "正文", thinking: "" })).toBe("正文");
    expect(discussionPreview({ botId: "b1", botName: "A", status: "streaming", content: "", thinking: "正在读代码" })).toBe("正在推理…");
    expect(discussionPreview({ botId: "b1", botName: "A", status: "streaming", content: "", thinking: "" })).toContain("等待模型回复");
  });

  it("预览会去掉 Markdown 标记并把换行压成一行", () => {
    const text = stripMarkdownForPreview("## 标题\n\n- **要点**：`pnpm test`\n- 第二点");
    expect(text).toBe("标题 · 要点：pnpm test · 第二点");
  });
});

it("keeps the selected question when the same Bot streams twice alongside an old failed task", () => {
  const old: GroupMessageView = { ...botMessage(3, "b1", "旧失败"), kind: "result", taskId: "old", meta: { status: "failed" } };
  const messages = [userMessage(), old, userMessage(4, "第二个问题")];
  const streams = [stream("one", "b1", "一"), stream("two", "b1", "二", 4)];
  const focus = { replyToId: 1, streamId: "one" };
  expect(findDiscussionTurn("b1", messages, streams, focus)?.stream?.content).toBe("一");
  messages.push(botMessage(5, "b1", "第一条完成"), botMessage(6, "b1", "第二条完成", 4));
  const turn = findDiscussionTurn("b1", messages, [], focus);
  expect(turn?.question?.id).toBe(1);
  expect(turn?.answer?.id).toBe(5);
  expect(turn?.error).toBeUndefined();
  expect(findDiscussionTurn("b1", [old], [])).toBeUndefined();
});

it("locates the original dispatch by task ID even when parallel discussions use the same text", () => {
  const source = userMessage(7);
  const receipt: GroupMessageView = { ...userMessage(9), sender: "system", meta: {
    taskSessionBatch: true, replyToId: 7,
    dispatches: [{ botId: "b1", taskId: "task-1", botName: "Frontend", workerId: "w1", status: "running" }]
  } };
  expect(groupTaskOrigin([source, userMessage(8), receipt], "task-1")).toBe(7);
  expect(groupTaskOrigin([userMessage(8), receipt], "task-1")).toBe(9);
  expect(groupTaskOrigin([source, receipt], "missing")).toBeUndefined();
});
