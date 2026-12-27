import type { PluginExecution } from "../tools/dynamic-registry.js";

import type { CoreTool } from "ai";
import type { SystemToolName } from "@myagent/protocol-sdk/plugin-kernel";
import { expertRegistry } from "../experts/loader.js";
import { pluginRuntime } from "./manager.js";

export interface TaskToolExpert {
  id: string;
  allowedTools?: string[];
}

/**
 * 任务工具的唯一解析入口：专家精确白名单 → Skill 基础能力 → 已授权动态工具。
 * 第三个返回值保留模型函数名映射规则，避免 DAG、聊天与影子内核各自实现。
 */
export function resolveTaskTools(options: {
  taskId: string;
  execution?: PluginExecution;
  expert: TaskToolExpert;
  allSystemTools: Record<SystemToolName, CoreTool>;
  /** Provider 等 OpenAI 兼容模型要求把点替换为下划线；旧路径保持原名。 */
  normalizeModelNames?: boolean;
  includeSkills?: boolean;
  /** Direct legacy tool lists require a live registration in this project.
   * Bot tasks instead apply their additional role restrictions in the session. */
  mcpScope?: "session" | "project";
  projectPath?: string;
}): {
  tools: Record<string, CoreTool>;
  toolNames: string[];
  scopedSystemTools: Record<string, CoreTool>;
  dynamicTools: Record<string, CoreTool>;
} {
  const scopedSystemTools = expertRegistry.filterToolsForExpert(
    options.expert as { id: string; allowedTools: SystemToolName[] },
    options.allSystemTools
  );
  const skillTools = options.includeSkills === false ? {} : pluginRuntime.skillTools(options.taskId, options.projectPath);
  const dynamic = (options.expert.allowedTools ?? []).filter(name => name.includes(":"));
  const direct = options.mcpScope === "project" && dynamic.some(name => name.startsWith("mcp:"))
    ? new Set(pluginRuntime.registeredMcpTools(options.projectPath).map(item => item.qualifiedId)) : undefined;
  const allowedDynamic = dynamic.filter(name => !options.mcpScope || !name.startsWith("mcp:") || direct?.has(name));
  const dynamicTools = pluginRuntime.dynamicCoreTools(options.taskId, allowedDynamic, options.execution, options.projectPath);
  const merged = { ...scopedSystemTools, ...skillTools, ...dynamicTools };
  const tools = options.normalizeModelNames
    ? Object.fromEntries(Object.entries(merged).map(([name, tool]) => [name.replaceAll(".", "_"), tool]))
    : merged;
  return { tools, toolNames: Object.keys(merged), scopedSystemTools, dynamicTools };
}
