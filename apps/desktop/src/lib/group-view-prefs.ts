/**
 * 群聊页视图偏好（本地持久化）：上次打开的群聊 + 群聊列表展开状态。
 * 按「账号 + 工作区」作用域隔离，避免切换账号或项目时互相串用；
 * 存储不可用（隐私模式 / 配额）时回退默认值，不抛错。
 */

export interface GroupViewScope {
  /** 云账号 id；未登录为 null */
  accountId?: string | null;
  /** 当前工作区目录；未选择为 null */
  workspace?: string | null;
}

export interface GroupViewPrefs {
  lastGroupId: string | null;
  /** 群聊列表是否展开（无记录时默认展开） */
  chatSidebarExpanded: boolean;
}

const STORAGE_PREFIX = "myagent.desktop.groupView.v1";
const DEFAULT_CHAT_SIDEBAR_EXPANDED = true;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** 工作区路径可能含分隔符 / 超长，入 key 前做稳定哈希 */
function hashText(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function groupViewStorageKey(scope: GroupViewScope): string {
  const account = String(scope.accountId ?? "").trim();
  // 账号保留可读前缀，并用哈希保证不同账号不会因字符替换而撞 key
  const accountPart = account
    ? `${account.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)}-${hashText(account)}`
    : "local";
  const workspace = String(scope.workspace ?? "").trim();
  return `${STORAGE_PREFIX}.${accountPart}.${workspace ? `w${hashText(workspace)}` : "default"}`;
}

export function parseGroupViewPrefs(raw: unknown): GroupViewPrefs {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const lastGroupId = typeof input.lastGroupId === "string" && input.lastGroupId.trim() ? input.lastGroupId : null;
  const chatSidebarExpanded = typeof input.chatSidebarExpanded === "boolean"
    ? input.chatSidebarExpanded
    : DEFAULT_CHAT_SIDEBAR_EXPANDED;
  return { lastGroupId, chatSidebarExpanded };
}

export function readGroupViewPrefs(scope: GroupViewScope): GroupViewPrefs {
  const store = storage();
  if (!store) return parseGroupViewPrefs(undefined);
  try {
    const raw = store.getItem(groupViewStorageKey(scope));
    return parseGroupViewPrefs(raw ? JSON.parse(raw) : undefined);
  } catch {
    return parseGroupViewPrefs(undefined);
  }
}

function writeGroupViewPrefs(scope: GroupViewScope, patch: Partial<GroupViewPrefs>): boolean {
  const store = storage();
  if (!store) return false;
  const next = { ...readGroupViewPrefs(scope), ...patch };
  try {
    store.setItem(groupViewStorageKey(scope), JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

/** 记住上次打开的群聊（null = 清除记录）；返回是否发生了实际写入 */
export function writeLastGroupId(scope: GroupViewScope, groupId: string | null): boolean {
  if (readGroupViewPrefs(scope).lastGroupId === groupId) return false;
  return writeGroupViewPrefs(scope, { lastGroupId: groupId });
}

/** 记住群聊列表展开状态；返回是否发生了实际写入 */
export function writeChatSidebarExpanded(scope: GroupViewScope, expanded: boolean): boolean {
  if (readGroupViewPrefs(scope).chatSidebarExpanded === expanded) return false;
  return writeGroupViewPrefs(scope, { chatSidebarExpanded: expanded });
}

/**
 * 群列表就绪后决定选中项：上次打开的群聊 → 失效（群已删除）回退第一项 → 无记录第一项。
 * 没有任何群聊时返回 null（空状态），且不视作记录失效（列表可能只是还没拉到）。
 */
export function resolveInitialGroupId(
  groups: readonly { id: string }[],
  lastGroupId: string | null
): { groupId: string | null; stale: boolean } {
  if (groups.length === 0) return { groupId: null, stale: false };
  if (lastGroupId) {
    const found = groups.find((group) => group.id === lastGroupId);
    if (found) return { groupId: found.id, stale: false };
    return { groupId: groups[0].id, stale: true };
  }
  return { groupId: groups[0].id, stale: false };
}

/**
 * 群聊列表初始折叠状态：窄窗口自动收起（不改写已存偏好），
 * 其余按已存展开状态，没有记录时默认展开。
 */
export function initialChatSidebarCollapsed(scope: GroupViewScope, options: { narrow?: boolean } = {}): boolean {
  if (options.narrow) return true;
  return !readGroupViewPrefs(scope).chatSidebarExpanded;
}
