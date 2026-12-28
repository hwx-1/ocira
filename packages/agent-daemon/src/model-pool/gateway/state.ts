import type { CoreMessage, LanguageModelV1 } from "ai";
import { ContextSummaryCache } from "../../context/summary-cache.js";
import type { LogicalModel, OfficialModelEntry, ReasoningEffort } from "@myagent/protocol-sdk";
import type { ProviderEndpoint } from "./types.js";

/** Per-gateway state. Never share session identities or model adapters between pools. */
export class ModelPoolState {
  logicalModels = new Map<string, LogicalModel>();
  endpoints: ProviderEndpoint[] = [];
  rrCounter = 0;
  cloudModels = new Map<string, OfficialModelEntry>();
  cloudRefresh?: Promise<void>;
  cloudRefreshAfter = 0;
  cloudOwner?: string;
  readonly summaries = new ContextSummaryCache();
  readonly contextIds = new WeakMap<object, string>();
  // A node owns one message array across SDK steps. Reuse its adapter so the next
  // request can restore protocol-specific call metadata, never across nodes.
  readonly stepModels = new WeakMap<CoreMessage[], { endpointId: string; effort?: ReasoningEffort; model: LanguageModelV1 }>();
}
