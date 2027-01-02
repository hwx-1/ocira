import { createHash } from "node:crypto";
import { sourceToken } from "./tool-identity.js";

export type ToolGrantScope = "once" | "session" | "plugin-version" | "server-readonly" | "tool";

interface ToolGrant {
  scope: Exclude<ToolGrantScope, "once">;
  pluginVersion: string;
  argsHash?: string;
  taskId?: string;
}

export class ToolGrants {
  private readonly grants = new Map<string, ToolGrant>();

  private isValid(grant: ToolGrant | undefined, version: string, taskId?: string, argsHash?: string): boolean {
    if (!grant) return false;
    if (grant.argsHash !== undefined && grant.argsHash !== argsHash) return false;
    if (grant.taskId !== undefined) {
      return Boolean(taskId) && grant.taskId === taskId;
    }
    return Boolean(version) && grant.pluginVersion === version;
  }

  lookup(
    qualifiedId: string,
    args: unknown,
    version: string,
    taskId?: string,
    options?: { readOnly?: boolean; pluginId?: string }
  ) {
    const argsHash = this.hashArgs(args);
    const exactKey = `${qualifiedId}:${argsHash}`;
    const toolKey = `${qualifiedId}:*`;
    const serverReadOnlyKey = options?.pluginId ? `mcp:${sourceToken(options.pluginId)}:__readonly__` : undefined;

    // 1. Broadest valid match: server-readonly (only for read-only calls on same plugin/server).
    if (options?.readOnly && serverReadOnlyKey) {
      const serverGrant = this.grants.get(serverReadOnlyKey);
      if (this.isValid(serverGrant, version, taskId)) {
        return { grantKey: exactKey, toolKey, serverReadOnlyKey, argsHash, scope: serverGrant!.scope };
      }
      if (serverGrant) this.grants.delete(serverReadOnlyKey);
    }

    // 2. Per-tool match (any args for this qualified tool).
    const toolGrant = this.grants.get(toolKey);
    if (this.isValid(toolGrant, version, taskId)) {
      return { grantKey: exactKey, toolKey, serverReadOnlyKey, argsHash, scope: toolGrant!.scope };
    }
    if (toolGrant) this.grants.delete(toolKey);

    // 3. Exact (qualifiedId + argsHash) match.
    const existingGrant = this.grants.get(exactKey);
    if (this.isValid(existingGrant, version, taskId, argsHash)) {
      return { grantKey: exactKey, toolKey, serverReadOnlyKey, argsHash, scope: existingGrant!.scope };
    }
    if (existingGrant) this.grants.delete(exactKey);

    return { grantKey: exactKey, toolKey, serverReadOnlyKey, argsHash, scope: undefined };
  }

  remember(
    key: { grantKey: string; toolKey?: string; serverReadOnlyKey?: string; argsHash: string },
    scope: ToolGrantScope,
    version: string,
    taskId?: string
  ) {
    if (scope === "once") return;
    if (scope === "server-readonly" && key.serverReadOnlyKey) {
      if (taskId || version) {
        this.grants.set(key.serverReadOnlyKey, {
          scope,
          pluginVersion: version,
          ...(taskId ? { taskId } : {})
        });
      }
      return;
    }
    if (scope === "tool" && key.toolKey) {
      if (taskId || version) {
        this.grants.set(key.toolKey, {
          scope,
          pluginVersion: version,
          ...(taskId ? { taskId } : {})
        });
      }
      return;
    }
    const { grantKey, argsHash } = key;
    if ((scope === "session" && taskId) || (scope === "plugin-version" && version)) {
      this.grants.set(grantKey, {
        scope,
        pluginVersion: version,
        argsHash,
        ...(scope === "session" ? { taskId } : {})
      });
    }
  }

  private hashArgs(args: unknown): string {
    let serialized: string;
    try {
      serialized = JSON.stringify(args ?? {}) ?? "null";
    } catch {
      // 不可序列化参数不能安全复用授权：每次使用不同哈希，强制重新审批。
      serialized = `unserializable:${Date.now()}:${Math.random()}`;
    }
    return createHash("sha256").update(serialized).digest("hex");
  }

  clear(pluginId: string): void {
    const prefix = `mcp:${sourceToken(pluginId)}:`;
    for (const key of this.grants.keys()) {
      if (key.startsWith(prefix)) this.grants.delete(key);
    }
  }
}
