import { z } from "zod";

export const COMPUTER_TOOL_NAMES = [
  "computer.apps", "computer.activate", "computer.screenshot", "computer.cursor",
  "computer.move", "computer.click", "computer.drag", "computer.type", "computer.keys",
  "computer.scroll", "computer.wait"
] as const;
export type ComputerActionType = typeof COMPUTER_TOOL_NAMES[number];

export const BROWSER_TOOL_NAMES = ["browser.open", "browser.fetch", "browser.search"] as const;
export type BrowserToolName = typeof BROWSER_TOOL_NAMES[number];

export const BUILTIN_SYSTEM_TOOL_NAMES = [
  "fs.readFile",
  "fs.readFiles",
  "fs.editFile",
  "fs.writeFile",
  "fs.writeAsset",
  "fs.listDir",
  "fs.searchCode",
  "fs.listRoots",
  "git.diff",
  "git.status",
  "pty.execCommand",
  "job.status",
  "job.output",
  "job.kill",
  "plan.update",
  "user.ask",
  "task.spawn",
  "task.query",
  "worker.ask",
  "worker.message",
  "worker.inbox",
  "worker.wait",
  "agent.create",
  "agent.publishTask",
  "agent.reportProgress",
  "agent.boardStatus",
  "agent.waitTasks",
  "agent.destroy",
  ...COMPUTER_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES
] as const;

export const BuiltinSystemToolNameSchema = z.enum(BUILTIN_SYSTEM_TOOL_NAMES);
export type BuiltinSystemToolName = z.infer<typeof BuiltinSystemToolNameSchema>;

/**
 * 动态工具使用 类型:来源ID:工具名，例如 mcp:abc123:read_file。
 * 来源 ID 由 Daemon 对插件记录做稳定哈希，避免直接暴露路径或冒号歧义。
 */
export const DynamicToolIdSchema = z.string().regex(
  /^(mcp|plugin|skill|provider):[a-zA-Z0-9._@/-]{1,100}:[a-zA-Z0-9._/-]{1,160}$/,
  "动态工具 ID 必须使用 类型:来源ID:工具名 格式"
);
export type DynamicToolId = z.infer<typeof DynamicToolIdSchema>;

export const SystemToolNameSchema = z.union([BuiltinSystemToolNameSchema, DynamicToolIdSchema]);
export type SystemToolName = z.infer<typeof SystemToolNameSchema>;
