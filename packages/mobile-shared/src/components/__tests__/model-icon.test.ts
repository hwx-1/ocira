import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveMobileModelIconKey } from "../model-icon-family";

test("resolves official model families across cloud and local models", () => {
  assert.equal(resolveMobileModelIconKey({ id: "gpt-6.2-sol" }), "openai");
  assert.equal(resolveMobileModelIconKey({ id: "claude-sonnet-5-5" }), "claude");
  assert.equal(resolveMobileModelIconKey({ id: "gemini-4-argon" }), "gemini");
  assert.equal(resolveMobileModelIconKey({ id: "deepseek-v4.1-flash" }), "deepseek");
  assert.equal(resolveMobileModelIconKey({ id: "glm-5.3" }), "glm");
  assert.equal(resolveMobileModelIconKey({ id: "kimi-k3.1-pro" }), "kimi");
  assert.equal(resolveMobileModelIconKey({ id: "qwen3.7-max" }), "qwen");
  assert.equal(resolveMobileModelIconKey({ id: "doubao-1.5-pro" }), "doubao");
  assert.equal(resolveMobileModelIconKey({ id: "grok-3-mini" }), "grok");
  assert.equal(resolveMobileModelIconKey({ id: "mistral-large" }), "mistral");
  assert.equal(resolveMobileModelIconKey({ id: "MiniMax-M1" }), "minimax");
  assert.equal(resolveMobileModelIconKey({ id: "meta-llama/llama-3.3-70b" }), "meta");
  assert.equal(resolveMobileModelIconKey({ id: "local-antigravity-pro" }), "antigravity");
  assert.equal(resolveMobileModelIconKey({ id: "ep-1", actualModelName: "claude-haiku", displayName: "我的助手" }), "claude");
  assert.equal(resolveMobileModelIconKey({ id: "custom-internal-alias", displayName: "内部模型" }), null);
});
