import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CloudConversationSummary } from "../lib/types";
import { useSession } from "./session";

/**
 * 对话会话状态：活跃/归档两套分页列表共享给首页、抽屉与历史页。
 * 列表只读云端历史；当前会话的发送仍走 /v1/ai/chat/completions。
 */

type ConversationScope = "active" | "archived";

interface ConversationPageState {
  items: CloudConversationSummary[];
  hasMore: boolean;
  cursor: string | null;
}

const EMPTY_PAGE: ConversationPageState = { items: [], hasMore: false, cursor: null };

interface ChatContextValue {
  conversations: CloudConversationSummary[];
  archivedConversations: CloudConversationSummary[];
  refreshing: boolean;
  refreshingArchived: boolean;
  loadingMore: boolean;
  loadingMoreArchived: boolean;
  hasMore: boolean;
  archivedHasMore: boolean;
  error: string | null;
  clearError: () => void;
  refresh: (archived?: boolean) => Promise<void>;
  loadMore: (archived?: boolean) => Promise<void>;
  setArchived: (conversationId: string, archived: boolean) => Promise<void>;
  remove: (conversationId: string) => Promise<void>;
  activeId: string | null;
  /** 每次从列表打开会话时递增，对话页据此重新拉取云端消息 */
  openSeq: number;
  open: (conversationId: string | null) => void;
  /** 新会话首次发送成功后回填 id，不触发消息重载 */
  bind: (conversationId: string) => void;
}

const ChatContext = createContext<ChatContextValue | null>(null);

function mergeById(
  current: CloudConversationSummary[],
  incoming: CloudConversationSummary[],
  prepend = false
): CloudConversationSummary[] {
  const byId = new Map<string, CloudConversationSummary>();
  const ordered = prepend ? [...incoming, ...current] : [...current, ...incoming];
  for (const item of ordered) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return [...byId.values()];
}

export function ChatProvider({ children }: { children: ReactNode }) {
  const { api, session } = useSession();
  const [activePage, setActivePage] = useState<ConversationPageState>(EMPTY_PAGE);
  const [archivedPage, setArchivedPage] = useState<ConversationPageState>(EMPTY_PAGE);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingArchived, setRefreshingArchived] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingMoreArchived, setLoadingMoreArchived] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openSeq, setOpenSeq] = useState(0);

  const activeRef = useRef(activePage);
  const archivedRef = useRef(archivedPage);
  activeRef.current = activePage;
  archivedRef.current = archivedPage;
  const refreshSeq = useRef<Record<ConversationScope, number>>({ active: 0, archived: 0 });
  const loadingMoreRef = useRef<Record<ConversationScope, boolean>>({ active: false, archived: false });

  const refresh = useCallback(
    async (archived = false) => {
      if (!session) return;
      const scope: ConversationScope = archived ? "archived" : "active";
      const requestId = ++refreshSeq.current[scope];
      if (archived) setRefreshingArchived(true);
      else setRefreshing(true);
      try {
        const page = await api.fetchConversationPage({ archived, limit: 50 });
        if (refreshSeq.current[scope] !== requestId) return;
        const next = { items: page.conversations, hasMore: page.hasMore, cursor: page.nextCursor };
        if (archived) setArchivedPage(next);
        else setActivePage(next);
        setError(null);
      } catch (err) {
        if (refreshSeq.current[scope] === requestId) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (refreshSeq.current[scope] === requestId) {
          if (archived) setRefreshingArchived(false);
          else setRefreshing(false);
        }
      }
    },
    [api, session]
  );

  const loadMore = useCallback(
    async (archived = false) => {
      const scope: ConversationScope = archived ? "archived" : "active";
      const current = archived ? archivedRef.current : activeRef.current;
      if (!session || !current.hasMore || !current.cursor || loadingMoreRef.current[scope]) return;
      const requestId = refreshSeq.current[scope];
      loadingMoreRef.current[scope] = true;
      if (archived) setLoadingMoreArchived(true);
      else setLoadingMore(true);
      try {
        const page = await api.fetchConversationPage({
          archived,
          limit: 50,
          cursor: current.cursor
        });
        // 期间发生过下拉刷新时，丢弃基于旧首页的翻页结果，避免覆盖新列表。
        if (refreshSeq.current[scope] !== requestId) return;
        const next: ConversationPageState = {
          items: mergeById(current.items, page.conversations),
          hasMore: page.hasMore,
          cursor: page.nextCursor
        };
        if (archived) setArchivedPage(next);
        else setActivePage(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        loadingMoreRef.current[scope] = false;
        if (archived) setLoadingMoreArchived(false);
        else setLoadingMore(false);
      }
    },
    [api, session]
  );

  const setArchived = useCallback(
    async (conversationId: string, archived: boolean) => {
      await api.setConversationArchived(conversationId, archived);
      const move = (item: CloudConversationSummary): CloudConversationSummary =>
        item.id === conversationId
          ? { ...item, archivedAt: archived ? Date.now() : null }
          : item;
      const activeItem = activeRef.current.items.find((item) => item.id === conversationId);
      const archivedItem = archivedRef.current.items.find((item) => item.id === conversationId);
      if (archived) {
        setActivePage((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== conversationId) }));
        const moving = activeItem ? move(activeItem) : archivedItem ? move(archivedItem) : null;
        if (moving) {
          setArchivedPage((prev) => ({ ...prev, items: mergeById([moving], prev.items, true) }));
        }
      } else {
        setArchivedPage((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== conversationId) }));
        const moving = archivedItem ? move(archivedItem) : activeItem ? move(activeItem) : null;
        if (moving) {
          setActivePage((prev) => ({ ...prev, items: mergeById([moving], prev.items, true) }));
        }
      }
    },
    [api]
  );

  const remove = useCallback(
    async (conversationId: string) => {
      await api.deleteConversation(conversationId);
      setActivePage((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== conversationId) }));
      setArchivedPage((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== conversationId) }));
      setActiveId((current) => {
        if (current !== conversationId) return current;
        // 正在看的会话被删除：清空当前会话并让对话页重载成新对话
        setOpenSeq((seq) => seq + 1);
        return null;
      });
    },
    [api]
  );

  const open = useCallback((conversationId: string | null) => {
    setActiveId(conversationId);
    setOpenSeq((seq) => seq + 1);
  }, []);

  const bind = useCallback((conversationId: string) => setActiveId(conversationId), []);
  const clearError = useCallback(() => setError(null), []);

  // 退出登录：丢弃两套分页与当前会话，避免换号后短暂串号。
  useEffect(() => {
    if (session) return;
    refreshSeq.current.active += 1;
    refreshSeq.current.archived += 1;
    setActivePage(EMPTY_PAGE);
    setArchivedPage(EMPTY_PAGE);
    setActiveId(null);
    setError(null);
  }, [session]);

  const value = useMemo<ChatContextValue>(
    () => ({
      conversations: activePage.items,
      archivedConversations: archivedPage.items,
      refreshing,
      refreshingArchived,
      loadingMore,
      loadingMoreArchived,
      hasMore: activePage.hasMore,
      archivedHasMore: archivedPage.hasMore,
      error,
      clearError,
      refresh,
      loadMore,
      setArchived,
      remove,
      activeId,
      openSeq,
      open,
      bind
    }),
    [
      activePage,
      archivedPage,
      refreshing,
      refreshingArchived,
      loadingMore,
      loadingMoreArchived,
      error,
      clearError,
      refresh,
      loadMore,
      setArchived,
      remove,
      activeId,
      openSeq,
      open,
      bind
    ]
  );

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChat(): ChatContextValue {
  const value = useContext(ChatContext);
  if (!value) throw new Error("useChat 必须在 ChatProvider 内使用");
  return value;
}
