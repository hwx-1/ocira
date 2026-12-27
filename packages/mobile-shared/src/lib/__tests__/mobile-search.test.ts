import test from "node:test";
import assert from "node:assert/strict";
import { groupParticipants, taskSearch } from "../mobile-search";
import type { MobileGroupInfo, MobileBotInfo } from "../types";

const task = { title: "检查登录", workspacePath: "/Projects/Client", prompt: "修正键盘", branchName: "fix/ios" };
test("任务搜索可以组合标题、指令、路径、显示名和分支", () => {
  assert.equal(taskSearch("  登录  IOS  client 键盘  ")(task), true);
  assert.equal(taskSearch("登录 客户端")(task, "客户端"), true);
  assert.equal(taskSearch("登录 服务端")(task, "客户端"), false);
});
test("只读历史可按设备搜索，旧记录没有可选字段也能匹配", () => {
  assert.equal(taskSearch("MAC 登录")({ ...task, deviceName: "MacBook" }), true);
  assert.equal(taskSearch("MAC")(task), false);
  assert.equal(taskSearch("  ")({ prompt: "", workspacePath: "" }), true);
});
test("按成员筛选时去重同一个 ID，保留同名成员并忽略缺失的成员", () => {
  const groups = [{ memberIds: ["b", "missing", "a"] }, { memberIds: ["a", "b"] }] as MobileGroupInfo[];
  const bots = { a: { id: "a", name: "开发" }, b: { id: "b", name: "开发" } } as Record<string, MobileBotInfo>;
  assert.deepEqual(groupParticipants(groups, bots).map(person => person.id), ["b", "a"]);
  assert.deepEqual(groupParticipants([], bots), []);
});
