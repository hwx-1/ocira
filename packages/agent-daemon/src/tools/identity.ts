import { createHash } from "node:crypto";

export function sourceToken(pluginId: string): string {
  return createHash("sha256").update(pluginId).digest("hex").slice(0, 12);
}

export function toModelFunctionName(qualifiedId: string): string {
  return qualifiedId.replaceAll(".", "_").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 160);
}

/** Preserve valid pre-existing simple tool ids. Scanned plugin ids contain
 * their own separators and must use the same stable token as MCP. */
export function pluginToolId(id: string, name: string): string {
  const owner = /^[a-zA-Z0-9._@/-]{1,100}$/.test(id) ? id : sourceToken(id);
  return `plugin:${owner}:${name}`;
}
