import type { MobileBotInfo, MobileGroupInfo, MobileGroupMessageView } from "./types";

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

export { groupAccess } from "../../../../packages/protocol-sdk/src/remote-groups";

// A request id belongs to one intent. Retain it until acceptance is known,
// including when the response is lost during a reconnect.
type GroupIntent = { groupId: string; content: string; mode: "task" | "chat" };
export function groupCommand(intent: GroupIntent, previous: (GroupIntent & { requestId: string }) | undefined,
  nextId: () => string) {
  if (previous && previous.groupId === intent.groupId && previous.content === intent.content &&
      previous.mode === intent.mode) return previous;
  return { ...intent, requestId: nextId() };
}
