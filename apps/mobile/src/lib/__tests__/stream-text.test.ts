import assert from "node:assert/strict";
import test from "node:test";
import { splitThinkContent, takeTypewriterStep } from "../stream-text";

test("splitThinkContent handles plain text without think tags", () => {
  assert.deepEqual(splitThinkContent("你好，世界"), {
    thinking: "",
    content: "你好，世界",
    inThinkTag: false
  });
});

test("splitThinkContent splits streaming open think tag and hides partial close tag", () => {
  assert.deepEqual(splitThinkContent("<think>先分析一下问题</thi"), {
    thinking: "先分析一下问题",
    content: "",
    inThinkTag: true
  });
});

test("splitThinkContent splits completed think block and final answer", () => {
  assert.deepEqual(splitThinkContent("<think>步骤一\n步骤二</think>\n\n最终结论在这里"), {
    thinking: "步骤一\n步骤二",
    content: "最终结论在这里",
    inThinkTag: false
  });
});

test("takeTypewriterStep adapts step size and preserves emoji surrogate pairs", () => {
  const small = takeTypewriterStep("你好");
  assert.equal(small.chunk, "你");
  assert.equal(small.rest, "好");

  const emoji = takeTypewriterStep("🚀起飞");
  assert.equal(emoji.chunk, "🚀");
  assert.equal(emoji.rest, "起飞");

  const large = takeTypewriterStep("a".repeat(280));
  assert.equal(large.chunk.length, 20);
  assert.equal(large.rest.length, 260);
});
