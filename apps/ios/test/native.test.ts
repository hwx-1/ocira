import assert from "node:assert/strict";
import test from "node:test";
import { loadPush } from "../../../packages/mobile-shared/test/native";

test("iOS: Android FCM configuration never opts into APNs or an Android channel", async () => {
  const push = loadPush("ios", { androidRemoteNotifications: true }, true);
  const result = await push.getPushState();
  assert.equal(result.remote, false);
  assert.match(result.remoteMessage!, /APNs/);
  await push.notifyLocal("完成", "任务");
  assert.deepEqual(push.calls, ["read"]);
  assert.deepEqual(push.content, [{ content: { title: "完成", body: "任务", data: {} }, trigger: null }]);
});

test("iOS: APNs is enabled independently of FCM", async () => {
  const push = loadPush("ios", { iosRemoteNotifications: true }, true);
  const result = await push.getPushState();
  assert.equal(result.token, "test-token");
  assert.deepEqual(push.calls, ["read", "token"]);
});

test("iOS: Bot cue rechecks permission without prompting or fetching tokens", async () => {
  const denied = loadPush("ios", {}, false);
  await denied.notifyLocal("Bot", "检查", {}, () => true);
  assert.deepEqual(denied.calls, ["read"]);
  assert.equal(denied.content.length, 0);
});
