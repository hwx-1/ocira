import type { MobileBotInfo, MobileGroupInfo, MobileGroupMessageView } from "../lib/types";

export function filterGroups(groups: readonly MobileGroupInfo[], bots: Record<string, MobileBotInfo>, query: string) {
  const term = query.trim().toLowerCase();
  return groups.filter(group => !term || [group.name, group.projectName ?? group.projectPath, ...group.memberIds.map(id => bots[id]?.name)]
    .some(text => text?.toLowerCase().includes(term))).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function insertGroupMention(draft: string, name: string, start: number, end: number) {
  const prefix = draft.slice(0, start).replace(/(^|\s)@$/, "$1");
  const before = prefix + (prefix && !/\s$/.test(prefix) ? " " : "") + "@" + name + " ";
  return { text: before + draft.slice(end), caret: before.length };
}

// Keep tombstones in the merge window. Late snapshots and duplicate delivery
// cannot make a withdrawn message visible again.
export function mergeGroupHistory(groupId: string, current: MobileGroupMessageView[], incoming: MobileGroupMessageView[]) {
  const byId = new Map<number, MobileGroupMessageView>();
  for (const message of [...current, ...incoming]) {
    if (message.groupId !== groupId) continue;
    const prior = byId.get(message.id);
    if (!prior || Number(prior.meta?.revision ?? 1) < Number(message.meta?.revision ?? 1)) byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-200);
}

export { groupAccess } from "../../../protocol-sdk/src/remote-group-access";

// A request id belongs to one intent. Retain it until acceptance is known,
// including when the response is lost during a reconnect.
type GroupIntent = { groupId: string; threadId?: string; content: string; mode: "task" | "chat" };
export function groupCommand(intent: GroupIntent, previous: (GroupIntent & { requestId: string }) | undefined,
  nextId: () => string) {
  if (previous && previous.groupId === intent.groupId && previous.threadId === intent.threadId && previous.content === intent.content &&
      previous.mode === intent.mode) return previous;
  return { ...intent, requestId: nextId() };
}

// Read-only is the normal mobile projection. Ignore withdrawals, superseded
// replies and messages from our own account before reading notification prefs.
export function groupNotice(message: unknown) {
  if (!message || typeof message !== "object") return;
  const { sender, content, meta } = message as { sender?: string; content?: string; meta?: { editState?: string } };
  if (sender !== "bot" || typeof content !== "string" || !content.trim() ||
      meta?.editState === "recalled" || meta?.editState === "superseded") return;
  const mention = /(?:^|[\s，。！？、,.!?])@(我|用户|所有人|all|user|me)(?=$|[，。！？、,.!?\s])/i.test(content);
  return { mention, text: mention ? "有成员提到了你" : "收到新的群消息" };
}

export function inGroupThread(row: { threadId?: string }, thread?: { id: string; isDefault: boolean }) {
  if (!thread) return !row.threadId;
  return row.threadId ? row.threadId === thread.id : thread.isDefault;
}
