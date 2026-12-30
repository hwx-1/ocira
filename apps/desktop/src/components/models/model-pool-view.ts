import {
  PROVIDER_PRESETS,
  isPlatformRoute,
  type EndpointStatusView,
  type ExplicitReasoningEffort,
  type LogicalModel,
  type ModelCapability,
  type ModelPoolSnapshot,
  type ModelPriceTier,
  type ProviderPreset,
  type TaskModelOption
} from "@myagent/protocol-sdk";
import { inferClientPlatform, isPendingModel, splitLegacyPlatformDisplay, stripPlatformPrefix, taskModelName } from "../../lib/task-models";

export type ModelGroupId = "platform" | "byok" | "local" | "official" | "plugin";

export type ModelHealthStatus =
  | "healthy"
  | "degraded"
  | "circuit_open"
  | "disabled"
  | "pending"
  | "hidden"
  | "unavailable";

export type ModelStatusFilter = "all" | "available" | "pending" | "issues";

export interface ModelCatalogFilters {
  query: string;
  status: ModelStatusFilter;
  visionOnly: boolean;
  showHidden: boolean;
}

export const DEFAULT_MODEL_FILTERS: ModelCatalogFilters = {
  query: "",
  status: "all",
  visionOnly: false,
  showHidden: false
};

export const MODEL_GROUP_ORDER: readonly ModelGroupId[] = ["platform", "byok", "local", "official", "plugin"];

export interface ModelCatalogItem {
  /** Stable UI selection key (endpointId, pending:<logicalId>, or logicalModelId) */
  key: string;
  /** Primary display title */
  name: string;
  /** Underlying model identifier shown in subtitle / code pill */
  modelId: string;
  logicalModelId?: string;
  endpointId?: string;
  group: ModelGroupId;
  source: "official" | "byok" | "local" | "platform";
  providerId?: string;
  /** 所属平台账号 ID（用于按平台归类） */
  platformAccountId?: string;
  /** 所属平台名称（组标题直接显示该名称，组内不再重复该前缀） */
  platformLabel?: string;
  /** 所属平台品牌图标 ID */
  platformIconId?: string;
  pending: boolean;
  hidden: boolean;
  enabled: boolean;
  available: boolean;
  status: ModelHealthStatus;
  unavailableReason?: string;
  description?: string;
  capabilities: ModelCapability[];
  contextWindow?: number;
  windowEstimated: boolean;
  priceTier?: ModelPriceTier;
  pricing?: { input_per_1k: number; output_per_1k: number };
  upstreamModelIds?: string[];
  reasoningEfforts?: ExplicitReasoningEffort[];
  fallbackIds: string[];
  taskModel?: TaskModelOption;
  logicalModel?: LogicalModel;
  endpoint?: EndpointStatusView;
  /** All physical endpoints belonging to the same logical model */
  relatedEndpoints: EndpointStatusView[];
  /** Action capability flags aligned with daemon ModelPoolGateway rules */
  canEdit: boolean;
  canActivate: boolean;
  canDelete: boolean;
  canUnimport: boolean;
  canToggle: boolean;
  canProbe: boolean;
  canResetCircuit: boolean;
  /** Canonical ID written into engineSettings.models.hiddenIds */
  visibilityId: string;
  /** Legacy / alias IDs cleared when showing again */
  visibilityLegacyIds: string[];
}

export interface ModelPoolStats {
  total: number;
  available: number;
  pending: number;
  issues: number;
  hidden: number;
  localImported: number;
  onlineChannels: number;
  issueChannels: number;
}

export interface PresetOption {
  id: string;
  label: string;
  iconId: string;
  providerType: "openai-compatible" | "anthropic" | "google";
  baseUrl: string;
  suggestedModels: string[];
  keyHint: string;
}

const PRESET_ICON_MAP: Record<string, string> = {
  deepseek: "deepseek",
  moonshot: "kimi-cli",
  dashscope: "qwen",
  zhipu: "glm",
  siliconflow: "siliconflow",
  openrouter: "openrouter",
  groq: "groq",
  openai: "codex",
  anthropic: "claude-code",
  google: "gemini-cli",
  ollama: "ollama",
  fluxlane: "fluxlane"
};

/** Personal / quick-add provider presets derived from protocol-sdk PROVIDER_PRESETS + FluxLane. */
export const QUICK_PROVIDER_PRESETS: PresetOption[] = [
  ...PROVIDER_PRESETS.filter(
    (p): p is ProviderPreset & { providerType: "openai-compatible" | "anthropic" | "google" } =>
      p.providerType === "openai-compatible" || p.providerType === "anthropic" || p.providerType === "google"
  ).map((p) => ({
    id: p.id,
    label: p.label,
    iconId: PRESET_ICON_MAP[p.id] ?? "byok",
    providerType: p.providerType,
    baseUrl: p.baseUrl ?? "https://api.openai.com/v1",
    suggestedModels: p.suggestedModels,
    keyHint: p.keyHint
  })),
  {
    id: "fluxlane",
    label: "FluxLane",
    iconId: "fluxlane",
    providerType: "openai-compatible",
    baseUrl: "https://run.fluxlane.ai/v1",
    suggestedModels: [],
    keyHint: "run.fluxlane.ai"
  }
];

function inferStatus(opts: {
  hidden: boolean;
  pending: boolean;
  enabled: boolean;
  available: boolean;
  endpoint?: EndpointStatusView;
}): ModelHealthStatus {
  if (opts.hidden) return "hidden";
  if (opts.pending) return "pending";
  if (!opts.enabled) return "disabled";
  if (opts.endpoint?.status === "circuit_open") return "circuit_open";
  if (opts.endpoint?.status === "degraded") return "degraded";
  if (!opts.available) return "unavailable";
  return "healthy";
}

/** Probing a synced catalog could charge the entire account. Require a deliberate per-model probe. */
export function canBatchProbe(ep: Pick<EndpointStatusView, "enabled" | "providerType" | "logicalModelId">) {
  return ep.enabled && ep.providerType !== "official-cloud" && !isPlatformRoute(ep.logicalModelId);
}

function endpointGroup(ep: EndpointStatusView, logical?: LogicalModel): ModelGroupId {
  if (isPlatformRoute(ep.logicalModelId)) return "platform";
  if (ep.providerType === "local-cli" || ep.logicalModelId.startsWith("local-")) return "local";
  if (ep.providerType === "official-cloud" || ep.official || logical?.official) return "official";
  return "byok";
}

function isHiddenItem(hiddenSet: ReadonlySet<string>, visibilityId: string, legacyIds: string[]): boolean {
  return hiddenSet.has(visibilityId) || legacyIds.some((id) => hiddenSet.has(id));
}

export function buildModelCatalog(input: {
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  snapshot?: ModelPoolSnapshot | null;
  hiddenIds?: readonly string[];
}): ModelCatalogItem[] {
  const logicalList = input.snapshot?.logicalModels ?? input.models;
  const endpointList = input.snapshot?.endpoints ?? [];
  const taskList = input.snapshot?.taskModels !== undefined ? input.snapshot.taskModels : input.taskModels;
  const hiddenSet = new Set(input.hiddenIds ?? []);

  const logicalById = new Map<string, LogicalModel>();
  for (const lm of logicalList) logicalById.set(lm.id, lm);

  const endpointById = new Map<string, EndpointStatusView>();
  const endpointsByLogical = new Map<string, EndpointStatusView[]>();
  for (const ep of endpointList) {
    endpointById.set(ep.endpointId, ep);
    const list = endpointsByLogical.get(ep.logicalModelId) ?? [];
    list.push(ep);
    endpointsByLogical.set(ep.logicalModelId, list);
  }

  const items: ModelCatalogItem[] = [];
  const seenEndpoints = new Set<string>();
  const seenLogicals = new Set<string>();

  if (taskList !== null) {
    for (const tm of taskList) {
      const pending = isPendingModel(tm);
      const logicalId = tm.logicalModelId ?? (pending ? tm.id.slice("pending:".length) : undefined);
      const logical = logicalId ? logicalById.get(logicalId) : undefined;
      const endpoint = pending ? undefined : endpointById.get(tm.id);
      if (endpoint) seenEndpoints.add(endpoint.endpointId);
      if (logicalId) seenLogicals.add(logicalId);

      const group: ModelGroupId = tm.providerId ? "plugin" : tm.source;
      const visibilityId = logicalId ?? tm.id;
      const visibilityLegacyIds = [...new Set([tm.id, `pending:${visibilityId}`].filter((id) => id !== visibilityId))];
      const hidden = isHiddenItem(hiddenSet, visibilityId, visibilityLegacyIds);
      const status = inferStatus({ hidden, pending, enabled: tm.enabled, available: tm.available, endpoint });
      const canToggle = !pending && !tm.providerId && group !== "official" && group !== "platform" && endpoint?.providerType !== "official-cloud";
      const windowDeclared = tm.personal ? tm.personal.contextWindow : logical?.contextWindow;
      const windowEstimated = Boolean(tm.personal && tm.personal.contextWindow === undefined);
      const legacyPlatform = group === "platform" && !tm.platformLabel && !endpoint?.platformLabel
        ? splitLegacyPlatformDisplay(tm.displayName).platform
        : undefined;
      const inferredPlatform =
        !tm.platformLabel && !endpoint?.platformLabel && group === "byok" && !tm.providerId
          ? inferClientPlatform(tm.personal?.baseUrl ?? endpoint?.baseUrl, tm.personal?.providerType ?? endpoint?.providerType)
          : undefined;
      const platformAccountId =
        tm.platformAccountId ?? endpoint?.platformAccountId ?? (inferredPlatform ? `inferred:${inferredPlatform.key}` : undefined);
      const platformLabel =
        tm.platformLabel ?? endpoint?.platformLabel ?? legacyPlatform ?? inferredPlatform?.label;
      const platformIconId =
        tm.platformIconId ?? endpoint?.platformIconId ?? inferredPlatform?.iconId;

      items.push({
        key: tm.id,
        name: stripPlatformPrefix(taskModelName(tm), platformLabel),
        modelId: tm.actualModelName,
        logicalModelId: logicalId,
        endpointId: endpoint?.endpointId ?? (pending || tm.providerId ? undefined : tm.id),
        group,
        source: tm.source,
        providerId: tm.providerId,
        platformAccountId,
        platformLabel,
        platformIconId,
        pending,
        hidden,
        enabled: tm.enabled,
        available: tm.available,
        status,
        unavailableReason: tm.unavailableReason,
        description: logical?.description,
        capabilities: tm.capabilities,
        contextWindow: windowDeclared,
        windowEstimated,
        priceTier: tm.priceTier ?? logical?.priceTier,
        pricing: tm.pricing,
        upstreamModelIds: tm.upstreamModelIds,
        reasoningEfforts: tm.reasoningEfforts,
        fallbackIds: logical?.fallbackIds ?? [],
        taskModel: tm,
        logicalModel: logical,
        endpoint,
        relatedEndpoints: logicalId ? (endpointsByLogical.get(logicalId) ?? []) : endpoint ? [endpoint] : [],
        canEdit: Boolean(tm.personal),
        canActivate: pending && Boolean(logicalId),
        canDelete: !pending && !tm.providerId && group === "byok" && Boolean(endpoint) && !endpoint?.official,
        canUnimport: !pending && group === "local" && Boolean(endpoint || logicalId),
        canToggle,
        canProbe: !pending && (Boolean(endpoint) || group === "platform") && tm.enabled,
        canResetCircuit: Boolean(endpoint && endpoint.status === "circuit_open" && canToggle),
        visibilityId,
        visibilityLegacyIds
      });
    }

    // Reconstruct hidden endpoints omitted from taskModels so users can unhide them in-place.
    for (const ep of endpointList) {
      if (seenEndpoints.has(ep.endpointId)) continue;
      const logical = logicalById.get(ep.logicalModelId);
      const visibilityId = ep.logicalModelId;
      const visibilityLegacyIds = [ep.endpointId, `pending:${ep.logicalModelId}`];
      if (!isHiddenItem(hiddenSet, visibilityId, visibilityLegacyIds)) continue;
      seenEndpoints.add(ep.endpointId);
      seenLogicals.add(ep.logicalModelId);

      const group = endpointGroup(ep, logical);
      const source: "official" | "byok" | "local" | "platform" = group === "plugin" ? "byok" : group;
      const canToggle = group !== "official" && group !== "platform" && ep.providerType !== "official-cloud";
      const legacyPlatform = group === "platform" && !ep.platformLabel && logical
        ? splitLegacyPlatformDisplay(logical.displayName).platform
        : undefined;
      const inferredPlatform =
        !ep.platformLabel && group === "byok" ? inferClientPlatform(ep.baseUrl, ep.providerType) : undefined;
      const platformAccountId = ep.platformAccountId ?? (inferredPlatform ? `inferred:${inferredPlatform.key}` : undefined);
      const platformLabel = ep.platformLabel ?? legacyPlatform ?? inferredPlatform?.label;
      const platformIconId = ep.platformIconId ?? inferredPlatform?.iconId;
      items.push({
        key: ep.endpointId,
        name: stripPlatformPrefix(logical?.displayName ?? ep.actualModelName, platformLabel),
        modelId: ep.actualModelName,
        logicalModelId: ep.logicalModelId,
        endpointId: ep.endpointId,
        group,
        source,
        platformAccountId,
        platformLabel,
        platformIconId,
        pending: false,
        hidden: true,
        enabled: ep.enabled,
        available: false,
        status: "hidden",
        description: logical?.description,
        capabilities: logical?.capabilities ?? [],
        contextWindow: logical?.contextWindow,
        windowEstimated: false,
        priceTier: logical?.priceTier,
        fallbackIds: logical?.fallbackIds ?? [],
        logicalModel: logical,
        endpoint: ep,
        relatedEndpoints: endpointsByLogical.get(ep.logicalModelId) ?? [ep],
        canEdit: false,
        canActivate: false,
        canDelete: group === "byok" && !ep.official,
        canUnimport: group === "local",
        canToggle,
        canProbe: ep.enabled,
        canResetCircuit: ep.status === "circuit_open" && canToggle,
        visibilityId,
        visibilityLegacyIds
      });
    }

    // Reconstruct hidden pending directory models.
    for (const lm of logicalList) {
      if (seenLogicals.has(lm.id)) continue;
      const visibilityLegacyIds = [`pending:${lm.id}`];
      if (!isHiddenItem(hiddenSet, lm.id, visibilityLegacyIds)) continue;
      seenLogicals.add(lm.id);
      const group: ModelGroupId = lm.official ? "official" : "byok";
      items.push({
        key: `pending:${lm.id}`,
        name: lm.displayName,
        modelId: lm.id,
        logicalModelId: lm.id,
        group,
        source: group === "official" ? "official" : "byok",
        pending: true,
        hidden: true,
        enabled: false,
        available: false,
        status: "hidden",
        description: lm.description,
        capabilities: lm.capabilities,
        contextWindow: lm.contextWindow,
        windowEstimated: false,
        priceTier: lm.priceTier,
        fallbackIds: lm.fallbackIds,
        logicalModel: lm,
        relatedEndpoints: endpointsByLogical.get(lm.id) ?? [],
        canEdit: false,
        canActivate: true,
        canDelete: false,
        canUnimport: false,
        canToggle: false,
        canProbe: false,
        canResetCircuit: false,
        visibilityId: lm.id,
        visibilityLegacyIds
      });
    }
  } else {
    // Legacy daemon fallback without taskModels
    for (const lm of logicalList) {
      const eps = endpointsByLogical.get(lm.id) ?? [];
      const primaryEp = eps.find((e) => e.enabled) ?? eps[0];
      const pending = eps.length === 0;
      const group: ModelGroupId = lm.official ? "official" : "byok";
      const hidden = isHiddenItem(hiddenSet, lm.id, [`pending:${lm.id}`]);
      const enabled = primaryEp ? primaryEp.enabled : false;
      const available = Boolean(primaryEp && primaryEp.enabled && primaryEp.status !== "circuit_open");
      items.push({
        key: lm.id,
        name: lm.displayName,
        modelId: primaryEp?.actualModelName ?? lm.id,
        logicalModelId: lm.id,
        endpointId: primaryEp?.endpointId,
        group,
        source: group === "official" ? "official" : "byok",
        pending,
        hidden,
        enabled,
        available,
        status: inferStatus({ hidden, pending, enabled, available, endpoint: primaryEp }),
        description: lm.description,
        capabilities: lm.capabilities,
        contextWindow: lm.contextWindow,
        windowEstimated: false,
        priceTier: lm.priceTier,
        fallbackIds: lm.fallbackIds,
        logicalModel: lm,
        endpoint: primaryEp,
        relatedEndpoints: eps,
        canEdit: false,
        canActivate: pending,
        canDelete: false,
        canUnimport: false,
        canToggle: false,
        canProbe: Boolean(primaryEp?.enabled),
        canResetCircuit: false,
        visibilityId: lm.id,
        visibilityLegacyIds: [`pending:${lm.id}`]
      });
    }
  }

  return items;
}

export function filterModelCatalog(items: readonly ModelCatalogItem[], filters: ModelCatalogFilters): ModelCatalogItem[] {
  const terms = filters.query.trim().normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((item) => {
    if (!filters.showHidden && item.hidden) return false;
    if (filters.visionOnly && !item.capabilities.includes("vision")) return false;
    if (filters.status === "available" && (item.hidden || item.pending || !item.available)) return false;
    if (filters.status === "pending" && !item.pending) return false;
    if (
      filters.status === "issues" &&
      !(item.status === "circuit_open" || item.status === "degraded" || item.status === "disabled" || item.status === "unavailable")
    ) {
      return false;
    }
    if (!terms.length) return true;
    const haystack = [
      item.name,
      item.modelId,
      item.logicalModelId,
      item.endpointId,
      item.description,
      item.providerId,
      item.platformLabel,
      item.endpoint?.providerType,
      item.endpoint?.baseUrl,
      ...(item.upstreamModelIds ?? [])
    ]
      .filter(Boolean)
      .join(" ")
      .normalize("NFKC")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export interface ModelCatalogGroup {
  id: string;
  group: ModelGroupId;
  label?: string;
  iconId?: string;
  items: ModelCatalogItem[];
}

export function groupModelCatalog(items: readonly ModelCatalogItem[]): ModelCatalogGroup[] {
  const rankOf = (group: ModelGroupId) => MODEL_GROUP_ORDER.indexOf(group);
  const buckets = new Map<string, ModelCatalogGroup>();

  for (const item of items) {
    let id: string;
    let label: string | undefined;
    let iconId: string | undefined;
    if (item.group === "platform" || (item.group === "byok" && item.platformLabel)) {
      label = item.platformLabel;
      id = item.platformAccountId
        ? `platform:${item.platformAccountId}`
        : label
          ? `platform:${item.group}:${label}`
          : `group:${item.group}`;
      iconId = item.platformIconId ?? (item.group === "platform" ? "cloud" : "byok");
    } else if (item.group === "local" && item.platformLabel) {
      label = item.platformLabel;
      id = item.platformAccountId ? `local:${item.platformAccountId}` : `local:${label}`;
      iconId = item.platformIconId ?? "lm-studio";
    } else if (item.group === "plugin" && item.providerId) {
      label = item.providerId;
      id = `plugin:${item.providerId}`;
      iconId = "byok";
    } else {
      id = `group:${item.group}`;
    }

    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = { id, group: item.group, label, iconId, items: [] };
      buckets.set(id, bucket);
    }
    bucket.items.push(item);
  }

  return Array.from(buckets.values()).sort((a, b) => rankOf(a.group) - rankOf(b.group));
}

export function computeModelPoolStats(
  items: readonly ModelCatalogItem[],
  endpoints: readonly EndpointStatusView[]
): ModelPoolStats {
  let available = 0;
  let pending = 0;
  let issues = 0;
  let hidden = 0;
  let localImported = 0;
  for (const item of items) {
    if (item.hidden) hidden += 1;
    else if (item.pending) pending += 1;
    else if (item.status === "circuit_open" || item.status === "degraded" || item.status === "unavailable") issues += 1;
    else if (item.available) available += 1;
    if (item.group === "local" && !item.pending) localImported += 1;
  }
  const onlineChannels = endpoints.filter((ep) => ep.enabled && ep.status === "healthy").length;
  const issueChannels = endpoints.filter((ep) => ep.enabled && ep.status !== "healthy").length;
  return {
    total: items.length,
    available,
    pending,
    issues,
    hidden,
    localImported,
    onlineChannels,
    issueChannels
  };
}

export function toggleHiddenId(hiddenIds: readonly string[], item: Pick<ModelCatalogItem, "visibilityId" | "visibilityLegacyIds">, visible: boolean): string[] {
  const toClear = new Set([item.visibilityId, ...item.visibilityLegacyIds]);
  const next = hiddenIds.filter((id) => !toClear.has(id));
  if (!visible) next.push(item.visibilityId);
  return next;
}

export function suggestPresetForModel(logicalModelId?: string, modelName?: string): PresetOption | undefined {
  const text = `${logicalModelId ?? ""} ${modelName ?? ""}`.toLowerCase();
  const find = (id: string) => QUICK_PROVIDER_PRESETS.find((p) => p.id === id);
  if (/deepseek/.test(text)) return find("deepseek");
  if (/claude|anthropic|sonnet|haiku|opus/.test(text)) return find("anthropic");
  if (/gpt|openai|codex|\bo[134]\b/.test(text)) return find("openai");
  if (/gemini|google/.test(text)) return find("google");
  if (/glm|zhipu/.test(text)) return find("zhipu");
  if (/kimi|moonshot/.test(text)) return find("moonshot");
  if (/qwen|dashscope|通义/.test(text)) return find("dashscope");
  if (/ollama/.test(text)) return find("ollama");
  if (/fluxlane/.test(text)) return find("fluxlane");
  return undefined;
}

export function formatContextWindow(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens)) return "—";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    const k = Math.round(tokens / 1000);
    return `${k}K`;
  }
  return String(tokens);
}

export function selectModelByOffset(orderedKeys: readonly string[], currentKey: string, key: string): string | null {
  if (!orderedKeys.length) return null;
  const idx = orderedKeys.indexOf(currentKey);
  if (key === "Home") return orderedKeys[0] ?? null;
  if (key === "End") return orderedKeys[orderedKeys.length - 1] ?? null;
  if (key === "ArrowDown") {
    const next = idx < 0 ? 0 : (idx + 1) % orderedKeys.length;
    return orderedKeys[next] ?? null;
  }
  if (key === "ArrowUp") {
    const next = idx < 0 ? orderedKeys.length - 1 : (idx - 1 + orderedKeys.length) % orderedKeys.length;
    return orderedKeys[next] ?? null;
  }
  return null;
}
