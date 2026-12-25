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
  if (record.manifest.kinds.includes("mcp-server")) {
    const status = runtime.mcp.status(record.id);
    const syncError = runtime.syncErrors.get(record.id);
    const lastError = status?.lastError ?? syncError;
    const tools = runtime.dynamicTools.list().filter((tool) => tool.pluginId === record.id).length;
    const runtimeState: PluginRuntimeState = {
      status: status?.status === "running" ? "running"
        : status?.status === "error" || syncError ? "error"
          : status?.status === "starting" ? "enabled"
            : record.enabled ? "enabled" : "disabled",
      toolCount: tools,
      restartCount: 0,
      ...(status?.pid ? { pid: status.pid } : {}),
      ...(lastError ? { lastError: lastError.slice(0, 2000) } : {})
    };
    return { ...record, status: record.enabled ? runtimeState.status : "disabled", runtimeState };
  }
  if (record.manifest.kinds.includes("dsh-plugin")) {
    const running = runtime.dshRuntime.get(record.id);
    const runtimeState: PluginRuntimeState = {
      status: running ? "running" : record.enabled ? (runtime.syncErrors.has(record.id) ? "error" : "enabled") : "disabled",
      toolCount: running?.tools.length ?? runtime.dynamicTools.list().filter((t) => t.pluginId === record.id).length,
      restartCount: 0,
      ...(runtime.syncErrors.get(record.id) ? { lastError: runtime.syncErrors.get(record.id)!.slice(0, 2000) } : {}),
      ...(running?.host.snapshot().pid ? { pid: running.host.snapshot().pid } : {})
    };
    return { ...record, status: runtimeState.status, runtimeState };
  }
  if (record.runtime === "node-child"
    && !record.manifest.kinds.includes("model-provider")
    && !record.manifest.kinds.includes("dsh-plugin")) {
    const running = runtime.processes.get(record.id);
    const snapshot = running?.host.snapshot();
    const syncError = runtime.syncErrors.get(record.id) ?? snapshot?.lastError;
    const runtimeState: PluginRuntimeState = {
      status: running && snapshot?.running ? "running" : record.enabled ? (syncError ? "error" : "enabled") : "disabled",
      toolCount: running?.tools.length ?? runtime.dynamicTools.list().filter((tool) => tool.pluginId === record.id).length,
      restartCount: snapshot?.restartCount ?? 0,
      ...(snapshot?.pid ? { pid: snapshot.pid } : {}),
      ...(snapshot?.startedAt ? { startedAt: snapshot.startedAt } : {}),
      ...(snapshot?.lastExitCode !== undefined && snapshot.lastExitCode !== null ? { lastExitCode: snapshot.lastExitCode } : {}),
      ...(syncError ? { lastError: syncError.slice(0, 2000) } : {})
    };
    return { ...record, status: runtimeState.status, runtimeState };
  }
  if (record.manifest.kinds.includes("model-provider")) {
    const provider = runtime.providerRegistry.list().find((entry) => entry.providerId === record.id);
    const healthy = provider?.child.healthy === true;
    const runtimeState: PluginRuntimeState = {
      status: provider?.enabled && healthy ? "running" : record.enabled && provider ? "error" : record.enabled ? "enabled" : "disabled",
      toolCount: 0,
      restartCount: 0,
      ...(provider?.child.pid ? { pid: provider.child.pid } : {}),
      ...(provider?.lastError ? { lastError: provider.lastError.slice(0, 2000) } : {})
    };
    return { ...record, status: runtimeState.status, runtimeState };
  }
  if (record.manifest.kinds.includes("skill") && record.enabled) {
    return { ...record, status: "enabled", runtimeState: { status: "enabled", toolCount: 0, restartCount: 0 } };
  }
  return record;
}
