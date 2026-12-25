import {
  buildLocalModelIds,
  ImportLocalAgentInputSchema,
  UnimportLocalAgentInputSchema,
  type LocalCliKind,
  type ModelPoolSnapshot
} from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { validateAntigravityModel, type ImportedEndpointRef } from "../local-agents.js";
import type { ModelPoolState } from "./state.js";
import { createLogicalModel, addAndPersistEndpoint, getSnapshot } from "./catalog.js";

/** 返回所有由本机 AI 应用/编辑器导入的通道引用，供 local.scanAgents 标记已导入状态 */
export function getImportedLocalEndpoints(pool: ModelPoolState): ImportedEndpointRef[] {
  return pool.endpoints
    .filter((ep) => ep.providerType === "local-cli" || Boolean(ep.extraConfig?.localAppKind) || ep.logicalModelId.startsWith("local-"))
    .map((ep) => ({
      endpointId: ep.endpointId,
      logicalModelId: ep.logicalModelId,
      providerType: ep.providerType,
      actualModelName: ep.actualModelName,
      baseUrl: ep.baseUrl,
      cliKind: ep.extraConfig?.cliKind,
      localAppKind: ep.extraConfig?.localAppKind
    }));
}

/** Orca 式一键接入：把本机已安装的 AI CLI 或本地模型服务（Ollama / LM Studio / OpenClaw 等）注册为逻辑模型 + 通道 */
export async function importLocalAgent(pool: ModelPoolState, rawInput: unknown): Promise<ModelPoolSnapshot> {
  const parsed = ImportLocalAgentInputSchema.parse(rawInput);
  const mode = parsed.importMode ?? (parsed.baseUrl?.trim() ? "openai-local" : "local-cli");
  const appMeta: Record<string, { label: string; contextWindow: number }> = {
    "claude-code": { label: "Claude Code", contextWindow: 200_000 },
    codex: { label: "Codex", contextWindow: 200_000 },
    "gemini-cli": { label: "Gemini CLI", contextWindow: 1_000_000 },
    openclaw: { label: "OpenClaw", contextWindow: 200_000 },
    opencode: { label: "OpenCode", contextWindow: 200_000 },
    "kimi-cli": { label: "Kimi CLI", contextWindow: 128_000 },
    antigravity: { label: "Antigravity", contextWindow: 1_000_000 },
    ollama: { label: "Ollama", contextWindow: 128_000 },
    "lm-studio": { label: "LM Studio", contextWindow: 128_000 }
  };
  const meta = appMeta[parsed.kind] ?? { label: parsed.kind, contextWindow: 128_000 };
  const { logicalModelId, endpointId, actualModelName } = buildLocalModelIds(parsed.kind, parsed.model);
  if (mode === "local-cli" && parsed.kind === "antigravity" && actualModelName !== "default") {
    await validateAntigravityModel(parsed.binPath!.trim(), actualModelName);
  }
  // 长 ID 截断或不同分隔符可能产生相同的逻辑 ID，不能覆盖其他 Bot 绑定的型号。
  const existing = pool.endpoints.find((ep) => ep.endpointId === endpointId);
  if (existing && existing.actualModelName !== actualModelName) {
    throw new Error("本机模型 ID 与已导入的其他型号冲突，请检查模型池");
  }
  const displayName =
    parsed.displayName?.trim() ||
    (actualModelName === "default" ? `${meta.label}（本机默认）` : `${meta.label} · ${actualModelName}`);

  if (!pool.logicalModels.has(logicalModelId)) {
    createLogicalModel(pool, {
      id: logicalModelId,
      displayName: displayName.slice(0, 128),
      capabilities: ["reasoning", "coding", "fast", "tool_use"],
      contextWindow: meta.contextWindow,
      fallbackIds: []
    });
  }

  if (mode === "openai-local") {
    return addAndPersistEndpoint(pool, {
      endpointId,
      logicalModelId,
      providerType: "openai-compatible",
      baseUrl: parsed.baseUrl!.trim(),
      actualModelName,
      apiKey: parsed.apiKey?.trim() || "local",
      weight: 10,
      extraConfig: { localAppKind: parsed.kind }
    });
  }

  return addAndPersistEndpoint(pool, {
    endpointId,
    logicalModelId,
    providerType: "local-cli",
    actualModelName,
    apiKey: "",
    weight: 10,
    extraConfig: {
      cliKind: parsed.kind as LocalCliKind,
      cliPath: parsed.binPath!.trim(),
      localAppKind: parsed.kind
    }
  });
}

/** Orca 式取消导入：移除本机 AI 应用导入的通道与对应本地逻辑模型 */
export function unimportLocalAgent(pool: ModelPoolState, rawInput: unknown): ModelPoolSnapshot {
  const parsed = UnimportLocalAgentInputSchema.parse(rawInput);
  const targets = pool.endpoints.filter(
    (ep) =>
      (parsed.endpointId && ep.endpointId === parsed.endpointId) ||
      (parsed.logicalModelId && ep.logicalModelId === parsed.logicalModelId)
  );
  const affectedLogicalIds = new Set<string>();
  if (parsed.logicalModelId) affectedLogicalIds.add(parsed.logicalModelId);
  for (const ep of targets) {
    affectedLogicalIds.add(ep.logicalModelId);
    pool.endpoints = pool.endpoints.filter((e) => e.endpointId !== ep.endpointId);
    daemonDb.deleteEndpoint(ep.endpointId);
  }
  for (const lid of affectedLogicalIds) {
    const model = pool.logicalModels.get(lid);
    const hasRemaining = pool.endpoints.some((e) => e.logicalModelId === lid);
    if (model && !model.builtIn && !model.official && !hasRemaining && lid.startsWith("local-")) {
      pool.logicalModels.delete(lid);
      daemonDb.deleteLogicalModel(lid);
    }
  }
  return getSnapshot(pool);
}
