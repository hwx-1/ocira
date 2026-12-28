import { assertOriginReceipt } from "./managed-origin.js";
import { fingerprintPlugin } from "../plugin-scanner/records.js";
import { directoryIntegrity } from "./install.js";
import { needsPluginLaunchGrant, validatePermissionRequests, type PluginPackageOrigin, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";

const launchFields = { "process.spawn": "commands", "env.read": "envKeys", network: "hosts" } as const;

/** Authorization for data delivered at launch must already be durable, exact and version-bound. */
export function launchValues(record: PluginRecordView, permission: keyof typeof launchFields): string[] {
  if (!record.enabled || !record.trusted || !record.fingerprint) return [];
  const key = launchFields[permission];
  const requested = record.manifest.permissions.find(p => p.permission === permission);
  const grant = record.permissions.find(p => p.permission === permission);
  if (grant?.decision !== "allow" || grant.manifestFingerprint !== record.fingerprint ||
    (grant.scope !== "plugin-version" && grant.scope !== "permanent")) return [];
  return requested?.[key]?.filter(value => grant[key]?.includes(value)) ?? [];
}

export function missingLaunchPermissions(record: PluginRecordView) {
  const mcp = record.kinds.includes("mcp-server");
  return record.manifest.permissions.filter(request => {
    if (!needsPluginLaunchGrant(request.permission, record.kinds)) return false;
    const grant = record.permissions.find(candidate => candidate.permission === request.permission);
    if (grant?.decision !== "allow" || (grant.manifestFingerprint && grant.manifestFingerprint !== record.fingerprint)) return true;
    if (!mcp && !(record.kinds.includes("model-provider") && request.permission === "network")) return false;
    // Unlike broker calls, an MCP process receives its environment at spawn.
    if (grant.manifestFingerprint !== record.fingerprint || (grant.scope !== "permanent" && grant.scope !== "plugin-version")) return true;
    return (["commands", "hosts", "envKeys"] as const).some(field =>
      request[field]?.some(value => !grant[field]?.includes(value)));
  });
}

/** Bind a host-issued origin, content and complete entry point to the review.
 * Earlier records without origin retain their original identity until upgrade. */
export function deploymentFingerprint(sourceKey: string, content: string, mcpEntry?: string, mcpArgs?: readonly string[],
  origin?: PluginPackageOrigin) {
  return fingerprintPlugin({ sourceKey, content, ...(origin && { origin }), ...(mcpEntry && { mcpEntry }),
    ...(mcpArgs?.length && { mcpArgs }) });
}

/** Verify before committing enablement and again before starting the process.
 * Disabling or revoking must never depend on a readable deployment. */
export function assertDeploymentContent(record: PluginRecordView) {
  const digest = record.manifest.metadata?.contentDigest;
  if (typeof digest !== "string") return;
  if (!record.source.root || directoryIntegrity(record.source.root) !== digest) {
    throw new Error("插件文件已变化，请重新安装并确认权限");
  }
  if (record.source.origin) assertOriginReceipt(record.source.root, record.source.origin);
}

export function assertLaunchPermissions(record: PluginRecordView) {
  if (record.runtime === "declarative" && record.kinds.includes("tool") && !record.kinds.includes("mcp-server")) {
    throw new Error("此清单仅声明工具，没有提供可调用的运行时");
  }
  const issues = validatePermissionRequests(record.manifest.permissions);
  if (issues.length) throw new Error(issues.join("。"));
  const missing = missingLaunchPermissions(record);
  if (missing.length) throw new Error(`启用前需确认高风险权限: ${missing.map(p => p.permission).join(", ")}`);
  assertDeploymentContent(record);
}
