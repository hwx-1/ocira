import assert from "node:assert/strict";
import { test } from "node:test";
import { refreshesSnapshots } from "../event-refresh";

test("项目增删事件触发项目列表刷新", () => {
  assert.equal(refreshesSnapshots("project.added"), true);
  assert.equal(refreshesSnapshots("project.removed"), true);
});

test("原有事件刷新语义保持不变", () => {
  assert.equal(refreshesSnapshots("task.finished"), true);
  assert.equal(refreshesSnapshots("approval.required"), true);
  assert.equal(refreshesSnapshots("remote.rows_changed"), true);
  assert.equal(refreshesSnapshots("dag.node_update"), false);
  assert.equal(refreshesSnapshots("pty.stdout"), false);
  assert.equal(refreshesSnapshots("chat.delta"), false);
});
