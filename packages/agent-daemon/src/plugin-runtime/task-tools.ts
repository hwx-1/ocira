import type { CoreTool } from "ai";
import type { SystemToolName } from "@myagent/protocol-sdk/plugin-kernel";
import { expertRegistry } from "../experts/loader.js";
import { pluginRuntime } from "./manager.js";

export interface TaskToolExpert {
  id: string;
  allowedTools?: string[];
}

/** 在权限裁剪后映射模型侧函数名；不同工具不能静默覆盖同一调用名。 */
export function modelToolMap<T>(tools: Record<string, T>): Record<string, T> {
  const entries = new Map<string, T>();
  for (const [id, tool] of Object.entries(tools)) {
    const name = id.replace(/[.:]/g, "_");
    if (entries.has(name)) throw new Error(`模型工具名冲突: ${name}`);
    entries.set(name, tool);
  }
  return Object.fromEntries(entries);
}

/**
 * 任务工具的唯一解析入口：专家精确白名单 → Skill 基础能力 → 已授权动态工具。
 * 第三个返回值保留模型函数名映射规则，避免 DAG、聊天与影子内核各自实现。
 */
export function resolveTaskTools(options: {
  taskId: string;
  expert: TaskToolExpert;
  allSystemTools: Record<SystemToolName, CoreTool>;
  /** Provider 等 OpenAI 兼容模型要求把点替换为下划线；旧路径保持原名。 */
  normalizeModelNames?: boolean;
  includeSkills?: boolean;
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
  const skillTools = options.includeSkills === false ? {} : pluginRuntime.skillTools(options.taskId);
  const allowedDynamic = (options.expert.allowedTools ?? []).filter((name) => name.includes(":"));
  const dynamicTools = pluginRuntime.dynamicCoreTools(options.taskId, allowedDynamic);
  const merged = { ...scopedSystemTools, ...skillTools, ...dynamicTools };
  const tools = options.normalizeModelNames
    ? modelToolMap(merged)
    : merged;
  return { tools, toolNames: Object.keys(merged), scopedSystemTools, dynamicTools };
}
