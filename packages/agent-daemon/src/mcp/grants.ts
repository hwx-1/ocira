import { createHash } from "node:crypto";
import { sourceToken } from "./tool-identity.js";

interface ToolGrant {
  scope: "session" | "plugin-version";
  pluginVersion: string;
  argsHash: string;
  taskId?: string;
}

export class ToolGrants {
  private readonly grants = new Map<string, ToolGrant>();

  lookup(qualifiedId: string, args: unknown, version: string, taskId?: string) {
    const argsHash = this.hashArgs(args);
    const grantKey = `${qualifiedId}:${argsHash}`;
    const existingGrant = this.grants.get(grantKey);
    const grantValid = existingGrant?.argsHash === argsHash
      && (existingGrant.scope === "session"
        ? Boolean(taskId) && existingGrant.taskId === taskId
        : existingGrant.scope === "plugin-version" && Boolean(version) && existingGrant.pluginVersion === version);
    if (existingGrant && !grantValid) this.grants.delete(grantKey);
    return { grantKey, argsHash, scope: grantValid ? existingGrant?.scope : undefined };
  }

  remember(key: { grantKey: string; argsHash: string }, scope: "once" | "session" | "plugin-version", version: string, taskId?: string) {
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
    for (const key of this.grants.keys()) {
      if (key.startsWith(`mcp:${sourceToken(pluginId)}:`)) this.grants.delete(key);
    }
  }
}
