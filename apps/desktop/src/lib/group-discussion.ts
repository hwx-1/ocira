/**
 * 群聊「并发讨论」归组：按用户消息把每个 Bot 的流式/最终回复聚成一列，
 * 供 GroupDiscussionSplit 渲染「运行中多栏 / 收起后结果速览」。
 * 讨论消息由 daemon 以 meta.replyToId 指向用户消息，因此无需额外协议字段即可可靠归组。
 */
import type { RetryNotice } from "./reply-progress";
import type { GroupChatStreamItem } from "../hooks/useCollab";
import { parseGeneratedAssets } from "./generated-assets";
import { hideDispatchBlocks } from "./group-dispatch";
import { terminalDiscussionKey } from "./group-recovery";
import type { BotInfo, GroupMessageView } from "./workspace-types";

export interface GroupDiscussionParticipant {
  botId: string;
  botName: string;
  streamId?: string;
  meta?: GroupMessageView["meta"];
  status: "streaming" | "completed" | "failed";
  content: string;
  thinking: string;
  thinkingDurationMs?: number;
  retry?: RetryNotice;
  compacting?: boolean;
  modelId?: string;
  /** 最终消息 id；流式/失败时为空 */
  messageId?: number;
  /** 回复失败原因（daemon 的错误消息带 replyToId 时归组进来） */
  error?: string;
  createdAt?: number;
}

export interface GroupDiscussionThread {
  userMessageId: number;
  prompt: string;
  createdAt: number;
  participants: GroupDiscussionParticipant[];
  live: boolean;
}

export interface DiscussionGroups {
  /** Replies can be running even when there is only one speaker and no split. */
  replyingTo: Set<number>;
  /** key = 用户消息 id */
  threads: Map<number, GroupDiscussionThread>;
  /** 已被分屏接管的 Bot 回复消息 */
  hiddenMessageIds: Set<number>;
  /** 已被分屏接管的流式回复 */
  hiddenStreamIds: Set<string>;
}

function metaString(message: GroupMessageView | undefined, key: "thinking" | "modelId" | "error"): string | undefined {
  const value = message?.meta?.[key];
  return typeof value === "string" && value ? value : undefined;
}

function metaNumber(message: GroupMessageView | undefined, key: "replyToId" | "thinkingDurationMs"): number | undefined {
  const value = message?.meta?.[key];
  return typeof value === "number" ? value : undefined;
}

/**
 * 把「用户一条消息 → 多个 Bot 带 replyToId 的讨论回复」聚成分屏线程。
 * 少于 2 位 Bot 的轮次不分屏，仍在消息流里按普通单条消息展示。
 */
export function buildDiscussionGroups({
  messages,
  streams,
  bots,
  memberIds
}: {
  messages: GroupMessageView[];
  streams: GroupChatStreamItem[];
  bots: Map<string, BotInfo>;
  memberIds: string[];
}): DiscussionGroups {
  const userMessages = new Map<number, GroupMessageView>();
  for (const m of messages) {
    if (m.kind === "text" && m.sender === "user" && m.meta?.mode === "chat") {
      userMessages.set(m.id, m);
    }
  }

  const entriesByUser = new Map<
    number,
    Map<string, { message?: GroupMessageView; stream?: GroupChatStreamItem; error?: string; errorMessage?: GroupMessageView }>
  >();
  const streamIdsByUser = new Map<number, string[]>();

  const ensureBucket = (userId: number) => {
    let bucket = entriesByUser.get(userId);
    if (!bucket) {
      bucket = new Map();
      entriesByUser.set(userId, bucket);
    }
    return bucket;
  };

  // 先收最终回复：已有正文的 Bot 不再被流式条目覆盖
  for (const m of messages) {
    if (m.kind !== "text" || m.sender !== "bot" || !m.botId) continue;
    if (m.meta?.mode !== "chat") continue;
    const replyToId = metaNumber(m, "replyToId");
    if (replyToId === undefined || !userMessages.has(replyToId)) continue;
    const bucket = ensureBucket(replyToId);
    bucket.set(m.botId, { ...bucket.get(m.botId), message: m });
  }

  // 再收 daemon 落库的失败消息（sender=system，带 botId + replyToId + error），进入同一轮的失败格子
  for (const m of messages) {
    if (m.kind !== "text" || m.sender !== "system" || !m.botId) continue;
    if (m.meta?.mode !== "chat") continue;
    const replyToId = metaNumber(m, "replyToId");
    const error = metaString(m, "error");
    if (replyToId === undefined || !error || !userMessages.has(replyToId)) continue;
    const bucket = ensureBucket(replyToId);
    const current = bucket.get(m.botId);
    if (!current?.message || current.message.meta?.incomplete === true) {
      bucket.set(m.botId, { ...current, error, errorMessage: m });
    }
  }

  for (const stream of streams) {
    const replyToId = typeof stream.replyToId === "number" ? stream.replyToId : undefined;
    if (replyToId === undefined || !userMessages.has(replyToId)) continue;
    const bucket = ensureBucket(replyToId);
    const current = bucket.get(stream.botId);
    if (!current?.message) bucket.set(stream.botId, { ...current, stream });
    const ids = streamIdsByUser.get(replyToId) ?? [];
    ids.push(stream.streamId);
    streamIdsByUser.set(replyToId, ids);
  }

  const order = new Map(memberIds.map((id, idx) => [id, idx]));
  const result: DiscussionGroups = {
    replyingTo: new Set(),
    threads: new Map(),
    hiddenMessageIds: new Set(),
    hiddenStreamIds: new Set()
  };

  for (const [userId, bucket] of entriesByUser) {
    if ([...bucket.values()].some(e => e.stream && !e.message && !e.error)) result.replyingTo.add(userId);
    if (bucket.size < 2) continue;
    const user = userMessages.get(userId);
    if (!user) continue;

    const participants: GroupDiscussionParticipant[] = [...bucket.entries()]
      .map(([botId, entry]) => {
        const message = entry.message;
        const stream = entry.stream;
        return {
          botId,
          streamId: stream?.streamId,
          meta: message?.meta ?? entry.errorMessage?.meta,
          botName: bots.get(botId)?.name ?? "机器人",
          status: message?.meta?.incomplete === true || entry.error ? ("failed" as const) : message ? ("completed" as const) : ("streaming" as const),
          content: hideDispatchBlocks(message?.content ?? stream?.content ?? ""),
          thinking: metaString(message, "thinking") || metaNumber(message, "thinkingDurationMs") !== undefined || stream?.thinking ? "推理" : "",
          retry: stream?.retry,
          compacting: stream?.compacting,
          thinkingDurationMs: metaNumber(message, "thinkingDurationMs") ?? stream?.thinkingDurationMs,
          modelId: metaString(message, "modelId") ?? stream?.modelId,
          messageId: message?.id,
          error: entry.error,
          createdAt: message?.createdAt ?? entry.errorMessage?.createdAt ?? stream?.startedAt
        };
      })
      .sort((a, b) => (order.get(a.botId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.botId) ?? Number.MAX_SAFE_INTEGER));

    for (const participant of participants) {
      if (participant.messageId !== undefined) result.hiddenMessageIds.add(participant.messageId);
    }
    for (const entry of bucket.values()) {
      if (entry.errorMessage) result.hiddenMessageIds.add(entry.errorMessage.id);
    }
    for (const streamId of streamIdsByUser.get(userId) ?? []) {
      result.hiddenStreamIds.add(streamId);
    }

    result.threads.set(userId, {
      userMessageId: userId,
      prompt: user.content,
      createdAt: user.createdAt,
      participants,
      live: result.replyingTo.has(userId)
    });
  }

  return result;
}

/** A slow single-Bot reply belongs under its question, even after another send.
 * Keep unpaired history (e.g. the first row of a limited page) visible. */
export function discussionTimeline(
  messages: GroupMessageView[], streams: GroupChatStreamItem[], groups: DiscussionGroups
) {
  type Row = GroupMessageView | GroupChatStreamItem;
  const replies = new Map<number, Row[]>();
  const rows: (Row | Row[])[] = [];
  for (const message of messages) {
    if (groups.hiddenMessageIds.has(message.id)) continue;
    const parent = message.meta?.replyToId;
    const turn = parent === undefined ? undefined : replies.get(parent);
    if (turn && terminalDiscussionKey(message)) {
      turn.push(message);
      continue;
    }
    rows.push(message);
    if (message.sender === "user" && message.kind === "text" && message.meta?.mode === "chat") {
      const bucket: Row[] = [];
      replies.set(message.id, bucket);
      rows.push(bucket);
    }
  }
  for (const stream of streams) {
    if (groups.hiddenStreamIds.has(stream.streamId)) continue;
    const turn = stream.replyToId === undefined ? undefined : replies.get(stream.replyToId);
    (turn ?? rows).push(stream);
  }
  return rows.flat();
}

/** 收起态预览用的纯文本：去掉 Markdown 标记，避免小卡片里出现 ** 与列表符号 */
export function stripMarkdownForPreview(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "· ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[(.*?)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** 收起态每个 Bot 的摘要：完成看正文，未出正文只展示已确认的阶段 */
export function discussionPreview(participant: GroupDiscussionParticipant): string {
  if (participant.status === "failed") {
    const reason = stripMarkdownForPreview(participant.error ?? "") || "未知错误";
    return `回复失败：${reason}`;
  }
  // 落盘清单是给卡片用的结构化文本，速览里只留正文；正文为空但写了素材时给一句人话
  const { body, assets } = parseGeneratedAssets(participant.content);
  const text = stripMarkdownForPreview(body);
  if (!text) {
    if (assets.length > 0) return `已生成 ${assets.length} 个素材（已写入项目）`;
    if (participant.status !== "streaming") return "没有返回回复内容。";
    if (participant.compacting) return "正在整理上下文…";
    if (participant.retry) return `第 ${participant.retry.attempt} 次重试中…`;
    return participant.thinking ? "正在推理…" : "等待模型回复…";
  }
  return text.length > 180 ? `${text.slice(0, 180)}…` : text;
}

export interface DiscussionFocus {
  replyToId?: number;
  messageId?: number;
  streamId?: string;
}

/** Keep a clicked discussion attached to its question through stream completion.
 * In particular, never look up a task by Bot ID as a substitute for this turn. */
export function findDiscussionTurn(
  botId: string, messages: GroupMessageView[], streams: GroupChatStreamItem[], focus?: DiscussionFocus
) {
  const matches = (m: GroupMessageView) => m.botId === botId && m.kind === "text" &&
    m.meta?.mode === "chat" && (m.sender === "bot" || (m.sender === "system" && !!m.meta.error));
  const latest = <T,>(items: T[], test: (item: T) => boolean) => {
    for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return items[i];
  };
  const stream = latest(streams, s => s.botId === botId && (!focus ||
    (focus.streamId ? s.streamId === focus.streamId : focus.replyToId !== undefined && s.replyToId === focus.replyToId)));
  const selected = latest(messages, m => matches(m) && (!focus ||
    (focus.messageId !== undefined ? m.id === focus.messageId : focus.replyToId !== undefined && m.meta?.replyToId === focus.replyToId)));
  const replyToId = focus?.replyToId ?? stream?.replyToId ?? selected?.meta?.replyToId;
  if (!stream && !selected && replyToId === undefined) return;
  const question = messages.find(m => m.id === replyToId && m.sender === "user");
  const sameTurn = (m: GroupMessageView) => matches(m) && (replyToId === undefined ? m === selected : m.meta?.replyToId === replyToId);
  const answer = selected?.sender === "bot" && sameTurn(selected) ? selected : latest(messages, m => sameTurn(m) && m.sender === "bot");
  const error = latest(messages, m => sameTurn(m) && m.sender === "system");
  return { question, answer, error, stream: answer || error ? undefined : stream, replyToId };
}

/** Use persisted relations only. Similar text and adjacent timestamps are
 * ambiguous in a group, especially with parallel task batches. */
export function groupTaskOrigin(messages: GroupMessageView[], taskId: string) {
  const receipt = messages.find(row => row.meta?.dispatches?.some(d => d.taskId === taskId))
    ?? messages.find(row => row.taskId === taskId && row.kind === "result");
  if (!receipt) return;
  const sourceId = receipt.meta?.sourceMessageId ?? receipt.meta?.replyToId;
  const source = messages.find(row => row.id === sourceId && row.sender === "user" && row.meta?.editState !== "recalled");
  return source?.id ?? receipt.id;
}
