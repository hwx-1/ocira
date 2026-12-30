import { afterAll, expect, it } from "vitest";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import { daemonDb as db } from "../sqlite.js";
import { editGroupHandoff, groupHandoffSnapshot, recentGroupDialogue } from "../../system/group-handoff.js";

afterAll(() => db.close());

it("creates default thread on group creation and supports creating, auto-titling, renaming and deleting threads", () => {
  const groupId = "grp_threads_crud";
  db.createGroup({ id: groupId, name: "研发群", projectPath: "/project", isolation: "worktree" });

  const initial = db.listGroupThreads(groupId);
  expect(initial).toHaveLength(1);
  expect(initial[0]).toMatchObject({
    id: defaultGroupThreadId(groupId),
    groupId,
    title: "主对话",
    isDefault: true,
    messageCount: 0
  });

  const created = db.createGroupThread({ id: "gth_topic_1", groupId });
  expect(created).toMatchObject({ id: "gth_topic_1", groupId, title: "新对话", isDefault: false, messageCount: 0 });

  expect(db.maybeAutoTitleGroupThread(groupId, created.id, "排查支付回调超时问题")).toBe(true);
  expect(db.getGroupThread(groupId, created.id)?.title).toBe("排查支付回调超时问题");
  // 第二条消息不会覆盖已经生成的标题
  expect(db.maybeAutoTitleGroupThread(groupId, created.id, "另一条消息")).toBe(false);

  const renamed = db.renameGroupThread(groupId, created.id, "支付回调专项");
  expect(renamed?.title).toBe("支付回调专项");

  // 默认主对话不能删除
  expect(() => db.deleteGroupThread(groupId, defaultGroupThreadId(groupId))).toThrow("默认主对话不能删除");

  // 删除非默认对话清理其消息与计划，保留默认对话
  db.appendGroupMessage({ groupId, threadId: created.id, sender: "user", botId: null, kind: "text", content: "临时讨论", taskId: null });
  expect(db.deleteGroupThread(groupId, created.id)).toBe(true);
  expect(db.listGroupThreads(groupId).map((t) => t.id)).toEqual([defaultGroupThreadId(groupId)]);
});

it("isolates messages, dialogue context and coordinator plans per thread while sharing group handoffs", () => {
  const groupId = "grp_threads_isolation";
  db.createGroup({ id: groupId, name: "产品群", projectPath: "/project", isolation: "worktree" });
  const mainThread = defaultGroupThreadId(groupId);
  const topicThread = db.createGroupThread({ id: "gth_topic_iso", groupId, title: "新功能讨论" }).id;

  const mainMsg = db.appendGroupMessage({
    groupId, threadId: mainThread, sender: "user", botId: null, kind: "text",
    content: "主对话需求：重构登录页", taskId: null, meta: { mode: "chat", intent: "discussion" }
  });
  db.appendGroupMessage({
    groupId, threadId: mainThread, sender: "bot", botId: "bot_a", kind: "text",
    content: "主对话结论：采用双因素认证", taskId: null, meta: { mode: "chat", replyToId: mainMsg.id }
  });

  const topicMsg = db.appendGroupMessage({
    groupId, threadId: topicThread, sender: "user", botId: null, kind: "text",
    content: "新对话需求：导出报表 CSV", taskId: null, meta: { mode: "chat", intent: "discussion" }
  });

  // 消息流完全按对话隔离
  expect(db.getGroupMessages(groupId, 50, undefined, mainThread).map((m) => m.content)).toEqual([
    "主对话需求：重构登录页",
    "主对话结论：采用双因素认证"
  ]);
  expect(db.getGroupMessages(groupId, 50, undefined, topicThread).map((m) => m.content)).toEqual([
    "新对话需求：导出报表 CSV"
  ]);

  // 上下文对话窗口按对话隔离
  expect(recentGroupDialogue(groupId, undefined, 50, mainThread).messages.map((m) => m.content)).toEqual([
    "主对话需求：重构登录页",
    "主对话结论：采用双因素认证"
  ]);
  expect(recentGroupDialogue(groupId, undefined, 50, topicThread).messages.map((m) => m.content)).toEqual([
    "新对话需求：导出报表 CSV"
  ]);

  // 新对话的新消息不会把主对话的指令标记为 superseded
  expect(db.hasNewerGroupInstruction(groupId, mainMsg.id, mainThread)).toBe(false);

  // 群交接在全群共享
  editGroupHandoff({
    groupId,
    revision: 0,
    confirmed: true,
    action: "save",
    entry: { kind: "decision", text: "统一使用 UTC 时间戳", sourceMessageId: mainMsg.id }
  });
  const snap = groupHandoffSnapshot(groupId);
  expect(snap.core).toContain("统一使用 UTC 时间戳");

  // 总控计划按对话独立，主对话计划进行中不阻塞新对话发布新计划
  db.publishGroupPlan(groupId, mainMsg.id, "bot_lead", [
    { key: "s1", botId: "bot_a", title: "登录重构", instruction: "修改登录组件", dependencies: [] }
  ], mainThread);
  db.publishGroupPlan(groupId, topicMsg.id, "bot_lead", [
    { key: "s2", botId: "bot_b", title: "CSV 导出", instruction: "实现导出接口", dependencies: [] }
  ], topicThread);

  expect(db.currentGroupPlan(groupId, mainThread)?.sourceId).toBe(mainMsg.id);
  expect(db.currentGroupPlan(groupId, topicThread)?.sourceId).toBe(topicMsg.id);
  expect(db.listActiveGroupPlans(groupId)).toHaveLength(2);

  const main = db.currentGroupPlan(groupId, mainThread)!;
  const review = db.appendGroupMessage({
    groupId, threadId: mainThread, sender: "system", botId: null, kind: "text", content: "正在验收", taskId: null,
    meta: { sourceMessageId: main.sourceId, planState: "reviewing" }
  });
  db.appendGroupMessage({
    groupId, threadId: topicThread, sender: "bot", botId: "bot_lead", kind: "text", content: "需修复导出\nREVIEW: BLOCKED",
    taskId: null, meta: { replyToId: review.id }
  });
  db.appendGroupMessage({
    groupId, threadId: mainThread, sender: "system", botId: null, kind: "text", content: "暂停", taskId: null,
    meta: { sourceMessageId: main.sourceId, planState: "paused" }
  });
  const start = db.appendGroupMessage({
    groupId, threadId: mainThread, sender: "user", botId: null, kind: "text", content: "开始", taskId: null
  });
  expect(db.currentGroupPlan(groupId, mainThread)).toMatchObject({ state: "executing", version: 1 });
  expect(db.currentGroupPlan(groupId, mainThread)?.lastReview).toBeUndefined();
  expect(db.subsequentGroupRequests(main, start.id)).toEqual([]);

  // 删除子对话时一并清理该对话下的计划任务板条目，不留 planThreadId=null 的孤儿条目污染其他对话
  expect(db.listGroupBoardTasks(groupId)).toHaveLength(2);
  expect(db.deleteGroupThread(groupId, topicThread)).toBe(true);
  expect(db.listGroupBoardTasks(groupId)).toMatchObject([{ title: "登录重构", planThreadId: mainThread }]);
});
