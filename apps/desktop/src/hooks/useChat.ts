import { useCallback, useEffect, useRef, useState } from "react";
import { daemonRpc } from "../lib/daemon-rpc";
import type { ChatMessageView, ChatSessionInfo } from "../lib/workspace-types";

/**
 * 多轮对话管理：会话列表 / 历史回放 / 流式续聊 / 图片识图。
 * 事实来源为 daemon 持久化会话（chat.sessions / chat.history），
 * 流式增量仅做展示态拼接，done 后以 DB 历史为准。
 */
export function useChat(enabled: boolean) {
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const chatIdRef = useRef<string | null>(null);
  /** 请求已发出、但 chatId 尚未回到前端：这期间到达的 chat.* 事件也必须接收 */
  const sendingRef = useRef(false);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;

  const refreshSessions = useCallback(async () => {
    const list = await daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { limit: 100 });
    setSessions(list);
  }, []);

  const loadHistory = useCallback(async (sessionId: string) => {
    setLoadingHistory(true);
    try {
      const res = await daemonRpc.request<{ messages: ChatMessageView[] }>("chat.history", { sessionId, limit: 200 });
      setMessages(res.messages);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  const selectSession = useCallback(
    (sessionId: string) => {
      if (streamingRef.current) return;
      setActiveId(sessionId);
      setError(null);
      void loadHistory(sessionId);
    },
    [loadHistory]
  );

  const newSession = useCallback(() => {
    if (streamingRef.current) return;
    setActiveId(null);
    setMessages([]);
    setError(null);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refreshSessions().catch(() => undefined);

    const unsub = daemonRpc.onEvent((ev) => {
      const type = String(ev.type ?? "");
      if (!type.startsWith("chat.")) return;
      // 引擎会在同一批 stdout 里连续写出 chat.send 响应与首批 delta/done，
      // 事件可能先于 invoke 响应到达；此时 chatId 还没回到前端，不能丢弃。
      const eventChatId = typeof ev.chatId === "string" ? ev.chatId : "";
      if (chatIdRef.current) {
        if (eventChatId && eventChatId !== chatIdRef.current) return;
      } else {
        if (!sendingRef.current) return;
        // 先到的事件直接认领本轮 chatId，后续响应/取消都以它为准
        if (eventChatId) chatIdRef.current = eventChatId;
      }
      const sessionId = typeof ev.sessionId === "string" ? ev.sessionId : activeIdRef.current;

      if (type === "chat.delta") {
        const delta = String(ev.delta ?? "");
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "assistant" && last.id === -1) {
            return [...prev.slice(0, -1), { ...last, content: last.content + delta }];
          }
          return [
            ...prev,
            { id: -1, sessionId: sessionId ?? "", role: "assistant", content: delta, createdAt: Date.now() }
          ];
        });
      }
      if (type === "chat.done") {
        setStreaming(false);
        sendingRef.current = false;
        chatIdRef.current = null;
        if (sessionId) {
          setActiveId(sessionId);
          void loadHistory(sessionId).catch(() => undefined);
        }
        void refreshSessions().catch(() => undefined);
      }
      if (type === "chat.error") {
        setStreaming(false);
        sendingRef.current = false;
        chatIdRef.current = null;
        setError(String(ev.message ?? "对话失败"));
        setMessages((prev) => (prev[prev.length - 1]?.id === -1 ? prev.slice(0, -1) : prev));
        void refreshSessions().catch(() => undefined);
      }
    });
    return unsub;
  }, [enabled, refreshSessions, loadHistory]);

  /** 发送本轮消息（可携带图片 dataURL）；sessionId 缺省时 daemon 新建会话 */
  const send = useCallback(
    async (text: string, images: string[], preferredModelId?: string) => {
      if (streamingRef.current) return;
      const trimmed = text.trim();
      if (!trimmed && images.length === 0) return;
      setError(null);
      setStreaming(true);
      // 新一轮对话：chatId 由响应或首批事件回填，事件先到也能被认领
      chatIdRef.current = null;
      sendingRef.current = true;

      const content =
        images.length > 0
          ? [
              ...(trimmed ? [{ type: "text" as const, text: trimmed }] : []),
              ...images.map((image) => ({ type: "image" as const, image }))
            ]
          : trimmed;

      // 乐观展示用户消息
      setMessages((prev) => [
        ...prev,
        {
          id: -2,
          sessionId: activeIdRef.current ?? "",
          role: "user",
          content: trimmed,
          images: images.length > 0 ? images : undefined,
          createdAt: Date.now()
        }
      ]);

      try {
        const res = await daemonRpc.request<{ chatId: string; sessionId: string }>("chat.send", {
          messages: [{ role: "user", content }],
          sessionId: activeIdRef.current ?? undefined,
          preferredModelId: preferredModelId || undefined
        });
        // 极快的整段回复可能在响应前就推完 delta/done，此时不再回填已结束的 chatId
        if (sendingRef.current) chatIdRef.current = res.chatId;
        setActiveId(res.sessionId);
      } catch (err) {
        setStreaming(false);
        sendingRef.current = false;
        chatIdRef.current = null;
        setError(err instanceof Error ? err.message : String(err));
        setMessages((prev) => (prev[prev.length - 1]?.id === -2 ? prev.slice(0, -1) : prev));
      }
    },
    []
  );

  const cancel = useCallback(async () => {
    if (!chatIdRef.current) return;
    await daemonRpc.request("chat.cancel", { chatId: chatIdRef.current }).catch(() => undefined);
  }, []);

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      await daemonRpc.request("chat.renameSession", { sessionId, title });
      void refreshSessions().catch(() => undefined);
    },
    [refreshSessions]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      await daemonRpc.request("chat.deleteSession", { sessionId });
      if (activeIdRef.current === sessionId) {
        setActiveId(null);
        setMessages([]);
      }
      void refreshSessions().catch(() => undefined);
    },
    [refreshSessions]
  );

  const archiveSession = useCallback(
    async (sessionId: string) => {
      await daemonRpc.request("chat.archiveSession", { sessionId });
      if (activeIdRef.current === sessionId) {
        setActiveId(null);
        setMessages([]);
      }
      void refreshSessions().catch(() => undefined);
      window.dispatchEvent(new CustomEvent("myagent:archived-changed"));
    },
    [refreshSessions]
  );

  return {
    sessions,
    activeId,
    messages,
    streaming,
    error,
    loadingHistory,
    send,
    cancel,
    selectSession,
    newSession,
    renameSession,
    deleteSession,
    archiveSession,
    refreshSessions
  };
}