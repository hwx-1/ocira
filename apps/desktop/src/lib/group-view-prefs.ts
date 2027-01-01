/**
 * 群聊页视图偏好持久化（本机 localStorage）：
 * - 上次打开的群聊：再次进入群聊页直接回到它；记录已失效（群聊被删）时回退列表第一项。
 * - 群聊列表折叠态：只认用户手动切换的结果，从未手动切换过时默认展开（不再随窗口宽度自动收起）。
 * 写入按账号作用域隔离，避免同机多个账号互相串用；折叠态兼容旧的全局键，升级后不丢用户的选择。
 */

const LAST_GROUP_KEY = "myagent.desktop.activeGroupId";
const LIST_COLLAPSED_KEY = "myagent.desktop.groupListCollapsed";

export interface PrefsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): PrefsStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function scopedKey(base: string, account?: string | null): string {
  const scope = (account ?? "").trim();
  return scope ? `${base}:${scope}` : base;
}

function readItem(storage: PrefsStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeItem(storage: PrefsStorage | null, key: string, value: string): void {
  try {
    storage?.setItem(key, value);
  } catch {
    /* 配额或受限存储：偏好丢失可接受，不打断交互 */
  }
}

function removeItem(storage: PrefsStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    /* noop */
  }
}

export function loadLastGroupId(
  account?: string | null,
  storage: PrefsStorage | null = defaultStorage()
): string | null {
  const value = readItem(storage, scopedKey(LAST_GROUP_KEY, account));
  const id = value?.trim();
  return id ? id : null;
}

export function saveLastGroupId(
  groupId: string | null,
  account?: string | null,
  storage: PrefsStorage | null = defaultStorage()
): void {
  const key = scopedKey(LAST_GROUP_KEY, account);
  if (!groupId) removeItem(storage, key);
  else writeItem(storage, key, groupId);
}

/** 记忆的群聊还在列表里就用它，否则回退到列表第一项（列表为空返回 null） */
export function resolveInitialGroupId(
  groupIds: readonly string[],
  remembered: string | null
): string | null {
  if (remembered && groupIds.includes(remembered)) return remembered;
  return groupIds.length > 0 ? groupIds[0] : null;
}

/** null = 用户从未手动切换过，调用方按默认展开处理 */
export function loadGroupListCollapsed(
  account?: string | null,
  storage: PrefsStorage | null = defaultStorage()
): boolean | null {
  const scoped = readItem(storage, scopedKey(LIST_COLLAPSED_KEY, account));
  if (scoped !== null) return scoped === "1";
  // 旧版只有全局键：首次带账号读取时沿用，避免升级后丢掉手动收起过的选择
  const legacy = readItem(storage, LIST_COLLAPSED_KEY);
  return legacy === null ? null : legacy === "1";
}

export function saveGroupListCollapsed(
  collapsed: boolean,
  account?: string | null,
  storage: PrefsStorage | null = defaultStorage()
): void {
  writeItem(storage, scopedKey(LIST_COLLAPSED_KEY, account), collapsed ? "1" : "0");
}
