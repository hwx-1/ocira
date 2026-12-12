import type { PluginConflict, PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";

export type ConflictKind = PluginConflict["kind"];

function logicalNames(record: PluginRecordView, kind: ConflictKind): string[] {
  const metadata = record.manifest.metadata as Record<string, unknown>;
  if (kind === "skill" && record.manifest.kinds.includes("skill")) {
    return [String(metadata.skillName ?? record.name)];
  }
  if (kind === "expert" && record.manifest.kinds.includes("expert-pack")) {
    const ids = Array.isArray(metadata.expertIds) ? metadata.expertIds : [];
    return ids.map(String);
  }
  if (kind === "tool") {
    const tools = Array.isArray(metadata.toolNames) ? metadata.toolNames : [];
    return tools.map(String);
  }
  if (kind === "model" && record.manifest.kinds.includes("model-provider")) {
    const models = Array.isArray(metadata.modelIds) ? metadata.modelIds : [];
    return models.map(String);
  }
  return [];
}

function comparePreference(a: PluginRecordView, b: PluginRecordView): number {
  return b.priority - a.priority
    || Number(a.enabled) - Number(b.enabled)
    || a.source.kind.localeCompare(b.source.kind)
    || a.id.localeCompare(b.id);
}

/**
 * 同名只产生“冲突提示 + 首选项”，不会删除文件或合并来源。
 * 工具调用始终可以使用来源限定 ID；同优先级时 resolution=source-qualified。
 */
export function detectPluginConflicts(records: PluginRecordView[]): PluginConflict[] {
  const groups = new Map<string, { kind: ConflictKind; name: string; records: PluginRecordView[] }>();
  const kinds: ConflictKind[] = ["skill", "expert", "tool", "model"];
  for (const record of records) {
    for (const kind of kinds) {
      for (const name of logicalNames(record, kind)) {
        const key = `${kind}:${name}`;
        const group = groups.get(key) ?? { kind, name, records: [] };
        group.records.push(record);
        groups.set(key, group);
      }
    }
  }

  const conflicts: PluginConflict[] = [];
  for (const [key, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const unique = [...new Map(group.records.map((r) => [r.id, r])).values()];
    if (unique.length < 2) continue;
    const sorted = [...unique].sort(comparePreference);
    const [first, second] = sorted;
    const resolution = first.priority !== second.priority ? "priority" : "source-qualified";
    conflicts.push({
      key,
      kind: group.kind,
      pluginIds: sorted.map((r) => r.id),
      selectedPluginId: first.id,
      resolution,
      message: resolution === "priority"
        ? `${group.kind} "${group.name}" 存在多个来源，当前按优先级选择 ${first.name}`
        : `${group.kind} "${group.name}" 存在多个同优先级来源；保留来源限定 ID，不静默覆盖`
    });
  }
  return conflicts;
}

/** 返回某逻辑能力在当前优先级下应使用的插件；停用/不受信项不参与。 */
export function selectPreferredPlugin(
  records: PluginRecordView[],
  kind: ConflictKind,
  logicalName: string
): PluginRecordView | undefined {
  return records
    .filter((record) => record.enabled && logicalNames(record, kind).includes(logicalName))
    .sort(comparePreference)[0];
}
