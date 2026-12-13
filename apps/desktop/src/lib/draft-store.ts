/**
 * 会话/页面草稿持久化存储（内存 + sessionStorage）：
 * 切换新建任务、历史任务、普通对话、Bot 对话、群聊页面时保留未发送的消息草稿，
 * 仅在用户真正发送成功后才清空对应作用域的草稿。
 */

const STORAGE_KEY = "myagent.desktop.drafts.v1";
const memoryDrafts = new Map<string, string>();
let hydrated = false;

function hydrate() {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && v.length > 0) memoryDrafts.set(k, v);
      }
    }
  } catch {
    // 忽略受限存储异常
  }
}

function persist() {
  try {
    const obj: Record<string, string> = {};
    for (const [k, v] of memoryDrafts.entries()) {
      if (v) obj[k] = v;
    }
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // 忽略配额或受限存储异常
  }
}

export function loadDraft(scope: string): string {
  hydrate();
  return memoryDrafts.get(scope) ?? "";
}

export function saveDraft(scope: string, value: string): void {
  hydrate();
  if (value.length > 0) {
    memoryDrafts.set(scope, value);
  } else {
    memoryDrafts.delete(scope);
  }
  persist();
}

export function clearDraft(scope: string): void {
  hydrate();
  if (memoryDrafts.delete(scope)) {
    persist();
  }
}
