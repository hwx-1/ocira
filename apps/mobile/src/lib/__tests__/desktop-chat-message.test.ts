import assert from "node:assert/strict";
import test from "node:test";
import { buildDesktopChatParams } from "../desktop-chat-message";

const image = { name: "photo.jpg", mimeType: "image/jpeg", base64: "/9j/2Q==", uploadState: "pending", uri: "file:///photo.jpg" };

test("desktop text-only requests preserve the existing RPC shape", () => {
  assert.deepEqual(buildDesktopChatParams("你好", [], { sessionId: "s", projectPath: "/p" }), {
    messages: [{ role: "user", content: "你好" }], sessionId: "s", projectPath: "/p"
  });
});
test("desktop image-only requests send the bytes, not the mobile file URI", () => {
  assert.deepEqual(buildDesktopChatParams("", [image]).messages[0].content, [
    { type: "text", text: "请查看图片" },
    { type: "image", image: "data:image/jpeg;base64,/9j/2Q==" }
  ]);
});
test("desktop requests preserve image order and reject unreadable or oversized batches", () => {
  assert.deepEqual(buildDesktopChatParams("比较", [image, { ...image, base64: "AAAA" }]).messages[0].content, [
    { type: "text", text: "比较" },
    { type: "image", image: "data:image/jpeg;base64,/9j/2Q==" },
    { type: "image", image: "data:image/jpeg;base64,AAAA" }
  ]);
  assert.throws(() => buildDesktopChatParams("比较", [{ ...image, base64: "" }]), /无法发送/);
  const big = { ...image, base64: "A".repeat(6 * 1024 * 1024) };
  assert.doesNotThrow(() => buildDesktopChatParams("", [big]));
  assert.throws(() => buildDesktopChatParams("", [big, big]), /总量过大/);
});
