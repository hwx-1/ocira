import path from "node:path";
import type { CoreTool } from "ai";
import type { SystemToolName } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "../system/settings.js";
import { ExpertRegistry, type PluginExpertStatus } from "./registry-store.js";

export type { ExpertRegistry } from "./registry-store.js";
export { rankExperts, resolveExpertCandidate, hasCapability, domainLabel } from "./router.js";

function pluginStatusFor(expertId: string): PluginExpertStatus | undefined {
  const allowAll = engineSettings.get().plugins.allowAll;
  for (const row of daemonDb.listPlugins()) {
    const ids = JSON.parse(row.expert_ids) as string[];
    if (!ids.includes(expertId)) continue;
    return {
      pluginId: row.id,
      enabledForRouting: allowAll ? row.enabled !== 0 : false
    };
  }
  return undefined;
}

export const expertRegistry = new ExpertRegistry({
  expertsDir: daemonConfig.expertsDir,
  stateFile: path.join(daemonConfig.homeDir, "expert-state.json"),
  pluginStatus: pluginStatusFor
});

/** 兼容旧调用：按专家能力包 / 旧版精确白名单裁剪工具。 */
export function filterToolsForExpert(
  expert: { id: string; allowedTools: SystemToolName[] },
  allTools: Record<SystemToolName, CoreTool>
): Record<string, CoreTool> {
  return expertRegistry.filterToolsForExpert(expert, allTools);
}
