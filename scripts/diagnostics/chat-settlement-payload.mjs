import assert from "node:assert/strict";

const messages = Array.from({ length: 200 }, (_, i) => ({
  id: i + 1, role: i % 2 === 0 ? "user" : "assistant", sessionId: "sample",
  content: "用于模拟同一对话的正文".repeat(100), createdAt: i
}));
const [user, assistant] = messages.slice(-2);
function bytes(value) { return Buffer.byteLength(JSON.stringify(value)); }
const common = { type: "chat.done", chatId: "chat-sample", messageId: assistant.id, sessionId: "sample" };
const old = bytes(common) + bytes({
  jsonrpc: "2.0", id: 1, result: { messages, sessionId: "sample" }
});
const candidate = bytes({ ...common, committedTurn: { user, assistant } });
assert.deepEqual([user, assistant], messages.slice(-2));
assert.ok(candidate < old / 50);
console.log(JSON.stringify({ historyRows: messages.length, oldBytes: old, candidateBytes: candidate,
  oldHistoryRpc: 1, candidateHistoryRpc: 0, reductionPercent: ((1 - candidate / old) * 100).toFixed(2) }));
