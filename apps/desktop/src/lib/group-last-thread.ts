import type { GroupThreadInfo } from "./workspace-types";

export interface StoredLastThread {
  threadId: string;
  updatedAt: number;
}

export type LastThreadMap = Record<string, StoredLastThread>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const STORAGE_KEY_BASE = "ocira.groupChat.lastThread.v1";
const memoryFallback = new Map<string, LastThreadMap>();

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : (localStorage as StorageLike);
  } catch {
    return null;
  }
}

export function lastThreadStorageKey(accountKey?: string | null): string {
  const scope = (accountKey ?? "").trim();
  return scope ? `${STORAGE_KEY_BASE}:${scope}` : STORAGE_KEY_BASE;
}

function sanitizeMap(raw: unknown): LastThreadMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: LastThreadMap = {};
  for (const [groupId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!groupId || !entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<StoredLastThread>;
    if (typeof candidate.threadId === "string" && candidate.threadId) {
      result[groupId] = {
        threadId: candidate.threadId,
        updatedAt: typeof candidate.updatedAt === "number" && Number.isFinite(candidate.updatedAt) ? candidate.updatedAt : 0
      };
    }
  }
  return result;
}

export function loadLastThreadMap(
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): LastThreadMap {
  const key = lastThreadStorageKey(accountKey);
  if (!storage) return { ...(memoryFallback.get(key) ?? {}) };
  try {
    const raw = storage.getItem(key);
    if (!raw) return {};
    return sanitizeMap(JSON.parse(raw));
  } catch {
    return { ...(memoryFallback.get(key) ?? {}) };
  }
}

function persistMap(key: string, next: LastThreadMap, storage: StorageLike | null): void {
  memoryFallback.set(key, next);
  if (!storage) return;
  try {
    if (Object.keys(next).length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(next));
  } catch {
    /* Storage unavailable; keep in-memory fallback. */
  }
}

export function getLastThreadId(
  groupId: string,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): string | null {
  if (!groupId) return null;
  const map = loadLastThreadMap(accountKey, storage);
  return map[groupId]?.threadId ?? null;
}

export function saveLastThreadId(
  groupId: string,
  threadId: string,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage(),
  now = Date.now()
): void {
  if (!groupId || !threadId) return;
  const key = lastThreadStorageKey(accountKey);
  const current = loadLastThreadMap(accountKey, storage);
  persistMap(key, { ...current, [groupId]: { threadId, updatedAt: now } }, storage);
}

export function clearLastThreadForGroup(
  groupId: string,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!groupId) return;
  const key = lastThreadStorageKey(accountKey);
  const current = loadLastThreadMap(accountKey, storage);
  if (!(groupId in current)) return;
  const next = { ...current };
  delete next[groupId];
  persistMap(key, next, storage);
}

export function clearLastThreadIfMatches(
  groupId: string,
  threadId: string,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!groupId || !threadId) return;
  const key = lastThreadStorageKey(accountKey);
  const current = loadLastThreadMap(accountKey, storage);
  if (current[groupId]?.threadId !== threadId) return;
  const next = { ...current };
  delete next[groupId];
  persistMap(key, next, storage);
}

/** Sort all threads by most recent activity (`lastMessageAt ?? updatedAt`), without pinning default thread (Q2 / D-10). */
export function sortGroupThreads<T extends Pick<GroupThreadInfo, "id" | "lastMessageAt" | "updatedAt" | "createdAt">>(
  threads: readonly T[]
): T[] {
  return [...threads].sort((a, b) => {
    const aTime = a.lastMessageAt ?? a.updatedAt;
    const bTime = b.lastMessageAt ?? b.updatedAt;
    if (bTime !== aTime) return bTime - aTime;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return b.createdAt - a.createdAt;
  });
}

/**
 * Resolve which thread to open when entering a group or recovering after deletion (N6 / AC-08):
 * 1. Remembered thread ID if it still exists
 * 2. Most recently active thread (`lastMessageAt ?? updatedAt`)
 * 3. Default thread
 */
export function resolveGroupThreadIdForEntry(
  threads: readonly GroupThreadInfo[],
  rememberedThreadId?: string | null,
  fallbackDefaultThreadId?: string | null
): string | null {
  if (rememberedThreadId && threads.some((t) => t.id === rememberedThreadId)) {
    return rememberedThreadId;
  }
  const sorted = sortGroupThreads(threads);
  if (sorted.length > 0) return sorted[0]!.id;
  return threads.find((t) => t.isDefault)?.id ?? fallbackDefaultThreadId ?? null;
}

export function resetLastThreadMemoryForTest(): void {
  memoryFallback.clear();
}
