import { withContract } from "./commands.js";
import type { RpcHandler, RpcRoutes } from "./context.js";

const retiredMigrations = new Set(["history.scan", "history.import", "migration.scan", "migration.import"]);

export function unknownMethodMessage(method: string) {
  return retiredMigrations.has(method)
    ? "旧版迁移接口已停用，请在本机设置中重新选择来源并预览后应用"
    : "Method not found";
}

/** Merge separately owned domains once, without overwriting earlier registrations. */
export function registerRoutes(domains: readonly RpcRoutes[]): ReadonlyMap<string, RpcHandler> {
  const handlers = new Map<string, RpcHandler>();
  for (const routes of domains) {
    for (const [method, handler] of Object.entries(routes)) {
      if (handlers.has(method)) throw new Error("Duplicate daemon RPC " + method);
      handlers.set(method, withContract(method, handler));
    }
  }
  return handlers;
}
