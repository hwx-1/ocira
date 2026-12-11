import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CoreTool } from "ai";
import type { SystemToolName } from "@myagent/protocol-sdk/plugin-kernel";

const state = vi.hoisted(() => ({
  exact: ["fs.readFile", "mcp:0123456789ab:echo"] as string[],
  skillTools: {} as Record<string, CoreTool>,
  dynamicTools: {} as Record<string, CoreTool>,
  allowedDynamic: [] as string[]
}));

vi.mock("../experts/loader.js", () => ({
  expertRegistry: {
    filterToolsForExpert: (expert: { allowedTools?: string[] }, all: Record<string, CoreTool>) =>
      Object.fromEntries((expert.allowedTools ?? []).filter((name) => all[name]).map((name) => [name, all[name]]))
  }
}));
vi.mock("../plugin-runtime/manager.js", () => ({
  pluginRuntime: {
    skillTools: () => state.skillTools,
    dynamicCoreTools: (_taskId: string, allowed: string[]) => {
      state.allowedDynamic = allowed;
      return state.dynamicTools;
    }
  }
}));

import { resolveTaskTools } from "../plugin-runtime/task-tools.js";
import { createCoreExtensionDeps } from "./defaults.js";

const fsTool: CoreTool = { description: "read", parameters: z.object({ path: z.string() }), execute: vi.fn() };
const termTool: CoreTool = { description: "terminal", parameters: z.object({}), execute: vi.fn() };
const mcpTool: CoreTool = { description: "mcp", parameters: z.object({ text: z.string() }), execute: vi.fn() };
const skillTool: CoreTool = { description: "skill", parameters: z.object({}), execute: vi.fn() };

function legacyResolve(all: Record<SystemToolName, CoreTool>, normalize: boolean) {
  const scoped = Object.fromEntries(state.exact.filter((name) => all[name]).map((name) => [name, all[name]]));
  const merged = { ...scoped, ...state.skillTools, ...state.dynamicTools };
  return normalize
    ? Object.fromEntries(Object.entries(merged).map(([name, tool]) => [name.replaceAll(".", "_"), tool]))
    : merged;
}

beforeEach(() => {
  state.exact = ["fs.readFile", "mcp:0123456789ab:echo"];
  state.skillTools = { "skill.read": skillTool };
  state.dynamicTools = { "mcp_0123456789ab_echo": mcpTool };
  state.allowedDynamic = [];
});

describe("Task 12 工具解析 parity", () => {
  it("新旧路径得到相同工具与模型函数名，动态白名单不扩大", () => {
    const all = { "fs.readFile": fsTool, "pty.execCommand": termTool } as unknown as Record<SystemToolName, CoreTool>;
    const expert = { id: "coder", allowedTools: [...state.exact, "mcp:deadbeefdead:secret"] };

    const previous = legacyResolve(all, true);
    const resolved = resolveTaskTools({ taskId: "task-1", expert, allSystemTools: all, normalizeModelNames: true });
    expect(Object.keys(resolved.tools).sort()).toEqual(Object.keys(previous).sort());
    expect(resolved.tools.fs_readFile).toBe(fsTool);
    expect(resolved.tools.skill_read).toBe(skillTool);
    expect(resolved.tools.mcp_0123456789ab_echo).toBe(mcpTool);
    expect(resolved.tools.pty_execCommand).toBeUndefined();
    expect(state.allowedDynamic).toEqual(["mcp:0123456789ab:echo", "mcp:deadbeefdead:secret"]);

    const deps = createCoreExtensionDeps();
    const viaKernel = deps.tools.resolveTask?.({
      taskId: "task-1",
      expert,
      allSystemTools: all,
      normalizeModelNames: true
    });
    expect(Object.keys(viaKernel ?? {}).sort()).toEqual(Object.keys(previous).sort());
    expect(viaKernel?.mcp_0123456789ab_echo).toBe(mcpTool);
  });

  it("非 OpenAI 兼容路径保留点号；无 allowedTools 时不注入动态工具", () => {
    const all = { "fs.readFile": fsTool } as unknown as Record<SystemToolName, CoreTool>;
    const resolved = resolveTaskTools({
      taskId: "task-1",
      expert: { id: "coder", allowedTools: [] },
      allSystemTools: all
    });
    expect(resolved.tools["fs.readFile"]).toBeUndefined();
    expect(resolved.tools["skill.read"]).toBe(skillTool);
    expect(resolved.tools["mcp:0123456789ab:echo"]).toBeUndefined();
  });
});
