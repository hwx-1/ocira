import assert from "node:assert/strict";
import test from "node:test";
import { composeMessageWithFiles, formatFileSize, joinTranscript } from "../voice-text";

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

test("formatFileSize formats bytes, KB, and MB cleanly", () => {
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(2048), "2.0 KB");
  assert.equal(formatFileSize(2 * 1024 * 1024), "2.0 MB");
});

test("composeMessageWithFiles appends text file snippets and handles binary metadata", () => {
  const out = composeMessageWithFiles("帮我分析", [
    { name: "notes.md", size: 128, mimeType: "text/markdown", textContent: "# Hello" },
    { name: "report.pdf", size: 2048, mimeType: "application/pdf" }
  ]);
  assert.match(out, /^帮我分析\n\n\[附件文件: notes\.md \(128 B\)\]/);
  assert.match(out, /# Hello/);
  assert.match(out, /\[附件文件: report\.pdf \(2\.0 KB\)\]（非纯文本文件，类型: application\/pdf）/);
});
