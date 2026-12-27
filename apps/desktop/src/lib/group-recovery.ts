import type { GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";
import type { DecisionGateView, GroupMemberState, GroupMemberStatus, GroupMessageView } from "./workspace-types";

/** Revision wins over arrival order. Keep empty tombstones in this bounded
 * store so a snapshot started before a recall cannot restore the text. */
export function mergeGroupMessages(previous: GroupMessageView[] | undefined, incoming: GroupMessageView[], limit = 300): GroupMessageView[] {
  if (incoming.length === 0) return previous ?? [];
  if (incoming.length === 1 && previous) {
    const message = incoming[0];
    const prior = previous.find(item => item.id === message.id);
    if (prior && (prior.meta?.revision ?? 1) >= (message.meta?.revision ?? 1)) return previous;
    if (!previous.length || previous[previous.length - 1].id < message.id) return [...previous, message].slice(-limit);
  }
  const messages = new Map((previous ?? []).map((message) => [message.id, message]));
  for (const message of incoming) {
    const prior = messages.get(message.id);
    if (!prior || (prior.meta?.revision ?? 1) < (message.meta?.revision ?? 1)) messages.set(message.id, message);
  }
  return [...messages.values()].sort((a, b) => a.id - b.id).slice(-limit);
}

/** A live member transition received while a snapshot is in flight must win that race. */
export function reconcileGroupMembers(previous: GroupMemberStatus[] | undefined, incoming: GroupMemberStatus[], requestedAt: number) {
  const updated = new Map(previous?.map((member) => [member.botId, member]));
  return incoming.map((member) => {
    const live = updated.get(member.botId);
    return live && live.updatedAt >= requestedAt && live.updatedAt >= member.updatedAt ? live : member;
  });
}

export function isActiveGroupTask(status: GroupMemberState) {
  return status === "running" || status === "queued" || status === "awaiting_approval" || status === "waiting_input";
}

/** Discussion events have no task ID. They cannot start or settle an independent job. */
export function updateGroupMember(members: GroupMemberStatus[], next: GroupMemberStatus): GroupMemberStatus[] {
  const current = members.find(member => member.botId === next.botId);
  if (!current) return [...members, next];
  if (!next.taskId && current.taskId && isActiveGroupTask(current.status)) return members;
  return members.map(member => member === current ? next : member);
}

export function discussionReceiptKey(botId: string, replyToId?: number) {
  return typeof replyToId === "number" ? `${replyToId}:${botId}` : undefined;
}

export function terminalDiscussionKey(message: GroupMessageView) {
  if (message.kind !== "text" || message.meta?.mode !== "chat" || !message.botId) return;
  if (message.sender !== "bot" && !(message.sender === "system" && typeof message.meta.error === "string")) return;
  return discussionReceiptKey(message.botId, message.meta.replyToId);
}

/** A durable partial or complete reply/error is newer evidence than a missed stream-end frame. */
export function withoutSettledDiscussion(streams: GroupChatStreamItem[], receipts: Iterable<GroupMessageView>) {
  if (streams.length === 0) return streams;
  const keys = new Set(Array.from(receipts, terminalDiscussionKey));
  if (!keys.size) return streams;
  const next = streams.filter(({ botId, replyToId }) => {
    const key = discussionReceiptKey(botId, replyToId);
    return key === undefined || !keys.has(key);
  });
  return next.length === streams.length ? streams : next;
}

export type GroupTaskOutcome = Extract<GroupMemberState,
  "completed" | "failed" | "cancelled" | "waiting_input" | "interrupted">;
export function groupTaskOutcome(value: unknown): GroupTaskOutcome | undefined {
  switch (value) {
    case "completed": case "failed": case "cancelled": case "waiting_input": case "interrupted": return value;
    default: return undefined;
  }
}

/** Early failures can arrive before any node frame (e.g. workspace or input preflight). */
export function settleGroupTaskStream(previous: GroupTaskStreamItem | undefined, taskId: string,
  status: GroupTaskOutcome, now: number, error?: string): GroupTaskStreamItem {
  const stream = previous ?? { taskId, status, thinking: "", thinkingStartedAt: null, output: "" };
  return {
    ...stream, status, error,
    thinkingDurationMs: stream.thinkingDurationMs ??
      (stream.thinkingStartedAt === null ? undefined : Math.max(0, now - stream.thinkingStartedAt))
  };
}


/** Only transport errors leave receipt delivery unknown. Validation errors remain actionable. */
export function isUnconfirmedGroupSendError(message: string): boolean {
  return message === "请求 group.send 超时" || message === "引擎响应超时" ||
    message === "连接已断开" || message === "本机引擎连接已断开" ||
    message.startsWith("请求发送失败:");
}

/** 缺失的快照不能覆盖实时决策。已解决的决策不能被较早的 pending 响应重新打开。 */
export function reconcileGroupGates(groupId: string, previous: DecisionGateView[] | undefined,
  incoming: DecisionGateView[] | undefined): DecisionGateView[] {
  if (!Array.isArray(incoming)) return previous ?? [];
  const byId = new Map((previous ?? []).map(gate => [gate.id, gate]));
  for (const gate of incoming) {
    if (!gate?.id || gate.groupId !== groupId) continue;
    const existing = byId.get(gate.id);
    if (existing && existing.status !== "pending" && gate.status === "pending") continue;
    byId.set(gate.id, gate);
  }
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}
