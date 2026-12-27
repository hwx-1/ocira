import assert from "node:assert/strict";
import test from "node:test";
import {
  canFlushChatQueue,
  createQueuedChatSend,
  enqueueChatSend,
  queuedChatSendLabel,
  removeChatSend,
  takeNextChatSend,
  type QueuedChatSend
} from "../chat-queue";
import type { PickedImage } from "../../media/attachments";
import type { PickedFile } from "../../media/voice";

function image(localId: string): PickedImage {
  return {
    localId,
    uri: `file://${localId}.jpg`,
    name: `${localId}.jpg`,
    mimeType: "image/jpeg",
    base64: "AAAA",
    size: 3,
    uploadState: "pending"
  };
}

function file(localId: string): PickedFile {
  return {
    localId,
    uri: `file://${localId}.txt`,
    name: `${localId}.txt`,
    mimeType: "text/plain",
    size: 5,
    textContent: "hello"
  };
}

test("createQueuedChatSend trims text and keeps attachments", () => {
  const created = createQueuedChatSend({ text: "  继续写测试  ", images: [image("i1")] });
  assert.ok(created);
  assert.equal(created?.text, "继续写测试");
  assert.equal(created?.images.length, 1);
  assert.equal(created?.files.length, 0);
  assert.match(created?.id ?? "", /^queued-/);
});

test("createQueuedChatSend returns null for empty draft", () => {
  assert.equal(createQueuedChatSend({ text: "   " }), null);
  assert.equal(createQueuedChatSend({ text: "", images: [], files: [] }), null);
});

test("createQueuedChatSend accepts attachment-only messages", () => {
  const created = createQueuedChatSend({ text: "", files: [file("f1")] });
  assert.ok(created);
  assert.equal(created?.text, "");
  assert.equal(created?.files.length, 1);
});

test("enqueueChatSend appends FIFO and takeNextChatSend pops the head", () => {
  const first = createQueuedChatSend({ text: "第一条" })!;
  const second = createQueuedChatSend({ text: "第二条" })!;
  const queue = enqueueChatSend(enqueueChatSend([], first), second);
  assert.deepEqual(queue.map((item) => item.text), ["第一条", "第二条"]);

  const step1 = takeNextChatSend(queue);
  assert.equal(step1.next?.text, "第一条");
  assert.deepEqual(step1.rest.map((item) => item.text), ["第二条"]);

  const step2 = takeNextChatSend(step1.rest);
  assert.equal(step2.next?.text, "第二条");

  const empty = takeNextChatSend(step2.rest);
  assert.equal(empty.next, null);
  assert.deepEqual(empty.rest, []);
});

test("removeChatSend drops only the requested entry", () => {
  const first = createQueuedChatSend({ text: "第一条" })!;
  const second = createQueuedChatSend({ text: "第二条" })!;
  const queue: QueuedChatSend[] = [first, second];
  const rest = removeChatSend(queue, first.id);
  assert.deepEqual(rest.map((item) => item.text), ["第二条"]);
  assert.equal(queue.length, 2);
});

test("canFlushChatQueue flushes right after the turn settles (stop included)", () => {
  // 本轮刚结束（含用户点停止）：立刻放行排队消息，不做额外等待
  assert.equal(canFlushChatQueue({ streaming: false, loadingHistory: false, ready: true }), true);
  // 仍在生成中 / 正在拉历史 / 通道未就绪（无模型或桌面端离线）：先不动队列
  assert.equal(canFlushChatQueue({ streaming: true, loadingHistory: false, ready: true }), false);
  assert.equal(canFlushChatQueue({ streaming: false, loadingHistory: true, ready: true }), false);
  assert.equal(canFlushChatQueue({ streaming: false, loadingHistory: false, ready: false }), false);
});

test("queuedChatSendLabel falls back to attachment description", () => {
  const withText = createQueuedChatSend({ text: "继续", images: [image("i1"), image("i2")] })!;
  assert.equal(queuedChatSendLabel(withText), "继续 · 2 个附件");

  const imageOnly = createQueuedChatSend({ text: "", images: [image("i1")] })!;
  assert.equal(queuedChatSendLabel(imageOnly), "图片");

  const fileOnly = createQueuedChatSend({ text: "", files: [file("f1")] })!;
  assert.equal(queuedChatSendLabel(fileOnly), "f1.txt");
});

test("queued items retain their original delivery destination", () => {
  const queued = createQueuedChatSend({ text: "发给原配对桌面", destination: "desktop:original:chat" });
  assert.equal(queued?.destination, "desktop:original:chat");
});
