import assert from "node:assert/strict";
import test from "node:test";
import { createSseParser, parseChatStreamPayload } from "../sse";

test("parseChatStreamPayload extracts reasoning_content, reasoning, thinking, and reasoning_details", () => {
  assert.deepEqual(
    parseChatStreamPayload({ choices: [{ delta: { reasoning_content: "先想一下" } }] }),
    { reasoning: "先想一下", content: "" }
  );
  assert.deepEqual(
    parseChatStreamPayload({ choices: [{ delta: { reasoning: "step 1", content: "答案" } }] }),
    { reasoning: "step 1", content: "答案" }
  );
  assert.deepEqual(
    parseChatStreamPayload({ choices: [{ delta: { thinking: "思考片段" } }] }),
    { reasoning: "思考片段", content: "" }
  );
  assert.deepEqual(
    parseChatStreamPayload({
      choices: [{ delta: { reasoning_details: [{ text: "第一段" }, { summary: "第二段" }] } }]
    }),
    { reasoning: "第一段第二段", content: "" }
  );
});

test("parseChatStreamPayload supports non-streaming message fallback", () => {
  assert.deepEqual(
    parseChatStreamPayload({
      choices: [{ message: { reasoning_content: "推理", content: "正式回复" } }]
    }),
    { reasoning: "推理", content: "正式回复" }
  );
});

test("parseChatStreamPayload extracts structured, string, and responses-style errors", () => {
  assert.deepEqual(
    parseChatStreamPayload({ error: { code: -32603, message: "上游通道额度不足" } }),
    { reasoning: "", content: "", error: { code: -32603, message: "上游通道额度不足" } }
  );
  assert.deepEqual(
    parseChatStreamPayload({ error: "rate limit exceeded" }),
    { reasoning: "", content: "", error: { code: -32603, message: "rate limit exceeded" } }
  );
  assert.deepEqual(
    parseChatStreamPayload({ type: "error", message: "推理超时" }),
    { reasoning: "", content: "", error: { code: -32603, message: "推理超时" } }
  );
});

test("createSseParser handles split chunks and ignores [DONE]", () => {
  const payloads: string[] = [];
  const parser = createSseParser((p) => payloads.push(p));
  parser.feed('data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: {"choi');
  parser.feed('ces":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n');
  parser.flush();
  assert.deepEqual(payloads, [
    '{"choices":[{"delta":{"content":"你"}}]}',
    '{"choices":[{"delta":{"content":"好"}}]}'
  ]);
});

test("stream stops after a split DONE and drops trailing data", () => {
  const payloads: string[] = [];
  const parser = createSseParser((p) => payloads.push(p));
  parser.feed("data: first\r\n\r\ndata: [DO");
  assert.equal(parser.done, false);
  parser.feed("NE]\r\ndata: ignored\r\n");
  assert.equal(parser.done, true);
  parser.feed("data: also ignored\n");
  parser.flush();
  assert.deepEqual(payloads, ["first"]);
});
