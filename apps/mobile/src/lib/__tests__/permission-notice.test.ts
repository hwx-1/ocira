import assert from "node:assert/strict";
import test from "node:test";
import { showPermissionNotice, subscribePermissionNotice, type PermissionNotice } from "../permission-notice";

test("权限说明送到当前 App 弹窗，退出会话后不残留监听器", () => {
  const received: PermissionNotice[] = [];
  const unsubscribe = subscribePermissionNotice((permission) => received.push(permission));
  showPermissionNotice("photos");
  showPermissionNotice("voice");
  unsubscribe();
  showPermissionNotice("camera");
  assert.deepEqual(received, ["photos", "voice"]);
});
