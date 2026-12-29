import assert from "node:assert/strict";
import test from "node:test";
import { groupAccess, groupCommand, groupNotice, inGroupThread, filterGroups, insertGroupMention, mergeGroupHistory } from "../group-chat";
import type { MobileGroupInfo } from "../../lib/types";

const alpha: MobileGroupInfo = {
  id: "a", name: "前端协作", memberIds: ["a", "removed"], projectPath: "/projects/client",
  isolation: "worktree", createdAt: 1, updatedAt: 1
};
const beta = { ...alpha, id: "b", memberIds: [], name: "接口联调", projectPath: "/projects/API", updatedAt: 2 };
const bots = { a: { id: "a", name: "小青", enabled: true, avatar: "cat" } };

test("按群名、成员和项目检索，兼容已移除成员", () => {
  const groups = [alpha, beta];
  assert.deepEqual(filterGroups(groups, bots, " 前端 "), [alpha]);
  assert.deepEqual(filterGroups(groups, bots, "小青"), [alpha]);
  assert.deepEqual(filterGroups(groups, bots, "api"), [beta]);
  assert.deepEqual(filterGroups(groups, bots, ""), [beta, alpha]);
  assert.deepEqual(groups, [alpha, beta]);
});

test("选择成员时只替换光标处的 @ 或选区，保留后面的草稿", () => {
  assert.deepEqual(insertGroupMention("请 @确认", "小青", 3, 3), {text: "请 @小青 确认", caret: 6});
  assert.deepEqual(insertGroupMention("请检查", "all", 0, 1), {text: "@all 检查", caret: 5});
  assert.deepEqual(insertGroupMention("你好", "小青", 2, 2), {text: "你好 @小青 ", caret: 7});
});

test("群聊撤回不会被延迟的历史快照复活，也不会串到其他群", () => {
  const user = { id: 1, groupId: "a", sender: "user", botId: null, kind: "text", taskId: null,
    content: "before", createdAt: 1, meta: { revision: 1 } } as const;
  const removed = { ...user, content: "", meta: { revision: 2, editState: "recalled" } };
  const changes = mergeGroupHistory("a", [user], [removed, { ...user, groupId: "b", id: 2 }]);
  assert.deepEqual(mergeGroupHistory("a", changes, [user]), [removed]);
});

test("旧宿主、只读和无决策权时按握手能力逐层收敛", () => {
  const read = "remote.groups.read.v1", send = "remote.groups.send.v1", decide = "remote.groups.decide.v1";
  assert.deepEqual(groupAccess([]), { read: false, send: false, decide: false });
  assert.deepEqual(groupAccess([send, decide]), groupAccess([]));
  assert.deepEqual(groupAccess([read, decide]), { read: true, send: false, decide: false });
  assert.deepEqual(groupAccess([read, send]), { read: true, send: true, decide: false });
  assert.deepEqual(groupAccess([read, send, decide]), { read: true, send: true, decide: true });
});

test("丢失回执重试沿用同一编号，换群、换模式、编辑或已确认后重新分配", () => {
  let id = 0;
  const next = () => String(++id);
  const intent = { groupId: "a", content: "hello", mode: "chat" as const };
  const first = groupCommand(intent, undefined, next);
  assert.equal(groupCommand(intent, first, next), first);
  for (const change of [{ groupId: "b" }, { mode: "task" as const }, { content: "changed" }]) {
    assert.notEqual(groupCommand({ ...intent, ...change }, first, next).requestId, first.requestId);
  }
  assert.notEqual(groupCommand(intent, undefined, next).requestId, first.requestId);
});

test("群内两条对话独立保存幂等编号和执行状态，默认记录只进主对话", () => {
  const main = { id: "main", isDefault: true }, other = { id: "mobile", isDefault: false };
  const send = { groupId: "g", content: "请继续", mode: "chat" as const };
  const first = groupCommand(send, undefined, () => "main-id");
  const intent = { ...send, threadId: other.id };
  const second = groupCommand(intent, first, () => "thread-id");
  assert.equal(second.requestId, "thread-id");
  assert.equal(groupCommand(intent, second, () => "unused"), second);
  assert.equal(inGroupThread({}, main), true);
  assert.equal(inGroupThread({}, other), false);
 assert.equal(inGroupThread({ threadId: main.id }, other), false);
  assert.equal(inGroupThread({ threadId: other.id }, other), true);
});

test("只读消息也能提醒，已撤回的消息和用户自己的消息不提醒", () => {
  const message = { sender: "bot", content: "@所有人 请确认", meta: { editState: "readonly" } };
  assert.equal(groupNotice(message)?.mention, true);
  assert.equal(groupNotice({ ...message, content: "需要你检查一下" })?.mention, false);
  assert.equal(groupNotice({ ...message, sender: "user" }), undefined);
  assert.equal(groupNotice({ ...message, meta: { editState: "recalled" } }), undefined);
  assert.equal(groupNotice({ ...message, content: "邮箱 foo@me.com" })?.mention, false);
});
