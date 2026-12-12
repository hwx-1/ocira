import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudSyncStatus } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { CLOUD_HISTORY_REFRESH_EVENT } from "../lib/cloud-history-client";
import type { ChatMessageView, ChatSessionInfo } from "../lib/workspace-types";

export type CloudSyncPhase = "local" | "synced" | "syncing" | "pending" | "failed";

export interface ChatCloudSync {
  supported: boolean | null;
  status: CloudSyncStatus | null;
  phase: CloudSyncPhase;
  error: string | null;
  accountId: string | null;
  localDeviceId: string | null;
  syncNow: () => Promise<void>;
  refresh: () => Promise<void>;
}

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
  const [cloudStatus, setCloudStatus] = useState<CloudSyncStatus | null>(null);
  const [cloudUserId, setCloudUserId] = useState<string | null>(null);
  const [syncSupported, setSyncSupported] = useState<boolean | null>(null);

  const syncRequestRef = useRef(0);
  const syncTimersRef = useRef<number[]>([]);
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

  const refreshSyncStatus = useCallback(async () => {
    const requestId = ++syncRequestRef.current;
    try {
      const [status, cloud] = await Promise.all([
        daemonRpc.request<CloudSyncStatus>("history.syncStatus"),
        daemonRpc.request<{ linked: boolean; userId?: string }>("cloud.status").catch(() => null)
      ]);
      if (requestId !== syncRequestRef.current) return;
      setCloudStatus(status);
      setCloudUserId(cloud?.linked ? cloud.userId ?? null : null);
      setSyncSupported(true);
    } catch {
      if (requestId !== syncRequestRef.current) return;
      // 旧 Daemon / mock 没有该 RPC：安静降级，不影响本地聊天。
      setSyncSupported(false);
      setCloudStatus(null);
      setCloudUserId(null);
    }
  }, []);

  const syncNow = useCallback(async () => {
    if (syncSupported === false) return;
    try {
      const result = await daemonRpc.request<{ accepted: boolean; status: CloudSyncStatus }>("history.syncNow");
      if (result?.status) {
        setCloudStatus(result.status);
        setSyncSupported(true);
      } else {
        await refreshSyncStatus();
      }
      // syncNow 只调度后台上行，稍后补读最终状态。
      for (const delay of [1_500, 5_000]) {
        const timer = window.setTimeout(() => {
          void refreshSyncStatus();
          if (delay === 5_000) window.dispatchEvent(new CustomEvent(CLOUD_HISTORY_REFRESH_EVENT));
        }, delay);
        syncTimersRef.current.push(timer);
      }
    } catch {
      // 手动同步失败也不阻塞聊天；下一轮状态查询会给出简短原因。
      await refreshSyncStatus();
    }
  }, [refreshSyncStatus, syncSupported]);

  useEffect(() => {
    if (!enabled) return;
    void refreshSyncStatus();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refreshSyncStatus();
    }, 15_000);
    const onFocus = () => void refreshSyncStatus();
    const onCloudChanged = () => {
      // 先撤下旧账号 ID 与缓存视图，再向引擎确认新会话，避免退出/换号后的短暂串号。
      setCloudStatus(null);
      setCloudUserId(null);
      void refreshSyncStatus();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("myagent:cloud-changed", onCloudChanged);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("myagent:cloud-changed", onCloudChanged);
      syncRequestRef.current++;
      for (const pending of syncTimersRef.current.splice(0)) window.clearTimeout(pending);
    };
  }, [enabled, refreshSyncStatus]);

  const pendingCount = cloudStatus
    ? cloudStatus.pendingConversations + cloudStatus.pendingTasks + cloudStatus.pendingEvents
    : 0;
  const syncPhase: CloudSyncPhase = !cloudStatus?.linked
    ? "local"
    : cloudStatus.lastError
      ? "failed"
      : cloudStatus.syncing
        ? "syncing"
        : pendingCount > 0
          ? "pending"
          : "synced";
  const syncError = cloudStatus?.lastError
    ? cloudStatus.lastError.replace(/^(Error:\s*)+/i, "").slice(0, 120)
    : null;
  const cloudAccountId = cloudStatus?.linked ? cloudUserId : null;
  const localDeviceId = cloudStatus?.installationId ?? null;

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

  const notifyCloudHistoryChanged = useCallback(() => {
    window.dispatchEvent(new CustomEvent(CLOUD_HISTORY_REFRESH_EVENT));
    window.setTimeout(() => void refreshSyncStatus(), 1_000);
  }, [refreshSyncStatus]);

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      await daemonRpc.request("chat.renameSession", { sessionId, title });
      void refreshSessions().catch(() => undefined);
      notifyCloudHistoryChanged();
    },
    [refreshSessions, notifyCloudHistoryChanged]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      await daemonRpc.request("chat.deleteSession", { sessionId });
      if (activeIdRef.current === sessionId) {
        setActiveId(null);
        setMessages([]);
      }
      void refreshSessions().catch(() => undefined);
      notifyCloudHistoryChanged();
    },
    [refreshSessions, notifyCloudHistoryChanged]
  );

  const archiveSession = useCallback(
    async (sessionId: string) => {
      await daemonRpc.request("chat.archiveSession", { sessionId });
      if (activeIdRef.current === sessionId) {
        setActiveId(null);
        setMessages([]);
      }
      void refreshSessions().catch(() => undefined);
      notifyCloudHistoryChanged();
      window.dispatchEvent(new CustomEvent("myagent:archived-changed"));
    },
    [refreshSessions, notifyCloudHistoryChanged]
  );

  const cloudSync: ChatCloudSync = {
    supported: syncSupported,
    status: cloudStatus,
    phase: syncPhase,
    error: syncError,
    accountId: cloudAccountId,
    localDeviceId,
    syncNow,
    refresh: refreshSyncStatus
  };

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
    refreshSessions,
    cloudSync
  };
}