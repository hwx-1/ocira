import type { LogicalModel, ModelPoolSnapshot, ReasoningEffort, TaskModelChoice } from "@myagent/protocol-sdk";
import type { ImportedEndpointRef } from "./local-agents.js";
import type { ProviderEndpoint, StreamWithFallbackParams } from "./gateway/types.js";
import { cloudSession } from "../system/cloud-session.js";
import { PlatformConnection, type PlatformStoreAdapter } from "./gateway/platform.js";
import { ModelPoolState } from "./gateway/state.js";
import { supportsChatTools, resolveSelectionContextWindow, selectBotModel, selectTaskModel } from "./gateway/model-options.js";
import { addPersonalModel, updatePersonalModel } from "./gateway/personal-models.js";
import { bootstrapDefaultPool } from "./gateway/bootstrap.js";
import {
  registerLogicalModel,
  createLogicalModel,
  deleteLogicalModel,
  registerEndpoint,
  addAndPersistEndpoint,
  toggleEndpoint,
  deleteEndpoint,
  getSnapshot
} from "./gateway/catalog.js";
import { syncOfficialModels, syncCloudModels } from "./gateway/cloud-catalog.js";
import { getImportedLocalEndpoints, importLocalAgent, unimportLocalAgent } from "./gateway/local-import.js";
import { probeEndpoint, fetchRemoteModels } from "./gateway/endpoint-probe.js";
import { generateStructuredWithFallback } from "./gateway/structured-generation.js";
import { generateWithFallback } from "./gateway/text-generation.js";
import { streamWithFallback } from "./gateway/stream.js";

export { modelSafeToolName, sanitizeModelToolNames } from "./tool-names.js";
export type { ProviderEndpoint, ProviderRouteEndpoint } from "./gateway/types.js";

/** Stable API for the daemon. Catalog, route selection and model transports share only this pool’s state. */
export class ModelPoolGateway {
  private readonly state = new ModelPoolState();
  readonly platform: PlatformConnection;

  constructor(platformStore?: PlatformStoreAdapter) {
    this.platform = new PlatformConnection(this.state, () => {
      const { cloudUrl, userId, state } = cloudSession.status();
      if (state === "expired") return { kind: "expired" };
      return userId ? { kind: "active", key: JSON.stringify([cloudUrl, userId]) } : { kind: "signed-out" };
    }, platformStore);
    bootstrapDefaultPool(this.state);
  }

  clearContextSummaries() { this.state.summaries.clear(); }

  syncOfficialModels() {
    return syncOfficialModels(this.state);
  }

  supportsChatTools(selection?: { endpointId?: string; preferredModelId?: string; logicalModelId?: string }): boolean {
    return supportsChatTools(this.state, selection);
  }

  resolveContextWindow(selection?: { endpointId?: string; preferredModelId?: string; logicalModelId?: string }): number | undefined {
    return resolveSelectionContextWindow(this.state, selection);
  }

  selectBotModel(preferredModelId?: string | null, effort?: ReasoningEffort) {
    return selectBotModel(this.state, preferredModelId, effort);
  }

  selectTaskModel(choice: TaskModelChoice, hasImages: boolean) {
    return selectTaskModel(this.state, () => this.syncOfficialModels(), choice, hasImages);
  }

  addPersonalModel(rawInput: unknown): Promise<ModelPoolSnapshot> {
    return addPersonalModel(this.state, rawInput);
  }

  updatePersonalModel(rawInput: unknown): Promise<ModelPoolSnapshot> {
    return updatePersonalModel(this.state, rawInput);
  }

  registerLogicalModel(model: LogicalModel) {
    return registerLogicalModel(this.state, model);
  }

  createLogicalModel(rawInput: unknown): ModelPoolSnapshot {
    return createLogicalModel(this.state, rawInput);
  }

  deleteLogicalModel(logicalModelId: string): ModelPoolSnapshot {
    return deleteLogicalModel(this.state, logicalModelId);
  }

  registerEndpoint(ep: ProviderEndpoint) {
    return registerEndpoint(this.state, ep);
  }

  syncCloudModels(): Promise<ModelPoolSnapshot> {
    return syncCloudModels(this.state);
  }

  addAndPersistEndpoint(rawInput: unknown) {
    return addAndPersistEndpoint(this.state, rawInput);
  }

  getImportedLocalEndpoints(): ImportedEndpointRef[] {
    return getImportedLocalEndpoints(this.state);
  }

  importLocalAgent(rawInput: unknown): Promise<ModelPoolSnapshot> {
    return importLocalAgent(this.state, rawInput);
  }

  unimportLocalAgent(rawInput: unknown): ModelPoolSnapshot {
    return unimportLocalAgent(this.state, rawInput);
  }

  toggleEndpoint(endpointId: string, enabled: boolean) {
    return toggleEndpoint(this.state, endpointId, enabled);
  }

  deleteEndpoint(endpointId: string) {
    return deleteEndpoint(this.state, endpointId);
  }

  probeEndpoint(endpointId: string): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    return probeEndpoint(this.state, endpointId);
  }

  fetchRemoteModels(input: Parameters<typeof fetchRemoteModels>[0]) {
    return fetchRemoteModels(input);
  }

  getSnapshot(): ModelPoolSnapshot {
    this.platform.checkOwner();
    return getSnapshot(this.state);
  }

  generateStructuredWithFallback<T>(params: Parameters<typeof generateStructuredWithFallback<T>>[1]) {
    return generateStructuredWithFallback(this.state, params);
  }

  generateWithFallback(params: Parameters<typeof generateWithFallback>[1]): ReturnType<typeof generateWithFallback> {
    return generateWithFallback(this.state, params);
  }

  streamWithFallback(params: StreamWithFallbackParams) {
    return streamWithFallback(this.state, params);
  }
}

export const modelPool = new ModelPoolGateway();
