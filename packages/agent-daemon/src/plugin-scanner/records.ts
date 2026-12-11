import { createHash } from "node:crypto";
import {
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  PluginManifestSchema,
  qualifyPluginId,
  slugifyPluginPart,
  type PluginCapability,
  type PluginKind,
  type PluginManifest,
  type PluginRecordView,
  type PluginRuntime,
  type PluginSourceKind
} from "@myagent/protocol-sdk/plugin-kernel";

export type ConflictKind = "skill" | "expert" | "tool" | "command" | "panel" | "model";

export interface CapabilityIdentity {
  kind: ConflictKind;
  name: string;
}

export interface FoundPlugin {
  record: PluginRecordView;
  capabilities: CapabilityIdentity[];
}

export interface RecordInput {
  logicalId: string;
  name: string;
  version?: string;
  description?: string;
  kinds: PluginKind[];
  provides?: PluginCapability[];
  runtime?: PluginRuntime;
  entry?: string;
  inject?: string[];
  source: {
    kind: PluginSourceKind;
    root?: string;
    manifestPath?: string;
    projectPath?: string;
    packageName?: string;
    sourceKey: string;
  };
  fingerprintMaterial: unknown;
  now: number;
  inferred?: boolean;
  metadata?: Record<string, unknown>;
  compatibility?: PluginRecordView["compatibility"];
  /** 仅允许清单声明字段；身份/来源字段由扫描器覆盖。 */
  manifestExtra?: Record<string, unknown>;
  capabilities?: CapabilityIdentity[];
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined && typeof child !== "function") output[key] = canonicalize(child);
    }
    return output;
  }
  return value;
}

export function fingerprintPlugin(material: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(material)))
    .digest("hex");
}

export function buildRecord(input: RecordInput): FoundPlugin {
  const logicalId = slugifyPluginPart(input.logicalId);
  const name = input.name.slice(0, 200) || logicalId;
  const version = (input.version || "0.0.0").slice(0, 80);
  const description = (input.description || "").slice(0, 4000);
  const manifestCandidate = {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id: logicalId,
    name,
    version,
    description,
    kinds: input.kinds,
    provides: input.provides ?? [],
    runtime: input.runtime ?? "declarative",
    ...(input.entry ? { entry: input.entry.slice(0, 1000) } : {}),
    inject: input.inject ?? [],
    inferred: input.inferred ?? true,
    permissions: [],
    metadata: input.metadata ?? {},
    ...input.manifestExtra
  };
  const manifest: PluginManifest = PluginManifestSchema.parse(manifestCandidate);
  const id = qualifyPluginId(input.source, logicalId);
  const fingerprint = fingerprintPlugin({
    id: logicalId,
    sourceKey: input.source.sourceKey,
    material: input.fingerprintMaterial
  });
  const record: PluginRecordView = {
    id,
    manifestId: logicalId,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    kinds: [...manifest.kinds],
    provides: [...manifest.provides],
    runtime: manifest.runtime,
    source: {
      ...input.source,
      sourceKey: input.source.sourceKey
    },
    status: "discovered",
    enabled: false,
    trusted: false,
    ...(input.source.projectPath ? { projectPath: input.source.projectPath } : {}),
    priority: 0,
    pinnedSkills: [],
    fingerprint,
    manifest,
    compatibility: input.compatibility ?? {
      status: "not-checked",
      supportedServices: [],
      missingServices: [],
      unsupportedApis: []
    },
    permissions: [],
    diagnostics: [],
    updatedAt: input.now
  };
  return {
    record,
    capabilities: input.capabilities ?? []
  };
}

export function skillCapabilities(name: string): CapabilityIdentity[] {
  return [{ kind: "skill", name }];
}

export function expertCapabilities(id: string): CapabilityIdentity[] {
  return [{ kind: "expert", name: id }];
}

export function toolCapabilities(name: string): CapabilityIdentity[] {
  return [{ kind: "tool", name }];
}

export function safeVersion(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
