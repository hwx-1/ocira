import type { CoreTool } from "ai";

/** 官方接口（OpenAI / Anthropic / Gemini）要求 function.name 匹配 ^[a-zA-Z0-9_-]+$，点号、冒号都会被直接拒绝 */
export function modelSafeToolName(name: string): string {
  return name.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * 把工具名统一成模型侧安全名（幂等，无变化时原样返回同一对象）。
 * 兜底所有调用方（DAG 节点、临时协同 Agent、群任务板、插件动态工具），
 * 避免带点号/冒号的工具名被上游接口拒绝（AI_APICallError: Invalid 'tools[0].function.name'）。
 */
export function sanitizeModelToolNames(tools?: Record<string, CoreTool>): Record<string, CoreTool> | undefined {
  if (!tools) return tools;
  const entries = Object.entries(tools);
  if (entries.length === 0) return tools;
  let changed = false;
  const used = new Set<string>();
  const next: Record<string, CoreTool> = {};
  for (const [name, entry] of entries) {
    let safe = modelSafeToolName(name);
    if (safe !== name) changed = true;
    if (used.has(safe)) {
      let index = 2;
      while (used.has(`${safe}_${index}`)) index += 1;
      safe = `${safe}_${index}`;
      changed = true;
    }
    used.add(safe);
    next[safe] = entry;
  }
  return changed ? next : tools;
}
