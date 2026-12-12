import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { prepareTaskExecution } from "./execution-preparation.js";

function hooks(defer: boolean) {
  const order: string[] = [];
  return {
    order,
    prepareEnvironment: vi.fn(() => order.push("env")),
    analyzeImages: vi.fn(async () => { order.push("vision"); return "图片说明"; }),
    syncPlugins: vi.fn(async () => { order.push("mcp"); }),
    options: {
      prompt: "原始需求",
      defer,
      executionRoot: "/project",
      prepareEnvironment: () => { order.push("env"); },
      analyzeImages: async () => { order.push("vision"); return "图片说明"; },
      syncPlugins: async () => { order.push("mcp"); }
    }
  };
}

test("计划批准任务 initial 阶段零副作用，beforeTools 在批准后执行", async () => {
  const h = hooks(true);
  const prepared = await prepareTaskExecution(h.options);
  assert.equal(prepared.prompt, "原始需求");
  assert.deepEqual(h.order, []);
  assert.equal(prepared.beforeTools !== undefined, true);

  const prefix = await prepared.beforeTools!("/worktree");
  assert.deepEqual(h.order, ["env", "vision", "mcp"]);
  assert.deepEqual(prefix, { promptPrefix: "图片说明" });
});

test("普通任务仍在规划前完成环境、视觉与 MCP 准备", async () => {
  const h = hooks(false);
  const prepared = await prepareTaskExecution(h.options);
  assert.equal(prepared.prompt, "图片说明\n\n原始需求");
  assert.equal(prepared.beforeTools, undefined);
  assert.deepEqual(h.order, ["env", "vision", "mcp"]);
});
