/**
 * 群聊高频流式事件合批：
 * daemon 对讨论（group.chat_stream）与并行任务（dag.node_update）都是按 token / chunk 推送，
 * 逐条 setState 会让整页（消息历史 + 多栏分屏 + Markdown）每个 token 都重渲染一次。
 * 这里把同一时间窗内的事件合并成一次状态更新：正文仍实时增长，只是渲染节奏从「每 token」变为「每帧窗口」。
 */
import type { GroupChatStreamItem, GroupTaskStepItem, GroupTaskStreamItem } from "../hooks/useCollab";

/** 合批窗口：足够小以保证实时观感，又足以把每 token 的更新压到每秒十余次 */
export const STREAM_FLUSH_MS = 80;

export interface GroupChatStreamEvent {
  groupId: string;
  streamId: string;
  botId: string;
  phase: string;
  delta?: string;
  modelId?: string;
  replyToId?: number;
}

export interface PendingGroupChatStream {
  groupId: string;
  streamId: string;
  botId: string;
  replyToId?: number;
  modelId?: string;
  phase: string;
  thinking: string;
  content: string;
  startedAt: number;
  thinkingStartedAt: number | null;
  contentAt?: number;
  remove: boolean;
}

export function queueGroupChatStream(
  pending: Map<string, PendingGroupChatStream>,
  ev: GroupChatStreamEvent,
  now: number
): void {
  const key = `${ev.groupId}\u0000${ev.streamId}`;
  const remove = ev.phase === "done" || ev.phase === "error";
  let cur = pending.get(key);
  if (remove) {
    if (cur) {
      cur.remove = true;
    } else {
      pending.set(key, {
        groupId: ev.groupId,
        streamId: ev.streamId,
        botId: ev.botId,
        replyToId: ev.replyToId,
        modelId: ev.modelId,
        phase: ev.phase,
        thinking: "",
        content: "",
        startedAt: now,
        thinkingStartedAt: null,
        remove: true
      });
    }
    return;
  }
  if (!cur) {
    cur = {
      groupId: ev.groupId,
      streamId: ev.streamId,
      botId: ev.botId,
      replyToId: ev.replyToId,
      modelId: ev.modelId,
      phase: ev.phase,
      thinking: "",
      content: "",
      startedAt: now,
      thinkingStartedAt: null,
      remove: false
    };
    pending.set(key, cur);
  }
  if (ev.replyToId !== undefined) cur.replyToId = ev.replyToId;
  if (ev.modelId) cur.modelId = ev.modelId;
  cur.phase = ev.phase;
  const delta = typeof ev.delta === "string" ? ev.delta : "";
  if (!delta) return;
  if (ev.phase === "thinking") {
    cur.thinking += delta;
    if (cur.thinkingStartedAt === null) cur.thinkingStartedAt = now;
  } else if (ev.phase === "delta") {
    cur.content += delta;
    if (cur.contentAt === undefined) cur.contentAt = now;
  }
}

export function applyGroupChatStreamBatch(
  prev: Record<string, GroupChatStreamItem[]>,
  batch: PendingGroupChatStream[]
): Record<string, GroupChatStreamItem[]> {
  if (batch.length === 0) return prev;
  let next = prev;
  const perGroup = new Map<string, GroupChatStreamItem[]>();
  for (const q of batch) {
    const list = perGroup.get(q.groupId) ?? next[q.groupId] ?? [];
    if (q.remove) {
      if (!list.some((item) => item.streamId === q.streamId)) continue;
      perGroup.set(
        q.groupId,
        list.filter((item) => item.streamId !== q.streamId)
      );
      continue;
    }
    const idx = list.findIndex((item) => item.streamId === q.streamId);
    const base = idx >= 0 ? list[idx] : undefined;
    const thinkingStartedAt = base?.thinkingStartedAt ?? q.thinkingStartedAt;
    const thinkingDurationMs =
      base?.thinkingDurationMs ??
      (q.contentAt !== undefined && thinkingStartedAt !== null ? Math.max(0, q.contentAt - thinkingStartedAt) : undefined);
    const item: GroupChatStreamItem = {
      streamId: q.streamId,
      botId: base?.botId ?? q.botId,
      replyToId: base?.replyToId ?? q.replyToId,
      thinking: (base?.thinking ?? "") + q.thinking,
      thinkingDurationMs,
      thinkingStartedAt,
      content: (base?.content ?? "") + q.content,
      modelId: q.modelId ?? base?.modelId,
      startedAt: base?.startedAt ?? q.startedAt
    };
    perGroup.set(
      q.groupId,
      idx >= 0 ? list.map((it, i) => (i === idx ? item : it)) : [...list, item]
    );
  }
  for (const [groupId, list] of perGroup) {
    next = { ...next, [groupId]: list };
  }
  return next;
}

export interface GroupTaskStreamEvent {
  taskId: string;
  nodeId: string;
  nodeStatus?: string;
  nodeTitle?: string;
  phase?: string;
  thinkingChunk?: string;
  outputChunk?: string;
  chunkKind?: string;
}

export interface PendingGroupTaskStream {
  taskId: string;
  startedAt: number;
  phase?: string;
  nodeTitle?: string;
  thinking: string;
  output: string;
  thinkingStartedAt: number | null;
  contentAt?: number;
  nodeUpdates: Map<string, { status: GroupTaskStepItem["status"]; title?: string }>;
}

const TASK_STEP_STATUSES = new Set<GroupTaskStepItem["status"]>(["running", "completed", "failed"]);

export function queueGroupTaskStream(
  pending: Map<string, PendingGroupTaskStream>,
  ev: GroupTaskStreamEvent,
  now: number
): void {
  let cur = pending.get(ev.taskId);
  if (!cur) {
    cur = {
      taskId: ev.taskId,
      startedAt: now,
      thinking: "",
      output: "",
      thinkingStartedAt: null,
      nodeUpdates: new Map()
    };
    pending.set(ev.taskId, cur);
  }
  if (ev.phase) cur.phase = ev.phase;
  if (ev.nodeTitle) cur.nodeTitle = ev.nodeTitle;
  if (ev.nodeId && ev.nodeStatus && TASK_STEP_STATUSES.has(ev.nodeStatus as GroupTaskStepItem["status"])) {
    const prevUpdate = cur.nodeUpdates.get(ev.nodeId);
    cur.nodeUpdates.set(ev.nodeId, {
      status: ev.nodeStatus as GroupTaskStepItem["status"],
      ...(ev.nodeTitle ? { title: ev.nodeTitle } : prevUpdate?.title ? { title: prevUpdate.title } : {})
    });
  }
  const thinkingChunk = typeof ev.thinkingChunk === "string" ? ev.thinkingChunk : "";
  if (thinkingChunk) {
    cur.thinking += thinkingChunk;
    if (cur.thinkingStartedAt === null) cur.thinkingStartedAt = now;
  }
  const outputChunk = typeof ev.outputChunk === "string" ? ev.outputChunk : "";
  if (outputChunk && ev.chunkKind === "text") {
    cur.output += outputChunk;
    if (cur.contentAt === undefined) cur.contentAt = now;
  }
}

export function applyGroupTaskStreamBatch(
  prev: Record<string, GroupTaskStreamItem>,
  batch: PendingGroupTaskStream[]
): Record<string, GroupTaskStreamItem> {
  if (batch.length === 0) return prev;
  let next = prev;
  for (const q of batch) {
    const base = next[q.taskId];
    const cur: GroupTaskStreamItem = base ?? {
      taskId: q.taskId,
      status: "running",
      thinking: "",
      thinkingStartedAt: null,
      output: ""
    };
    let steps = cur.steps;
    if (q.nodeUpdates.size > 0) {
      for (const [nodeId, update] of q.nodeUpdates) {
        if (steps?.some((step) => step.id === nodeId)) {
          steps = steps.map((step) =>
            step.id === nodeId
              ? { ...step, status: update.status, ...(update.title ? { title: update.title } : {}) }
              : step
          );
        } else if (update.title) {
          steps = [...(steps ?? []), { id: nodeId, title: update.title, status: update.status }];
        }
      }
    }
    const thinkingStartedAt = cur.thinkingStartedAt ?? q.thinkingStartedAt;
    const thinkingDurationMs =
      cur.thinkingDurationMs ??
      (q.contentAt !== undefined && thinkingStartedAt !== null ? Math.max(0, q.contentAt - thinkingStartedAt) : undefined);
    const updated: GroupTaskStreamItem = {
      ...cur,
      ...(q.phase ? { phase: q.phase } : {}),
      ...(q.nodeTitle ? { nodeTitle: q.nodeTitle } : {}),
      ...(steps ? { steps } : {}),
      thinking: cur.thinking + q.thinking,
      thinkingStartedAt,
      thinkingDurationMs,
      output: cur.output + q.output
    };
    next = { ...next, [q.taskId]: updated };
  }
  return next;
}
