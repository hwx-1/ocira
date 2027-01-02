import type { GroupThreadInfo } from "./workspace-types";
import type { StorageLike } from "./group-last-thread";

export interface ReadCursor {
  lastMessageAt: number;
  messageCount: number;
  readAt: number;
}

export type ReadCursorMap = Record<string, Record<string, ReadCursor>>;

export interface ThreadLiveStats {
  lastMessageAt: number;
  messageCount: number;
}

const STORAGE_KEY_BASE = "ocira.groupChat.read.v1";
const memoryFallback = new Map<string, ReadCursorMap>();

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : (localStorage as StorageLike);
  } catch {
    return null;
  }
}

export function readCursorStorageKey(accountKey?: string | null): string {
  const scope = (accountKey ?? "").trim();
  return scope ? `${STORAGE_KEY_BASE}:${scope}` : STORAGE_KEY_BASE;
}

function sanitizeCursor(raw: unknown): ReadCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<ReadCursor>;
  const lastMessageAt = typeof candidate.lastMessageAt === "number" && Number.isFinite(candidate.lastMessageAt)
    ? candidate.lastMessageAt : 0;
  const messageCount = typeof candidate.messageCount === "number" && Number.isFinite(candidate.messageCount)
    ? candidate.messageCount : 0;
  const readAt = typeof candidate.readAt === "number" && Number.isFinite(candidate.readAt)
    ? candidate.readAt : 0;
  return { lastMessageAt, messageCount, readAt };
}

function sanitizeMap(raw: unknown): ReadCursorMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: ReadCursorMap = {};
  for (const [groupId, groupRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!groupId || !groupRaw || typeof groupRaw !== "object" || Array.isArray(groupRaw)) continue;
    const threads: Record<string, ReadCursor> = {};
    for (const [threadId, cursorRaw] of Object.entries(groupRaw as Record<string, unknown>)) {
      if (!threadId) continue;
      const cursor = sanitizeCursor(cursorRaw);
      if (cursor) threads[threadId] = cursor;
    }
    if (Object.keys(threads).length > 0) result[groupId] = threads;
  }
  return result;
}

export function loadReadCursorMap(
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): ReadCursorMap {
  const key = readCursorStorageKey(accountKey);
  if (!storage) return cloneMap(memoryFallback.get(key));
  try {
    const raw = storage.getItem(key);
    if (!raw) return {};
    return sanitizeMap(JSON.parse(raw));
  } catch {
    return cloneMap(memoryFallback.get(key));
  }
}

function cloneMap(map?: ReadCursorMap): ReadCursorMap {
  if (!map) return {};
  const out: ReadCursorMap = {};
  for (const [gid, threads] of Object.entries(map)) {
    out[gid] = { ...threads };
  }
  return out;
}

function persistMap(key: string, next: ReadCursorMap, storage: StorageLike | null): void {
  memoryFallback.set(key, cloneMap(next));
  if (!storage) return;
  try {
    if (Object.keys(next).length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(next));
  } catch {
    /* Storage unavailable; keep in-memory fallback. */
  }
}

export function isThreadUnread(
  thread: Pick<GroupThreadInfo, "id" | "lastMessageAt" | "messageCount">,
  cursor: ReadCursor | undefined,
  options: {
    isCurrent: boolean;
    groupOpenedAt?: number;
    live?: ThreadLiveStats;
  }
): boolean {
  if (options.isCurrent) return false;
  const lastMessageAt = Math.max(thread.lastMessageAt ?? 0, options.live?.lastMessageAt ?? 0);
  const messageCount = Math.max(thread.messageCount ?? 0, options.live?.messageCount ?? 0);
  if (cursor) {
    return lastMessageAt > cursor.lastMessageAt || messageCount > cursor.messageCount;
  }
  // Missing cursor: never flood unread on first open; only mark messages arriving after open.
  if (typeof options.groupOpenedAt === "number" && lastMessageAt > options.groupOpenedAt) {
    return true;
  }
  return false;
}

export function isGroupUnread(
  groupId: string,
  threads: readonly Pick<GroupThreadInfo, "id" | "lastMessageAt" | "messageCount">[],
  cursors: ReadCursorMap,
  options: {
    activeGroupId: string | null;
    activeThreadId: string | null;
    groupOpenedAt?: number;
    liveByThread?: Readonly<Record<string, ThreadLiveStats>>;
  }
): boolean {
  const groupCursors = cursors[groupId];
  return threads.some((thread) =>
    isThreadUnread(thread, groupCursors?.[thread.id], {
      isCurrent: options.activeGroupId === groupId && options.activeThreadId === thread.id,
      groupOpenedAt: options.groupOpenedAt,
      live: options.liveByThread?.[thread.id]
    })
  );
}

export function markThreadRead(
  groupId: string,
  thread: Pick<GroupThreadInfo, "id" | "lastMessageAt" | "messageCount">,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage(),
  options?: { live?: ThreadLiveStats; now?: number }
): ReadCursorMap {
  const key = readCursorStorageKey(accountKey);
  const map = loadReadCursorMap(accountKey, storage);
  if (!groupId || !thread.id) return map;
  const prev = map[groupId]?.[thread.id];
  const nextLastMessageAt = Math.max(prev?.lastMessageAt ?? 0, thread.lastMessageAt ?? 0, options?.live?.lastMessageAt ?? 0);
  const nextMessageCount = Math.max(prev?.messageCount ?? 0, thread.messageCount ?? 0, options?.live?.messageCount ?? 0);
  const now = options?.now ?? Date.now();
  if (prev && prev.lastMessageAt === nextLastMessageAt && prev.messageCount === nextMessageCount) {
    return map;
  }
  const next: ReadCursorMap = {
    ...map,
    [groupId]: {
      ...(map[groupId] ?? {}),
      [thread.id]: {
        lastMessageAt: nextLastMessageAt,
        messageCount: nextMessageCount,
        readAt: now
      }
    }
  };
  persistMap(key, next, storage);
  return next;
}

export function clearReadCursorsForGroup(
  groupId: string,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): ReadCursorMap {
  const key = readCursorStorageKey(accountKey);
  const map = loadReadCursorMap(accountKey, storage);
  if (!groupId || !(groupId in map)) return map;
  const next = { ...map };
  delete next[groupId];
  persistMap(key, next, storage);
  return next;
}

export function clearReadCursorForThread(
  groupId: string,
  threadId: string,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): ReadCursorMap {
  const key = readCursorStorageKey(accountKey);
  const map = loadReadCursorMap(accountKey, storage);
  if (!groupId || !threadId || !map[groupId] || !(threadId in map[groupId]!)) return map;
  const nextGroup = { ...map[groupId]! };
  delete nextGroup[threadId];
  const next = { ...map };
  if (Object.keys(nextGroup).length === 0) delete next[groupId];
  else next[groupId] = nextGroup;
  persistMap(key, next, storage);
  return next;
}

export function pruneDeletedThreadCursors(
  groupId: string,
  validThreadIds: ReadonlySet<string>,
  accountKey?: string | null,
  storage: StorageLike | null = defaultStorage()
): ReadCursorMap {
  const key = readCursorStorageKey(accountKey);
  const map = loadReadCursorMap(accountKey, storage);
  const groupCursors = map[groupId];
  if (!groupCursors) return map;
  let changed = false;
  const nextGroup: Record<string, ReadCursor> = {};
  for (const [tid, cursor] of Object.entries(groupCursors)) {
    if (validThreadIds.has(tid)) nextGroup[tid] = cursor;
    else changed = true;
  }
  if (!changed) return map;
  const next = { ...map };
  if (Object.keys(nextGroup).length === 0) delete next[groupId];
  else next[groupId] = nextGroup;
  persistMap(key, next, storage);
  return next;
}

export function resetReadCursorMemoryForTest(): void {
  memoryFallback.clear();
}
