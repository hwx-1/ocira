import { createHash } from "node:crypto";

export function sourceToken(pluginId: string): string {
  return createHash("sha256").update(pluginId).digest("hex").slice(0, 12);
}

export function toModelFunctionName(qualifiedId: string): string {
  return qualifiedId.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 160);
}
