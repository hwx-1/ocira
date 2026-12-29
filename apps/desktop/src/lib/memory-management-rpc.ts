import {
  MemoryConflictPreviewSchema, MemoryClearPreviewSchema, MemoryDeleteResultSchema,
  MemoryIndexStatusSchema, MemoryPolicyViewSchema, MemoryRebuildIndexResultSchema,
  MemorySavedSchema, MemoryManagedRecordSchema, MemoryPageSchema,
  MemoryUsageClearResultSchema, MemoryUsageResultSchema,
  type MemoryCategory, type MemoryPage, type MemoryList, type MemoryIndexStatus,
  type MemoryRebuildIndexResult, type MemoryUsageQuery, type MemoryUsageResult,
  type MemoryClearPreview, type MemoryCreate, type MemoryPolicyView
} from "@myagent/protocol-sdk";
import { daemonRpc } from "./daemon-rpc";
import { isMemoryMethodUnsupported } from "./memory-review-rpc";
import type { ManagedMemory, MemoryPatch } from "./memory-manager";
import { t } from "./i18n";

function unconfirmed(): never {
  throw new Error(t("memory.unconfirmed"));
}

// A failed or malformed policy response must never downgrade a write to V1.
// Legacy is negotiated only on an explicit method-not-found reply.
export async function loadManagedMemories() {
  let policy: MemoryPolicyView | undefined;
  try {
    policy = MemoryPolicyViewSchema.parse(await daemonRpc.request("memory.v2.policy", { op: "get" }));
  } catch (error) {
    if (!isMemoryMethodUnsupported(error)) throw error;
  }
  // Connecting the workspace should not transfer the whole archive. A
  // fresh, empty array also invalidates open page readers on memory.updated.
  if (policy?.paging) return { policy, list: [] as ManagedMemory[] };
  const list = await daemonRpc.request<ManagedMemory[]>("memory.list", policy && { sessionId: policy.sessionId });
  if (!Array.isArray(list) || list.some(row => !row || typeof row.id !== "string" || typeof row.content !== "string"
    || !Number.isSafeInteger(row.updatedAt) || !["global", "bot", "project"].includes(row.scope))) unconfirmed();
  return { policy, list };
}

function mutation(policy: MemoryPolicyView) {
  return { sessionId: policy.sessionId, requestId: crypto.randomUUID() };
}

export async function createManagedMemory(policy: MemoryPolicyView | undefined, content: string, scope: ManagedMemory["scope"],
  projectPath?: string, botId?: string, options?: { confirmedGlobal?: boolean; validUntil?: number | null; category?: MemoryCategory; importance?: number }) {
  if (scope === "global" && !options?.confirmedGlobal) throw new Error(t("memory.globalConfirm"));
  if (!policy) {
    if (options?.validUntil != null) unconfirmed();
    const entry = await daemonRpc.request<ManagedMemory>("memory.add", { content, scope, projectPath, botId });
    if (!entry?.id || entry.content !== content || entry.scope !== scope
      || (scope === "bot" && entry.botId !== botId) || (scope === "project" && entry.projectPath !== projectPath)) unconfirmed();
    return;
  }
  const target: MemoryCreate["scope"] = scope === "global" ? { kind: scope, confirmCrossProject: true }
    : scope === "project" ? { kind: scope, projectPath: projectPath ?? unconfirmed() }
      : { kind: scope, botId: botId ?? unconfirmed() };
  const result = await daemonRpc.request("memory.v2.create", {
    ...mutation(policy),
    scope: target,
    content,
    validUntil: options?.validUntil,
    ...(options?.category && options.category !== "general" ? { category: options.category } : {}),
    ...(options?.importance !== undefined ? { importance: options.importance } : {})
  });
  if (!MemorySavedSchema.safeParse(result).success) unconfirmed();
}

export async function updateManagedMemory(policy: MemoryPolicyView | undefined, id: string, patch: MemoryPatch, expectedRevision: number) {
  if (!policy) {
    if ("status" in patch || "validUntil" in patch || "category" in patch || "importance" in patch) unconfirmed();
    const result = await daemonRpc.request<{ updated: boolean }>("memory.update", { id, ...patch });
    if (result?.updated !== true) unconfirmed();
    return;
  }
  const method = "status" in patch ? "memory.v2.setStatus" : "memory.v2.update";
  const result = MemorySavedSchema.safeParse(await daemonRpc.request(method, {
    ...mutation(policy), id, expectedRevision, ...patch
  }));
  if (!result.success || result.data.id !== id || result.data.revision < expectedRevision) unconfirmed();
}

export async function removeManagedMemory(policy: MemoryPolicyView | undefined, id: string, expectedRevision: number) {
  if (!policy) {
    const result = await daemonRpc.request<{ deleted: boolean }>("memory.delete", { id });
    if (result?.deleted !== true) unconfirmed();
    return;
  }
  const result = await daemonRpc.request("memory.v2.delete", { ...mutation(policy), id, expectedRevision });
  if (!MemoryDeleteResultSchema.safeParse(result).success) unconfirmed();
}

export async function previewManagedClear(policy: MemoryPolicyView, projectPath?: string): Promise<MemoryClearPreview> {
  return MemoryClearPreviewSchema.parse(await daemonRpc.request("memory.v2.clear", {
    action: "preview", sessionId: policy.sessionId, projectPath
  }));
}

export async function clearManagedMemories(policy: MemoryPolicyView, expectedRevision: string, projectPath?: string) {
  const result = await daemonRpc.request("memory.v2.clear", {
    ...mutation(policy), action: "confirm", expectedRevision, projectPath
  });
  if (!MemoryDeleteResultSchema.safeParse(result).success) unconfirmed();
}

export async function previewConflict(policy: MemoryPolicyView, target: ManagedMemory) {
  const preview = MemoryConflictPreviewSchema.parse(await daemonRpc.request("memory.v2.resolveConflict", {
    action: "preview", sessionId: policy.sessionId, id: target.id, expectedRevision: target.updatedAt
  }));
  const ids = new Set(preview.alternatives.map(row => row.id));
  if (ids.has(target.id) || ids.size !== preview.alternatives.length) unconfirmed();
  return preview;
}

export async function keepMemory(policy: MemoryPolicyView, target: ManagedMemory, expectedGroupRevision: string) {
  const result = MemorySavedSchema.parse(await daemonRpc.request("memory.v2.resolveConflict", {
    ...mutation(policy), action: "keep", id: target.id, expectedRevision: target.updatedAt, expectedGroupRevision
  }));
  if (result.id !== target.id || result.revision <= target.updatedAt) unconfirmed();
}

export type BrowseFilter = Omit<MemoryList, "sessionId" | "after" | "limit"> & { query?: string };
export async function readMemoryPage(sessionId: string, filters: BrowseFilter, previous?: MemoryPage): Promise<MemoryPage> {
  const { query, ...filter } = filters;
  const request: MemoryList = { sessionId, ...filter, limit: 30, ...(previous?.next && { after: previous.next }) };
  const response = query?.trim()
    ? await daemonRpc.request("memory.v2.search", { ...request, query: query.trim() })
    : await daemonRpc.request("memory.v2.list", request);
  const page = MemoryPageSchema.parse(response);
  const last = page.records.at(-1);
  if (page.matches > page.total || page.conflicts > page.total ||
      (page.next && (last?.id !== page.next.id || last.updatedAt !== page.next.revision))) unconfirmed();
  const records = previous ? [...previous.records, ...page.records] : page.records;
  if (records.length > page.matches || new Set(records.map(row => row.id)).size !== records.length
      || Boolean(page.next) !== (records.length < page.matches)
      || (previous && (!previous.next || previous.total !== page.total || previous.matches !== page.matches))) {
    throw new Error(t("memory.pageChanged"));
  }
  return { ...page, records };
}

export async function readMemoryReference(sessionId: string, projectPath: string, target: { id: string; updatedAt: number }) {
  const row = MemoryManagedRecordSchema.parse(await daemonRpc.request("memory.v2.get", {
    sessionId, id: target.id, revision: target.updatedAt
  }));
  if (row.id !== target.id || row.updatedAt !== target.updatedAt || row.scope !== "project" || row.projectPath !== projectPath) {
    unconfirmed();
  }
  return row;
}

export async function loadMemoryUsage(
  sessionId: string,
  filter: Omit<MemoryUsageQuery, "sessionId"> = {}
): Promise<MemoryUsageResult> {
  return MemoryUsageResultSchema.parse(await daemonRpc.request("memory.v2.usage", { sessionId, ...filter }));
}

export async function clearMemoryUsageLog(
  policy: MemoryPolicyView,
  target?: { threadKind: "chat" | "task"; threadId: string }
): Promise<{ cleared: number }> {
  return MemoryUsageClearResultSchema.parse(await daemonRpc.request("memory.v2.usageClear", {
    ...mutation(policy),
    ...(target ? { threadKind: target.threadKind, threadId: target.threadId } : {})
  }));
}

export async function loadMemoryIndexStatus(sessionId: string): Promise<MemoryIndexStatus> {
  return MemoryIndexStatusSchema.parse(await daemonRpc.request("memory.v2.indexStatus", { sessionId }));
}

export async function rebuildMemoryIndex(
  policy: MemoryPolicyView,
  includeVectors = false
): Promise<MemoryRebuildIndexResult> {
  return MemoryRebuildIndexResultSchema.parse(await daemonRpc.request("memory.v2.rebuildIndex", {
    ...mutation(policy),
    includeVectors
  }));
}
