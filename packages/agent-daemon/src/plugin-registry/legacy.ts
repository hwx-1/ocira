import {
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  qualifyPluginId,
  type PluginRecordView,
  type PluginSourceRef
} from "@myagent/protocol-sdk/plugin-kernel";
import type { PluginInfo } from "@myagent/protocol-sdk";
import type { PluginRegistryStore } from "./store.js";

/**
 * 旧 plugins 表的只读派生映射：不改旧表、不复制专家文件。
 * 新 ID 与旧短 ID 并存，RPC 兼容层可通过 legacyPluginId 找到原记录。
 */
export function legacyPluginToRecord(plugin: PluginInfo, now = Date.now()): PluginRecordView {
  const source: PluginSourceRef = {
    kind: "imported-folder",
    root: plugin.source,
    sourceKey: `legacy-plugin:${plugin.id}`,
    url: undefined
  };
  const id = qualifyPluginId(source, plugin.id);
  return {
    id,
    manifestId: plugin.id,
    name: plugin.name,
    version: plugin.version,
    description: plugin.description,
    kinds: ["expert-pack"],
    provides: ["experts"],
    runtime: "declarative",
    source,
    status: plugin.enabled ? "enabled" : "disabled",
    enabled: plugin.enabled,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: `legacy:${plugin.version}:${plugin.expertIds.sort().join(",")}`,
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: plugin.id,
      name: plugin.name,
      version: plugin.version,
      description: plugin.description,
      kinds: ["expert-pack"],
      provides: ["experts"],
      runtime: "declarative",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: true,
      metadata: { expertIds: plugin.expertIds, legacyPluginId: plugin.id, legacySource: plugin.source }
    },
    compatibility: { status: "supported", supportedServices: ["experts"], missingServices: [], unsupportedApis: [] },
    permissions: [],
    diagnostics: [],
    installedAt: plugin.createdAt,
    updatedAt: now
  };
}

export function syncLegacyPlugins(store: PluginRegistryStore, plugins: PluginInfo[]): PluginRecordView[] {
  const previous = store.list();
  const records = plugins.map((plugin) => legacyPluginToRecord(plugin));
  store.upsertScanned(records);
  // upsertScanned 默认不启用新记录；旧插件的 enabled 是既有用户选择，需要单独同步。
  for (const plugin of plugins) {
    const record = records.find((item) => item.manifestId === plugin.id)!;
    const current = store.get(record.id);
    if (current && current.enabled !== plugin.enabled) store.setEnabled(record.id, plugin.enabled);
  }
  const activeIds = new Set(records.map((record) => record.id));
  for (const record of previous) {
    const legacyId = record.manifest.metadata.legacyPluginId;
    if (typeof legacyId === "string" && !activeIds.has(record.id)) store.remove(record.id);
  }
  return store.list();
}
