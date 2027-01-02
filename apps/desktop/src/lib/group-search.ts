import { messagePreview } from "./group-presentation";
import { sortGroupThreads } from "./group-last-thread";
import type { BotInfo, GroupMessageView, GroupThreadInfo } from "./workspace-types";

export const GROUP_SEARCH_SCOPE_HINT = "仅搜索对话标题和已加载消息";
export const GROUP_SEARCH_EMPTY_TEXT = "没有找到相关对话或消息";
export const GROUP_SEARCH_ERROR_TEXT = "搜索暂时不可用，请重试";

export type GroupSearchHit =
  | {
      kind: "thread";
      groupId: string;
      threadId: string;
      title: string;
      updatedAt: number;
    }
  | {
      kind: "message";
      groupId: string;
      threadId: string;
      threadTitle: string;
      messageId: number;
      author: string;
      createdAt: number;
      snippet: string;
      fromPreview?: boolean;
    };

export interface GroupSearchParams {
  groupId: string;
  query: string;
  threads: readonly GroupThreadInfo[];
  messagesByThread: Readonly<Record<string, readonly GroupMessageView[]>>;
  bots: ReadonlyMap<string, Pick<BotInfo, "id" | "name">>;
  limit?: number;
}

function buildSnippet(source: string, needleLower: string): string {
  const index = source.toLowerCase().indexOf(needleLower);
  if (index < 0) return source.slice(0, 140);
  const start = Math.max(0, index - 28);
  const slice = source.slice(start, start + 140);
  return start > 0 ? `…${slice}` : slice;
}

function resolveAuthor(message: GroupMessageView, bots: ReadonlyMap<string, Pick<BotInfo, "id" | "name">>): string {
  if (message.sender === "user") return "我";
  if (message.botId) return bots.get(message.botId)?.name ?? "成员";
  return "系统";
}

/**
 * Phase-1 group search (RFC Q4 / D-5):
 * - All thread titles from `group.thread.list`
 * - Loaded messages in `messagesByThread` across all threads of this group
 * - Fallback match on `thread.lastMessagePreview` for threads without loaded messages
 */
export function searchGroupConversations({
  groupId,
  query,
  threads,
  messagesByThread,
  bots,
  limit = 40
}: GroupSearchParams): GroupSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();

  const sortedThreads = sortGroupThreads(threads);
  const threadHits: GroupSearchHit[] = [];
  const messageHits: Array<Extract<GroupSearchHit, { kind: "message" }>> = [];

  for (const thread of sortedThreads) {
    if (thread.title.toLowerCase().includes(lower)) {
      threadHits.push({
        kind: "thread",
        groupId,
        threadId: thread.id,
        title: thread.title,
        updatedAt: thread.lastMessageAt ?? thread.updatedAt
      });
    }

    const loaded = messagesByThread[thread.id];
    let matchedLoaded = false;
    if (loaded && loaded.length > 0) {
      for (const msg of loaded) {
        if (msg.groupId && msg.groupId !== groupId) continue;
        if (msg.meta?.editState === "recalled") continue;
        const text = messagePreview(msg);
        if (!text) continue;
        const author = resolveAuthor(msg, bots);
        if (text.toLowerCase().includes(lower) || author.toLowerCase().includes(lower)) {
          matchedLoaded = true;
          messageHits.push({
            kind: "message",
            groupId,
            threadId: thread.id,
            threadTitle: thread.title,
            messageId: msg.id,
            author,
            createdAt: msg.createdAt,
            snippet: buildSnippet(text, lower)
          });
        }
      }
    }

    if (!matchedLoaded && thread.lastMessagePreview && thread.lastMessagePreview.toLowerCase().includes(lower)) {
      messageHits.push({
        kind: "message",
        groupId,
        threadId: thread.id,
        threadTitle: thread.title,
        messageId: -1,
        author: "最近摘要",
        createdAt: thread.lastMessageAt ?? thread.updatedAt,
        snippet: buildSnippet(thread.lastMessagePreview, lower),
        fromPreview: true
      });
    }
  }

  messageHits.sort((a, b) => b.createdAt - a.createdAt || b.messageId - a.messageId);
  return [...threadHits, ...messageHits].slice(0, limit);
}
