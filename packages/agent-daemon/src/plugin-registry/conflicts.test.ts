import { describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { detectPluginConflicts, selectPreferredPlugin } from "./conflicts.js";

function item(id: string, sourceKind: "user-agents" | "project-agents", priority: number, enabled = true): PluginRecordView {
  return {
    id,
    manifestId: "same-skill",
    name: "same-skill",
    version: "1.0.0",
    description: "",
    kinds: ["skill"],
    provides: ["skills"],
    runtime: "declarative",
    source: { kind: sourceKind, sourceKey: id },
    status: enabled ? "enabled" : "disabled",
    enabled,
    trusted: true,
    priority,
    pinnedSkills: [],
    fingerprint: id,
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: "same-skill",
      name: "same-skill",
      version: "1.0.0",
      description: "",
      kinds: ["skill"],
      provides: ["skills"],
      runtime: "declarative",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: true,
      metadata: { skillName: "same-skill" }
    },
    compatibility: { status: "not-checked", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [],
    diagnostics: [],
    updatedAt: 1
  };
}

describe("来源冲突解析", () => {
  it("同名来源分别保留，同优先级不静默覆盖，调整优先级后选择改变", () => {
    const global = item("global-id", "user-agents", 0);
    const project = item("project-id", "project-agents", 0);
    const conflicts = detectPluginConflicts([global, project]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].pluginIds).toHaveLength(2);
    expect(conflicts[0].resolution).toBe("source-qualified");

    const preferred = detectPluginConflicts([{ ...global, priority: 20 }, project]);
    expect(preferred[0].resolution).toBe("priority");
    expect(preferred[0].selectedPluginId).toBe("global-id");
    expect(selectPreferredPlugin([{ ...global, priority: 20 }, project], "skill", "same-skill")?.id).toBe("global-id");
  });

  it("停用来源不参与首选，但仍显示在冲突来源列表中", () => {
    const disabled = item("disabled", "user-agents", 100, false);
    const enabled = item("enabled", "project-agents", 0, true);
    const conflicts = detectPluginConflicts([disabled, enabled]);
    expect(conflicts[0].pluginIds).toContain("disabled");
    expect(selectPreferredPlugin([disabled, enabled], "skill", "same-skill")?.id).toBe("enabled");
  });
});
