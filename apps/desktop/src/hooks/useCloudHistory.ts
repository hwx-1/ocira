import { useContext } from "react";
import { CloudAccountContext } from "../lib/cloud-client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudConversationSummary, CloudHistoryMessage } from "@myagent/protocol-sdk";
import {
  CLOUD_HISTORY_REFRESH_EVENT,
  CloudAccountPendingError,
  listCloudConversations,
  listCloudMessages
} from "../lib/cloud-history-client";

interface ConversationListState {
  items: CloudConversationSummary[];
  hasMore: boolean;
  nextCursor: string | null;
}

const EMPTY_LIST: ConversationListState = { items: [], hasMore: false, nextCursor: null };

function errorText(error: unknown): string {
  if (error instanceof CloudAccountPendingError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * 当前账号的云端会话只读缓存。
 * 不持久化消息正文；账号切换/退出时立即清空，并通过 generation + AbortController 丢弃在途旧请求。
 */
export function useCloudHistory(enabled: boolean, accountId: string | null, localDeviceId?: string | null) {
  const identity = useContext(CloudAccountContext);
  const sessionId = identity?.user.id === accountId ? identity?.sessionId : undefined;
  const [list, setList] = useState<ConversationListState>(EMPTY_LIST);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<CloudHistoryMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [olderLoading, setOlderLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextMessageCursor, setNextMessageCursor] = useState<string | null>(null);

  const generationRef = useRef(0);
  const listRequestRef = useRef(0);
  const moreRequestRef = useRef(0);
  const messageRequestRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const moreAbortRef = useRef<AbortController | null>(null);
  const messageAbortRef = useRef<AbortController | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const nextCursorRef = useRef<string | null>(null);
  nextCursorRef.current = nextMessageCursor;

  const resetMessages = useCallback(() => {
    messageRequestRef.current++;
    messageAbortRef.current?.abort();
    messageAbortRef.current = null;
    setSelectedId(null);
    setMessages([]);
    setMessagesLoading(false);
    setOlderLoading(false);
    setMessagesError(null);
    setHasMoreMessages(false);
    setNextMessageCursor(null);
  }, []);

  useEffect(() => {
    generationRef.current++;
    listRequestRef.current++;
    moreRequestRef.current++;
    listAbortRef.current?.abort();
    moreAbortRef.current?.abort();
    messageRequestRef.current++;
    messageAbortRef.current?.abort();
    listAbortRef.current = null;
    moreAbortRef.current = null;
    messageAbortRef.current = null;
    setList(EMPTY_LIST);
    setLoading(false);
    setLoadingMore(false);
    setError(null);
    setAvailable(null);
    resetMessages();
  }, [sessionId, accountId, enabled, resetMessages]);

  const refresh = useCallback(async () => {
    if (!enabled || !sessionId || !accountId) return;
    const generation = generationRef.current;
    const requestId = ++listRequestRef.current;
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const page = await listCloudConversations({ accountId, sessionId, signal: controller.signal });
      if (generation !== generationRef.current || requestId !== listRequestRef.current) return;
      setList({ items: page.conversations ?? [], hasMore: Boolean(page.hasMore), nextCursor: page.nextCursor ?? null });
      setAvailable(true);
    } catch (err) {
      if (controller.signal.aborted || generation !== generationRef.current || requestId !== listRequestRef.current) return;
      setError(errorText(err));
      // 旧云端/旧引擎没有历史接口时安静收起，不影响本地会话。
      setAvailable(!(err instanceof Error && /404|405|501|not found|not implemented|不支持|未实现/i.test(err.message)));
    } finally {
      if (generation === generationRef.current && requestId === listRequestRef.current) setLoading(false);
    }
  }, [sessionId, accountId, enabled]);

  const loadMore = useCallback(async () => {
    if (!enabled || !sessionId || !accountId || !list.hasMore || loadingMore || loading || !list.nextCursor) return;
    const generation = generationRef.current;
    const requestId = ++moreRequestRef.current;
    moreAbortRef.current?.abort();
    const controller = new AbortController();
    moreAbortRef.current = controller;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await listCloudConversations({
        cursor: list.nextCursor,
        accountId, sessionId,
        signal: controller.signal
      });
      if (generation !== generationRef.current || requestId !== moreRequestRef.current) return;
      setList((prev) => {
        const seen = new Set(prev.items.map((item) => item.id));
        return {
          items: [...prev.items, ...(page.conversations ?? []).filter((item) => !seen.has(item.id))],
          hasMore: Boolean(page.hasMore),
          nextCursor: page.nextCursor ?? null
        };
      });
    } catch (err) {
      if (controller.signal.aborted || generation !== generationRef.current || requestId !== moreRequestRef.current) return;
      setError(errorText(err));
    } finally {
      if (generation === generationRef.current && requestId === moreRequestRef.current) setLoadingMore(false);
    }
  }, [sessionId, accountId, enabled, list.hasMore, list.nextCursor, loading, loadingMore]);

  const openConversation = useCallback(async (conversationId: string) => {
    if (!enabled || !sessionId || !accountId) return;
    const generation = generationRef.current;
    const requestId = ++messageRequestRef.current;
    messageAbortRef.current?.abort();
    const controller = new AbortController();
    messageAbortRef.current = controller;
    setSelectedId(conversationId);
    setMessages([]);
    setMessagesLoading(true);
    setMessagesError(null);
    setHasMoreMessages(false);
    setNextMessageCursor(null);
    try {
      const page = await listCloudMessages({ conversationId, accountId, sessionId, signal: controller.signal });
      if (generation !== generationRef.current || requestId !== messageRequestRef.current) return;
      setMessages(page.messages ?? []);
      setHasMoreMessages(Boolean(page.hasMore));
      setNextMessageCursor(page.nextCursor ?? null);
    } catch (err) {
      if (controller.signal.aborted || generation !== generationRef.current || requestId !== messageRequestRef.current) return;
      setMessagesError(errorText(err));
    } finally {
      if (generation === generationRef.current && requestId === messageRequestRef.current) setMessagesLoading(false);
    }
  }, [sessionId, accountId, enabled]);

  const loadOlderMessages = useCallback(async () => {
    const conversationId = selectedIdRef.current;
    const before = nextCursorRef.current;
    if (!conversationId || !before || olderLoading || messagesLoading || !sessionId || !accountId) return;
    const generation = generationRef.current;
    const requestId = ++messageRequestRef.current;
    const controller = new AbortController();
    messageAbortRef.current = controller;
    setOlderLoading(true);
    setMessagesError(null);
    try {
      const page = await listCloudMessages({
        conversationId,
        before,
        accountId, sessionId,
        signal: controller.signal
      });
      if (generation !== generationRef.current || requestId !== messageRequestRef.current) return;
      setMessages((prev) => {
        const seen = new Set(prev.map((message) => message.id));
        return [...(page.messages ?? []).filter((message) => !seen.has(message.id)), ...prev];
      });
      setHasMoreMessages(Boolean(page.hasMore));
      setNextMessageCursor(page.nextCursor ?? null);
    } catch (err) {
      if (controller.signal.aborted || generation !== generationRef.current || requestId !== messageRequestRef.current) return;
      setMessagesError(errorText(err));
    } finally {
      if (generation === generationRef.current && requestId === messageRequestRef.current) setOlderLoading(false);
    }
  }, [sessionId, accountId, messagesLoading, olderLoading]);

  useEffect(() => {
    if (!enabled || !sessionId || !accountId) return;
    void refresh();
    const onCloudChanged = () => void refresh();
    window.addEventListener("myagent:cloud-changed", onCloudChanged);
    return () => window.removeEventListener("myagent:cloud-changed", onCloudChanged);
  }, [sessionId, accountId, enabled, refresh]);

  // 本地删除/归档后服务端可能尚未完成上行：立即刷新并在两秒后补刷一次。
  useEffect(() => {
    let timer: number | null = null;
    const onLocalHistoryChanged = () => {
      const generation = generationRef.current;
      void refresh();
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (generation === generationRef.current) void refresh();
      }, 2_000);
    };
    window.addEventListener(CLOUD_HISTORY_REFRESH_EVENT, onLocalHistoryChanged);
    return () => {
      window.removeEventListener(CLOUD_HISTORY_REFRESH_EVENT, onLocalHistoryChanged);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [refresh]);

  const visibleItems = list.items.filter((item) => {
    // 同一台设备的会话已经出现在本地列表；缺少 deviceId 的旧数据保留并标注为云端历史。
    if (!localDeviceId || !item.deviceId) return true;
    return item.deviceId !== localDeviceId;
  });

  return {
    available,
    items: visibleItems,
    allItems: list.items,
    loading,
    loadingMore,
    error,
    hasMore: list.hasMore,
    selectedId,
    messages,
    messagesLoading,
    olderLoading,
    messagesError,
    hasMoreMessages,
    refresh,
    loadMore,
    openConversation,
    closeConversation: resetMessages,
    loadOlderMessages
  };
}

export type CloudHistoryState = ReturnType<typeof useCloudHistory>;
