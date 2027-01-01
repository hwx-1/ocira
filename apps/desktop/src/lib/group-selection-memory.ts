/**
 * 群聊「上次打开的群」记忆：本机 localStorage 持久化，按云账号隔离。
 *
 * 记忆里同时记录群的所属工作区（projectPath）：群被删除、或同一 id 换到了别的工作区时，
 * 由 resolveInitialGroupId 判定为失效并回退到列表第一项，避免串用。
 * 无 localStorage（单测 / 极端环境）时所有读写静默降级，不抛出。
 */

const STORAGE_KEY_PREFIX = "myagent.desktop.groupSelection";

export interface StoredGroupSelection {
  groupId: string;
  /** 群的所属工作区（projectPath）；空串表示未记录 */
  workspace: string;
}

export interface GroupSelectionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): GroupSelectionStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : (localStorage as GroupSelectionStorage);
  } catch {
    return null;
  }
}

/** 按账号隔离的存储键：不同云账号各自一份，未登录走不带后缀的默认档 */
export function scopedStorageKey(base: string, accountId?: string | null): string {
  const scope = (accountId ?? "").trim();
  return scope ? `${base}.${scope}` : base;
}

/** 账号隔离键：不同云账号各自一份记忆 */
export function groupSelectionKey(accountId?: string | null): string {
  return scopedStorageKey(STORAGE_KEY_PREFIX, accountId);
}

export function loadGroupSelection(
  accountId?: string | null,
  storage: GroupSelectionStorage | null = defaultStorage()
): StoredGroupSelection | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(groupSelectionKey(accountId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredGroupSelection> | null;
    if (!parsed || typeof parsed.groupId !== "string" || !parsed.groupId) return null;
    return { groupId: parsed.groupId, workspace: typeof parsed.workspace === "string" ? parsed.workspace : "" };
  } catch {
    return null;
  }
}

export function saveGroupSelection(
  selection: StoredGroupSelection & { accountId?: string | null },
  storage: GroupSelectionStorage | null = defaultStorage()
): void {
  if (!storage || !selection.groupId) return;
  try {
    const value: StoredGroupSelection = { groupId: selection.groupId, workspace: selection.workspace ?? "" };
    storage.setItem(groupSelectionKey(selection.accountId), JSON.stringify(value));
  } catch {
    /* 隐私模式等写入失败不影响本次会话 */
  }
}

export function clearGroupSelection(
  accountId?: string | null,
  storage: GroupSelectionStorage | null = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(groupSelectionKey(accountId));
  } catch {
    /* noop */
  }
}

/**
 * 解析进入群聊页时应当选中的群：
 * - 记忆命中（群仍存在且工作区一致）→ 该群
 * - 记忆缺失 / 群已删除 / 工作区已变 → null，由调用方回退到列表第一项
 */
export function resolveInitialGroupId(
  groups: ReadonlyArray<{ id: string; projectPath?: string | null }>,
  stored: StoredGroupSelection | null
): string | null {
  if (!stored || !stored.groupId) return null;
  const hit = groups.find((g) => g.id === stored.groupId);
  if (!hit) return null;
  if (stored.workspace && (hit.projectPath ?? "") !== stored.workspace) return null;
  return hit.id;
}
