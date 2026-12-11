import assert from "node:assert/strict";
import test from "node:test";
import { joinTranscript } from "../voice-text";

test("joinTranscript returns trimmed text when one side is empty", () => {
  assert.equal(joinTranscript("", "你好世界"), "你好世界");
  assert.equal(joinTranscript("   ", "hello"), "hello");
  assert.equal(joinTranscript("已有草稿", ""), "已有草稿");
});

test("joinTranscript concatenates CJK without extra spaces", () => {
  assert.equal(joinTranscript("帮我看一下", "这个报错"), "帮我看一下这个报错");
  assert.equal(joinTranscript("修复 iOS", "语音转文字"), "修复 iOS语音转文字");
});

test("joinTranscript inserts a space between ASCII words", () => {
  assert.equal(joinTranscript("fix", "voice input"), "fix voice input");
  assert.equal(joinTranscript("v2", "release"), "v2 release");
});
