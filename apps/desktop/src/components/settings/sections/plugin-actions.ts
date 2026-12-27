import { needsPluginLaunchGrant, type PluginPermissionRequest, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { pluginCenterText as t } from "./plugin-center-i18n";

export type PluginDecision = boolean | "keep";
export type PluginConfirmation = (message: string, managed?: boolean) => PluginDecision | Promise<PluginDecision>;

export type PluginRpcRequest = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export interface LocalPluginInstallInput {
  sourceType: "folder" | "zip";
  sourcePath: string;
  confirmed: boolean;
}

/** 本地安装的唯一参数入口：确认缺失时在 RPC 前失败，避免 UI 误发安装请求。 */
export async function installLocalPlugin(
  input: LocalPluginInstallInput,
  request: PluginRpcRequest
): Promise<{ scanned?: PluginRecordView[] }> {
  const sourcePath = input.sourcePath.trim();
  if (!sourcePath) throw new Error(t("plugins.install.pathRequired"));
  if (!input.confirmed) throw new Error(t("plugins.install.confirmRequired"));
  return (await request("pluginV2.install", {
    sourceType: input.sourceType,
    sourcePath,
    confirmSource: true,
    confirmPermissions: true
  })) as { scanned?: PluginRecordView[] };
}

export interface NpmPluginInstallInput {
  packageName: string;
  version: string;
  expectedIntegrity: string;
  mcpBin?: string;
  registry?: string;
  confirmed: boolean;
}

export async function installNpmPlugin(input: NpmPluginInstallInput, request: PluginRpcRequest): Promise<unknown> {
  const packageName = input.packageName.trim();
  const version = input.version.trim();
  const expectedIntegrity = input.expectedIntegrity.trim();
  if (!packageName || !version || !expectedIntegrity) throw new Error(t("plugins.install.npmRequirements"));
  if (!input.confirmed) throw new Error(t("plugins.install.confirmRequired"));
  return await request("pluginV2.install", {
    sourceType: "npm",
    ...(input.registry ? { registry: input.registry } : {}),
    ...(input.mcpBin ? { mcpBin: input.mcpBin } : {}),
    packageName,
    version,
    expectedIntegrity,
    confirmSource: true,
    confirmPermissions: true
  });
}

export function highRiskPermissions(plugin: Pick<PluginRecordView, "manifest">) {
  return plugin.manifest.permissions.filter(p => needsPluginLaunchGrant(p.permission, plugin.manifest.kinds));
}

export function permissionText(request: PluginPermissionRequest) {
  return [request.permission, ...[request.commands, request.paths, request.hosts, request.envKeys]
    .flatMap(items => items ?? [])].join(" · ");
}

export async function decidePluginPermission(plugin: PluginRecordView, permission: PluginPermissionRequest,
  decision: "allow" | "deny", confirm: PluginConfirmation, request: PluginRpcRequest) {
  const message = t(decision === "allow" ? "plugins.permission.allowConfirm" : "plugins.permission.denyConfirm",
    { name: plugin.name, scope: permissionText(permission) });
  if (await confirm(message) !== true) return false;
  const result = await request("pluginV2.setPermissions", {
    pluginId: plugin.id, fingerprint: plugin.fingerprint, permission: permission.permission, decision
  }) as PluginRecordView | undefined;
  if (result?.runtimeState?.status === "error") throw new Error(result.runtimeState.lastError || t("plugins.runtime.failed"));
  return true;
}

/** 返回 null 表示无需额外确认；否则文案必须包含清单中的真实命令、目录或环境变量。 */
export function buildEnableConfirmation(plugin: Pick<PluginRecordView, "manifest">): string | null {
  const risky = highRiskPermissions(plugin);
  const meta = plugin.manifest.metadata ?? {};
  if (risky.length === 0 && !plugin.manifest.entry) return null;
  const launch = [
    plugin.manifest.entry, meta.command, Array.isArray(meta.args) && JSON.stringify(meta.args),
    meta.cwd && `cwd = ${meta.cwd}`, meta.url
  ].filter(Boolean).join(" ");
  return `${plugin.manifest.name}\n${t("plugins.enable.confirm")}\n${launch}\n${plugin.manifest.permissions.map((p) =>
    `${p.permission}: ${[p.commands?.join(" "), p.paths?.join(", "), p.hosts?.join(", "), p.envKeys?.join(", ")].filter(Boolean).join(" | ")}`
  ).join("\n")}`;
}

export async function setPluginEnabledWithConfirmation(
  plugin: Pick<PluginRecordView, "id" | "manifest"> & Partial<Pick<PluginRecordView, "fingerprint" | "projectPath" | "trusted" | "name" | "source">>,
  enabled: boolean,
  confirmRisk: PluginConfirmation,
  request: PluginRpcRequest
): Promise<boolean> {
  const needsTrust = enabled && plugin.projectPath && !plugin.trusted;
  if (needsTrust && await confirmRisk(t("plugins.trust.confirm", { name: plugin.name ?? plugin.id, path: plugin.projectPath! })) !== true) return false;
  const confirmation = enabled ? buildEnableConfirmation(plugin) : null;
  if (confirmation !== null && await confirmRisk(confirmation + (plugin.source?.root ? "\n" + plugin.source.root : "")) !== true) return false;
  if (needsTrust) {
    await request("pluginV2.trustProject", {
      projectPath: plugin.projectPath, confirmed: true, trusted: true, pluginIds: [plugin.id], fingerprint: plugin.fingerprint
    });
  }
  const result = await request("pluginV2.setEnabled", {
    pluginId: plugin.id,
    enabled,
    ...(plugin.fingerprint ? { fingerprint: plugin.fingerprint } : {}),
    ...(confirmation !== null && highRiskPermissions(plugin).length ? { approvePermissions: true } : {})
  }) as PluginRecordView | undefined;
  if (result?.runtimeState?.status === "error") throw new Error(result.runtimeState.lastError || t("plugins.runtime.failed"));
  return true;
}

export function legacyPluginId(plugin: Pick<PluginRecordView, "manifest">): string | undefined {
  const id = plugin.manifest.metadata?.legacyPluginId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export async function removePluginWithConfirmation(
  plugin: Pick<PluginRecordView, "id" | "name" | "manifest"> & Partial<Pick<PluginRecordView, "fingerprint">>,
  confirmRemoval: PluginConfirmation,
  request: PluginRpcRequest
): Promise<boolean> {
  const legacy = legacyPluginId(plugin);
  const managed = !legacy && plugin.manifest.metadata?.managed === true;
  const decision = await confirmRemoval(t(managed ? "plugins.uninstall.files" : "plugins.uninstall.confirm",
    { name: plugin.name }), managed);
  if (decision !== true && !(managed && decision === "keep")) return false;
  if (legacy) {
    await request("plugin.uninstall", { pluginId: legacy });
  } else {
    await request("pluginV2.uninstall", { pluginId: plugin.id, deleteFiles: managed && decision === true,
      ...(plugin.fingerprint ? { fingerprint: plugin.fingerprint } : {}) });
  }
  return true;
}

export function installedRecord(result: unknown): PluginRecordView {
  const records = (result as { scanned?: PluginRecordView[] } | undefined)?.scanned;
  if (!Array.isArray(records) || records.length !== 1 || !records[0]?.id) throw new Error(t("plugins.install.missing"));
  return records[0];
}
