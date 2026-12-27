import type { PluginRecordView, PluginRuntimeState } from "@myagent/protocol-sdk/plugin-kernel";
import type { McpManager } from "../mcp/registry.js";
import type { DynamicToolRegistry } from "../tools/dynamic-registry.js";
import type { PluginProcessRegistry } from "./process-registry.js";
import type { providerRegistry } from "../model-provider-runtime/global.js";
import type { dshRuntime } from "../dsh/runtime.js";

interface RuntimeSnapshot {
  mcp: Pick<McpManager, "status">;
  processes: Pick<PluginProcessRegistry, "get">;
  dynamicTools: Pick<DynamicToolRegistry, "list">;
  syncErrors: ReadonlyMap<string, string>;
  dshRuntime: Pick<typeof dshRuntime, "get">;
  providerRegistry: Pick<typeof providerRegistry, "list">;
}

/** 把进程/工具真实状态附加到只读记录；数据库仍只保存用户偏好与登记事实。 */
export function decorateRecord(record: PluginRecordView, runtime: RuntimeSnapshot): PluginRecordView {
  const { id, enabled } = record;
  const isMcp = record.kinds.includes("mcp-server");
  const isDsh = record.kinds.includes("dsh-plugin");
  const isProvider = record.kinds.includes("model-provider");
  if (!isMcp && !isDsh && !isProvider && record.runtime !== "node-child") {
    return enabled ? { ...record, status: "enabled", runtimeState: { status: "enabled", toolCount: 0, restartCount: 0 } } : record;
  }
  const mcp = isMcp ? runtime.mcp.status(id) : undefined;
  const provider = isProvider ? runtime.providerRegistry.list().find(p => p.providerId === id) : undefined;
  const process = isDsh ? runtime.dshRuntime.get(id) : !isMcp && !isProvider ? runtime.processes.get(id) : undefined;
  const snapshot = process?.host.snapshot();
  const running = mcp?.running || (provider?.enabled && provider.child.healthy) || snapshot?.running;
  const ids = runtime.dynamicTools.list().filter(tool => tool.pluginId === id).map(tool => tool.id);
  const error = runtime.syncErrors.get(id) ?? mcp?.lastError ?? provider?.lastError ?? snapshot?.lastError
    ?? (process && process.tools.length !== ids.length ? "运行进程与工具注册表不一致" : undefined)
    ?? (process && !running ? "插件进程已退出" : undefined);
  const status = !enabled ? "disabled" : error || mcp?.status === "error" ? "error" : running ? "running" : "enabled";
  const toolIds = status === "running" ? ids : [];
  const runtimeState: PluginRuntimeState = {
    status, toolIds, toolCount: toolIds.length, declaredToolCount: process?.tools.length,
    restartCount: snapshot?.restartCount ?? 0,
    pid: snapshot?.pid ?? provider?.child.pid ?? mcp?.pid, startedAt: snapshot?.startedAt,
    lastExitCode: snapshot?.lastExitCode ?? undefined,
    ...(enabled && error ? { lastError: error.slice(0, 2000) } : {})
  };
  return { ...record, status, runtimeState };
}
