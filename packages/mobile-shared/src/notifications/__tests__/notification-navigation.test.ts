import assert from "node:assert/strict";
import test from "node:test";
import { routeNotificationData } from "../notification-navigation";

// Keep the platform notification bridge out of these tests. Cold-start delivery
// and permissions still need an installed build on each supported platform.
function destinations(payload: unknown): unknown[] {
  const calls: unknown[] = [];
  routeNotificationData({ push: (target) => { calls.push(target); } }, payload);
  return calls;
}

test("通知优先定位任务，保留审批 ID，且一次只跳转一次", () => {
  assert.deepEqual(destinations({ taskId: "t1", approvalId: "a1", terminalId: "shell" }), [
    { pathname: "/task/[id]", params: { id: "t1", approvalId: "a1" } }
  ]);
  assert.deepEqual(destinations({ taskId: "t1", approvalId: 42 }), [
    { pathname: "/task/[id]", params: { id: "t1" } }
  ]);
});

test("远控审批没有普通任务详情，进入任务列表并定位审批", () => {
  for (const taskId of ["remote_control", undefined]) {
    assert.deepEqual(destinations({ taskId, approvalId: "a1", terminalId: "shell" }), [
      { pathname: "/(tabs)/tasks", params: { approvalId: "a1" } }
    ]);
  }
});

test("终端通知单独打开终端镜像，而不是跳到隐藏标签", () => {
  assert.deepEqual(destinations({ terminalId: "shell" }), [
    { pathname: "/terminal/[id]", params: { id: "shell" } }
  ]);
});

test("缺失或类型错误的通知数据只回到任务列表，不执行外部路径", () => {
  for (const payload of [null, undefined, "ocira://computer", { path: "/computer" }, { taskId: "remote_x" },
    { taskId: [], approvalId: {}, terminalId: 7 }, { taskId: "", approvalId: "", terminalId: "" }]) {
    assert.deepEqual(destinations(payload), ["/(tabs)/tasks"]);
  }
});

test("群通知携带来源电脑，缺少配对信息时不进入另一个设备的群聊", () => {
  assert.deepEqual(destinations({ type: "group.message", groupId: "group", pairingId: "pc" }), [
    { pathname: "/group/[id]", params: { id: "group", pairing: "pc" } }
  ]);
  assert.deepEqual(destinations({ type: "group.message", groupId: "group" }), ["/(tabs)/tasks"]);
});
