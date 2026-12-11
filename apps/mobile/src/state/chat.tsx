import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { ChatConversationSummary } from "../lib/types";
import { useSession } from "./session";

/**
 * 对话会话状态：会话列表与「当前打开的会话」在这里共享，
 * 列表页选完会话后回到对话页，由 openSeq 触发一次消息重载。
 */

interface ChatContextValue {
  conversations: ChatConversationSummary[];
  refreshing: boolean;
  refresh: () => Promise<void>;
  remove: (conversationId: string) => Promise<void>;
  activeId: string | null;
  /** 每次从列表打开会话时递增，对话页据此重新拉取云端消息 */
  openSeq: number;
  open: (conversationId: string | null) => void;
  /** 新会话首次发送成功后回填 id，不触发消息重载 */
  bind: (conversationId: string) => void;
}

const ChatContext = createContext<ChatContextValue | null>(null);

export function ChatProvider({ children }: { children: ReactNode }) {
  const { api, session } = useSession();
  const [conversations, setConversations] = useState<ChatConversationSummary[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openSeq, setOpenSeq] = useState(0);

  const refresh = useCallback(async () => {
    if (!session) return;
    setRefreshing(true);
    try {
      setConversations(await api.fetchConversations());
    } catch {
      // 列表刷新失败不打断进行中的对话
    } finally {
      setRefreshing(false);
    }
  }, [api, session]);

  const remove = useCallback(
    async (conversationId: string) => {
      await api.deleteConversation(conversationId);
      setConversations((prev) => prev.filter((item) => item.id !== conversationId));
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

  const value = useMemo<ChatContextValue>(
    () => ({ conversations, refreshing, refresh, remove, activeId, openSeq, open, bind }),
    [conversations, refreshing, refresh, remove, activeId, openSeq, open, bind]
  );

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChat(): ChatContextValue {
  const value = useContext(ChatContext);
  if (!value) throw new Error("useChat 必须在 ChatProvider 内使用");
  return value;
}
