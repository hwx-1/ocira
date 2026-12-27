import { tool } from "ai";
import { z } from "zod";
import { expect, it } from "vitest";
import { ToolPolicy } from "./tool-policy.js";
import { createToolSession } from "./tool-session.js";
import { createOrdinaryToolProfile } from "./tool-profile.js";

const dummy = tool({ parameters: z.object({}), execute: async () => "ok" });
const catalog = Object.fromEntries([
  "fs_readFile", "fs_writeFile", "pty_execCommand", "job_kill", "computer_click", "bot_mcp_connect", "mcp_demo_write",
  "agent_create", "agent_publishTask", "agent_waitTasks", "task_spawn", "worker_message", "group_readSource", "create_document"
].map(key => [key, dummy]));

it("restricts ordinary, fixed and active child catalogs together without leaking child steering to siblings", async () => {
  const policy = new ToolPolicy({ noWrite: false, noTerminal: false }, false);
  const fixed = createToolSession({ policy, catalog });
  const sibling = createToolSession({ policy, catalog });
  const child = policy.forClaim();
  const profile = createOrdinaryToolProfile({ catalog, compact: true, userRequest: "修改并执行", nodeInstruction: "", policy: child });
  const select = profile.snapshot().tools_select;
  child.restrict(["禁止执行命令。"]);
  expect(profile.snapshot()).not.toHaveProperty("pty_execCommand");
  expect(fixed.getStepTools()).toHaveProperty("pty_execCommand");
  expect(profile.snapshot()).toHaveProperty("fs_writeFile");
  fixed.onSteering(["只读", "不要派发子任务"]);
  sibling.onSteering(["继续"]);
  expect(Object.keys(sibling.getStepTools()).sort()).toEqual(["agent_waitTasks", "fs_readFile", "group_readSource"]);
  expect(profile.snapshot()).not.toHaveProperty("fs_writeFile");
  await expect(select.execute!({ name: "fs.writeFile" }, { toolCallId: "stale", messages: [] })).resolves.toHaveProperty("error");
  expect(catalog).toHaveProperty("fs_writeFile");
});

it("allows scoped edits without shell, MCP or desktop control when commands are disabled", () => {
  const policy = new ToolPolicy({ noWrite: false, noTerminal: true }, false);
  for (const id of ["fs.editFile", "fs_writeAsset", "skill_host_read", "history.readRound"]) expect(policy.permits(id)).toBe(true);
  for (const id of ["pty.execCommand", "computer_click", "mcp:foo:write", "bot_mcp_connect"]) expect(policy.permits(id)).toBe(false);
});

it("keeps read-only claims from delegating again even after the coordinator steers", () => {
  const root = new ToolPolicy({ noWrite: false, noTerminal: false }, false);
  const claim = root.forClaim();
  expect(claim.permits("agent.create")).toBe(true);
  root.restrict(["只读核对 memory.ts，报告结果。"]);
  expect(root.permits("agent.create")).toBe(true);
  expect(root.permits("fs.writeFile")).toBe(false);
  expect(claim.permits("agent.create")).toBe(false);
  expect(claim.permits("agent_publishTask")).toBe(false);
  expect(claim.permits("agent.waitTasks")).toBe(true);
});

it("applies the same sticky CLI sandbox ceiling to nodes and active claims", () => {
  let writable = true;
  const root = new ToolPolicy({ noWrite: false, noTerminal: false }, false);
  const child = root.forClaim();
  const mainGate = root.cliWriteGate(() => writable);
  const childGate = child.cliWriteGate(() => writable);
  expect([mainGate(), childGate()]).toEqual([true, true]);
  writable = false;
  expect([mainGate(), childGate()]).toEqual([false, false]);
  writable = true;
  expect([mainGate(), childGate()]).toEqual([false, false]);
  const later = root.forClaim().cliWriteGate(() => writable);
  expect(later()).toBe(true);
  root.restrict(["禁止执行命令。"]);
  expect(later()).toBe(false);
});

it("refreshes dynamic discovery under the same policy as catalog selection and CLI access", () => {
  const policy = ToolPolicy.forRequest("修改文件");
  let current = "mcp_first";
  const session = createToolSession({
    catalog, policy, selection: { userRequest: "修改文件", nodeInstruction: "" },
    sandboxWritable: () => true, writeScope: "workspace", discover: () => ({ [current]: dummy })
  });
  const before = session.getStepTools();
  expect(before).toHaveProperty("mcp_first");
  expect(session.cliWritable()).toBe(true);
  current = "mcp_second";
  expect(session.getStepTools()).not.toHaveProperty("mcp_first");
  expect(session.getStepTools()).toHaveProperty("mcp_second");
  current = "fs_writeFile";
  expect(() => session.getStepTools()).toThrow(/冲突/);
  session.onSteering(["只读核查"]);
  expect(session.getStepTools()).not.toHaveProperty("fs_writeFile");
  expect(session.cliWritable()).toBe(false);
  expect(before).toHaveProperty("fs_writeFile");
});
