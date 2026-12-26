import { describe, expect, it } from "vitest";
import type { GroupChatStreamItem } from "../hooks/useCollab";
import type { GroupMessageView } from "./workspace-types";
import {
  groupTaskOutcome, isUnconfirmedGroupSendError, mergeGroupMessages, reconcileGroupMembers, settleGroupTaskStream, updateGroupMember, withoutSettledDiscussion
} from "./group-recovery";

const msg = (id: number, patch: Partial<GroupMessageView> = {}): GroupMessageView => ({
  id, groupId: "g", sender: "bot", botId: "b1", kind: "text", content: "回复",
  createdAt: id, taskId: null, meta: { mode: "chat", replyToId: 1 }, ...patch
});
const stream = (botId: string, replyToId?: number): GroupChatStreamItem => ({
  streamId: `${botId}:${replyToId}`, botId, replyToId, startedAt: 0,
  content: "生成中", thinking: "", thinkingStartedAt: null
});

describe("群聊重连与错误恢复", () => {
  it("较晚回来的历史不会覆盖已收到的实时回复，重复事件不会创建两条气泡", () => {
    const live = mergeGroupMessages(undefined, [msg(5)]);
    const blended = mergeGroupMessages(live, [msg(1), msg(3)]);
    expect(blended.map(({ id }) => id)).toEqual([1, 3, 5]);
    expect(mergeGroupMessages(blended, [msg(5)])).toBe(blended);
    expect(mergeGroupMessages(blended, [msg(4)], 3).map(({ id }) => id)).toEqual([3, 4, 5]);
  });
  it("持久化的部分回复或错误可结束同一轮的流，不结束其他 Bot 或另一轮", () => {
    const streams = [stream("b1", 1), stream("b2", 1), stream("b3", 1), stream("b1", 2), stream("b1")];
    const receipts = [
      msg(3, { meta: { mode: "chat", replyToId: 1, incomplete: true } }),
      msg(4, { sender: "system", botId: "b2", meta: { mode: "chat", replyToId: 1, error: "无可用模型" } }),
      msg(7, { sender: "user", botId: "b3" })
    ];
    expect(withoutSettledDiscussion(streams, receipts)).toEqual(streams.slice(2));
  });
  it("只用更新的成员事件保护快照，不把已离群的成员恢复回来", () => {
    const failed = { botId: "b1", taskId: "t1", status: "failed" as const, updatedAt: 12 };
    const stale = { ...failed, status: "running" as const, updatedAt: 8 };
    const removed = { ...failed, botId: "removed" };
    expect(reconcileGroupMembers([failed, removed], [stale], 10)).toEqual([failed]);
    expect(reconcileGroupMembers([failed], [stale], 14)).toEqual([stale]);
  });
  it("讨论开始和结束都不能覆盖独立任务，讨论终态也不能继承旧任务 ID", () => {
    const chat = { botId: "b1", taskId: null, status: "failed" as const, updatedAt: 10 };
    for (const status of ["running", "queued", "waiting_input", "awaiting_approval"] as const) {
      const task = { botId: "b1", taskId: "t1", status, updatedAt: 8 };
      for (const phase of ["running", "failed", "completed"] as const) {
        expect(updateGroupMember([task], { ...chat, status: phase })).toEqual([task]);
      }
      const done = { ...chat, taskId: "t1" };
      expect(updateGroupMember([task], done)).toEqual([done]);
      expect(updateGroupMember([done], chat)).toEqual([chat]);
    }
  });
  it("开工前失败也有终态；无效状态不能被当成成功", () => {
    const failed = settleGroupTaskStream(undefined, "t1", "failed", 100, "工作区准备失败");
    expect(failed).toMatchObject({ status: "failed", error: "工作区准备失败", output: "" });
    expect(settleGroupTaskStream(failed, "t1", "waiting_input", 101).error).toBeUndefined();
    expect(groupTaskOutcome("unexpected")).toBeUndefined();
  });
  it("超时或断线属于等待确认，不把可修正的输入错误标为未知", () => {
    expect(isUnconfirmedGroupSendError("请求 group.send 超时")).toBe(true);
    expect(isUnconfirmedGroupSendError("本机引擎连接已断开")).toBe(true);
    expect(isUnconfirmedGroupSendError("没有待认领任务")).toBe(false);
  });
});
