import { useCallback, useEffect, useRef, useState } from "react";
import { isBotCreatedKickoff, type BotTaskCreatedResult, type CloudSyncStatus } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import type { ChatMessageView, ChatSessionInfo } from "../lib/workspace-types";
import { CLOUD_HISTORY_REFRESH_EVENT } from "../lib/cloud-history-client";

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

interface ChatTurn {
  kind: "chat";
  requestId: string;
  chatId?: string;
  cancelRequested?: boolean;
}

type PendingTurn = ChatTurn | { kind: "task"; taskStateChanged: boolean };

const TASK_STATE_EVENTS = new Set(["task.queued", "task.started", "task.finished", "approval.required", "approval.resolved"]);

function sameImages(a?: string[], b?: string[]) {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((img, idx) => img === right[idx]);
}

export function useChat(enabled: boolean, botId?: string) {
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [sending, setSending] = useState<"chat" | "task" | null>(null);
  const [thinking, setThinking] = useState("");
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const [thinkingDurationMs, setThinkingDurationMs] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [cloudStatus, setCloudStatus] = useState<CloudSyncStatus | null>(null);
  const [cloudUserId, setCloudUserId] = useState<string | null>(null);
  const [syncSupported, setSyncSupported] = useState<boolean | null>(null);

  const syncRequestRef = useRef(0);
  const syncTimersRef = useRef<number[]>([]);

  const activeIdRef = useRef<string | null>(null);
  const pending = useRef<PendingTurn | null>(null);
  const thinkingStartRef = useRef<number | null>(null);
  const historyVersion = useRef(0);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const setSession = useCallback((sessionId: string | null) => {
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
  }, []);

  const refreshSessions = useCallback(async () => {
    const list = await daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { botId, limit: 100 });
    setSessions(list);
  }, [botId]);

  const refreshSyncStatus = useCallback(async () => {
    const requestId = ++syncRequestRef.current;
    try {
      const [status, cloud] = await Promise.all([
        daemonRpc.request<CloudSyncStatus>("history.syncStatus"),
        daemonRpc.request<{ linked: boolean; userId?: string }>("cloud.status").catch(() => null)
      ]);
      if (requestId !== syncRequestRef.current) return;
      // 旧 Daemon 可能对未知方法返回空对象：没有 installationId 即视为未实现。
      if (!status || typeof status.installationId !== "string") {
        setSyncSupported(false);
        setCloudStatus(null);
        setCloudUserId(null);
        return;
      }
      setCloudStatus(status);
      setCloudUserId(cloud?.linked ? cloud.userId ?? null : null);
      setSyncSupported(true);
    } catch {
      if (requestId !== syncRequestRef.current) return;
      // 旧 Daemon / mock 没有该 RPC：安静降级为本地模式，不影响本地聊天。
      setSyncSupported(false);
      setCloudStatus(null);
      setCloudUserId(null);
    }
  }, []);

  const syncNow = useCallback(async () => {
    if (syncSupported === false) return;
    try {
      const result = await daemonRpc.request<{ accepted?: boolean; status?: CloudSyncStatus }>("history.syncNow");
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
      for (const pendingTimer of syncTimersRef.current.splice(0)) window.clearTimeout(pendingTimer);
    };
  }, [enabled, refreshSyncStatus]);

  const pendingSyncCount = cloudStatus
    ? cloudStatus.pendingConversations + cloudStatus.pendingTasks + cloudStatus.pendingEvents
    : 0;
  const syncPhase: CloudSyncPhase = !cloudStatus?.linked
    ? "local"
    : cloudStatus.lastError
      ? "failed"
      : cloudStatus.syncing
        ? "syncing"
        : pendingSyncCount > 0
          ? "pending"
          : "synced";
  const syncError = cloudStatus?.lastError
    ? cloudStatus.lastError.replace(/^(Error:\s*)+/i, "").slice(0, 120)
    : null;

  const loadHistory = useCallback(async (sessionId: string, quiet = false) => {
    const version = ++historyVersion.current;
    if (!quiet) setLoadingHistory(true);
    try {
      const res = await daemonRpc.request<{ messages: ChatMessageView[] }>("chat.history", { sessionId, limit: 200 });
      if (version === historyVersion.current && sessionId === activeIdRef.current) setMessages(res.messages);
    } catch (err) {
      if (version === historyVersion.current && sessionId === activeIdRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (version === historyVersion.current) setLoadingHistory(false);
    }
  }, []);

  const selectSession = useCallback((sessionId: string) => {
    if (pending.current) return;
    setSession(sessionId);
    setMessages([]);
    setThinking("");
    thinkingStartRef.current = null;
    setTurnStartedAt(null);
    setThinkingDurationMs(undefined);
    setError(null);
    void loadHistory(sessionId);
  }, [loadHistory, setSession]);

  const newSession = useCallback(() => {
    if (pending.current) return;
    historyVersion.current += 1;
    setSession(null);
    setMessages([]);
    setThinking("");
    thinkingStartRef.current = null;
    setTurnStartedAt(null);
    setThinkingDurationMs(undefined);
    setError(null);
    setLoadingHistory(false);
  }, [setSession]);

  useEffect(() => {
    if (!enabled) {
      if (pending.current) {
        pending.current = null;
        setSending(null);
        setMessages((prev) => prev.filter((message) => message.id >= 0));
        setError("连接已断开");
      }
      return;
    }
    void refreshSessions().catch(() => undefined);
    if (activeIdRef.current) void loadHistory(activeIdRef.current);

    const unsubscribe = daemonRpc.onEvent((event) => {
      const type = String(event.type ?? "");
      if (type === "chat.session.updated" && botId && event.botId === botId) {
        void refreshSessions().catch(() => undefined);
        const current = activeIdRef.current;
        if (current && current === event.sessionId && !pending.current) void loadHistory(current, true);
        return;
      }
      if (botId && TASK_STATE_EVENTS.has(type)) {
        if (pending.current?.kind === "task") pending.current.taskStateChanged = true;
        const current = activeIdRef.current;
        if (current && !pending.current && messagesRef.current.some((message) => message.task?.id === event.taskId)) {
          void loadHistory(current, true);
        }
        return;
      }
      if (type !== "chat.delta" && type !== "chat.thinking" && type !== "chat.done" && type !== "chat.error") return;
      const turn = pending.current;
      if (turn?.kind !== "chat") return;
      const eventChatId = typeof event.chatId === "string" ? event.chatId : undefined;
      if (typeof event.requestId === "string") {
        if (event.requestId !== turn.requestId) return;
      } else if (botId || (turn.chatId && turn.chatId !== eventChatId)) {
        return;
      }
      turn.chatId = eventChatId ?? turn.chatId;
      const sessionId = typeof event.sessionId === "string" ? event.sessionId : activeIdRef.current;
      if (sessionId) setSession(sessionId);

      if (type === "chat.thinking") {
        const delta = String(event.delta ?? "");
        if (delta) {
          if (thinkingStartRef.current === null) thinkingStartRef.current = Date.now();
          setThinking((prev) => prev + delta);
        }
        return;
      }

      if (type === "chat.delta") {
        const delta = String(event.delta ?? "");
        if (thinkingStartRef.current !== null) {
          setThinkingDurationMs(Date.now() - thinkingStartRef.current);
          thinkingStartRef.current = null;
        }
        setMessages((prev) => {
          const last = prev.at(-1);
          return last?.id === -1
            ? [...prev.slice(0, -1), { ...last, content: last.content + delta }]
            : [...prev, { id: -1, sessionId: sessionId ?? "", role: "assistant", content: delta, createdAt: Date.now() }];
        });
        return;
      }

      if (thinkingStartRef.current !== null) {
        setThinkingDurationMs(Date.now() - thinkingStartRef.current);
        thinkingStartRef.current = null;
      }
      pending.current = null;
      setSending(null);
      if (type === "chat.error") {
        setError(String(event.message ?? "对话失败"));
        setMessages((prev) => prev.filter((message) => message.id !== -1));
      }
      if (sessionId) void loadHistory(sessionId, true);
      void refreshSessions().catch(() => undefined);
    });
    return unsubscribe;
  }, [enabled, botId, refreshSessions, loadHistory, setSession]);

  const send = useCallback(async (
    text: string,
    images: string[],
    preferredModelId?: string,
    expertId?: string,
    options?: { retry?: boolean; summonedBotId?: string; skillIds?: string[] }
  ) => {
    const trimmed = text.trim();
    if (pending.current || (!trimmed && !images.length)) return false;
    const turn: ChatTurn = { kind: "chat", requestId: globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) };
    pending.current = turn;
    historyVersion.current += 1;
    setError(null);
    setThinking("");
    thinkingStartRef.current = null;
    setTurnStartedAt(Date.now());
    setThinkingDurationMs(undefined);
    setSending("chat");
    const content = images.length
      ? [
          ...(trimmed ? [{ type: "text" as const, text: trimmed }] : []),
          ...images.map((image) => ({ type: "image" as const, image }))
        ]
      : trimmed;
    const kickoff = botId && isBotCreatedKickoff(trimmed);
    const reuseLastUser = Boolean(kickoff || options?.retry);
    setMessages((prev) => {
      const last = prev.at(-1);
      if (reuseLastUser && last?.role === "user" && last.content === trimmed && sameImages(last.images, images)) return prev;
      return [...prev, {
        id: -2, sessionId: activeIdRef.current ?? "", role: "user", content: trimmed,
        images: images.length ? images : undefined, createdAt: Date.now()
      }];
    });

    try {
      const res = await daemonRpc.request<{ chatId: string; sessionId: string }>("chat.send", {
        messages: [{ role: "user", content }],
        sessionId: activeIdRef.current ?? undefined,
        preferredModelId: preferredModelId || undefined,
        strict: botId && preferredModelId ? true : undefined,
        expertId: !botId && expertId ? expertId : undefined,
        botId,
        summonedBotId: options?.summonedBotId || undefined,
        skillIds: options?.skillIds && options.skillIds.length > 0 ? options.skillIds : undefined,
        requestId: turn.requestId,
        retry: options?.retry ? true : undefined
      });
      if (pending.current === turn) {
        turn.chatId = res.chatId;
        setSession(res.sessionId);
        if (turn.cancelRequested) void daemonRpc.request("chat.cancel", { chatId: res.chatId }).catch(() => undefined);
      }
      return true;
    } catch (err) {
      if (pending.current === turn) {
        pending.current = null;
        setSending(null);
        setError(err instanceof Error ? err.message : String(err));
        // 引导消息没有输入框草稿，RPC 未受理时也保留它供用户重试。
        if (!kickoff) setMessages((prev) => prev.filter((message) => message.id !== -2));
      }
      return false;
    }
  }, [botId, setSession]);

  const dispatch = useCallback(async (prompt: string, projectPath: string, skillIds?: string[]) => {
    if (!botId || pending.current) return false;
    const turn: PendingTurn = { kind: "task", taskStateChanged: false };
    pending.current = turn;
    historyVersion.current += 1;
    setSending("task");
    setError(null);
    try {
      const res = await daemonRpc.request<BotTaskCreatedResult>("bot.task.create", {
        botId,
        prompt,
        projectPath,
        sessionId: activeIdRef.current ?? undefined,
        skillIds: skillIds && skillIds.length > 0 ? skillIds : undefined
      });
      if (pending.current === turn) {
        setSession(res.sessionId);
        await loadHistory(res.sessionId);
        if (turn.taskStateChanged && pending.current === turn) void loadHistory(res.sessionId, true);
      }
      void refreshSessions().catch(() => undefined);
      return true;
    } catch (err) {
      if (pending.current === turn) setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (pending.current === turn) {
        pending.current = null;
        setSending(null);
      }
    }
  }, [botId, loadHistory, refreshSessions, setSession]);

  const cancel = useCallback(async () => {
    const turn = pending.current;
    if (turn?.kind !== "chat") return;
    turn.cancelRequested = true;
    if (turn.chatId) await daemonRpc.request("chat.cancel", { chatId: turn.chatId }).catch(() => undefined);
  }, []);

  const changeSession = useCallback(async (method: string, sessionId: string, title?: string) => {
    if (pending.current) return;
    setError(null);
    try {
      await daemonRpc.request(method, { sessionId, title });
      if (method !== "chat.renameSession" && activeIdRef.current === sessionId) newSession();
      void refreshSessions().catch(() => undefined);
      if (method === "chat.archiveSession") window.dispatchEvent(new CustomEvent("myagent:archived-changed"));
      // 本地会话变更后云端可能需要上行：通知云端历史刷新，并稍后补读同步状态。
      if (method !== "chat.sessions") {
        window.dispatchEvent(new CustomEvent(CLOUD_HISTORY_REFRESH_EVENT));
        window.setTimeout(() => void refreshSyncStatus(), 1_000);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [newSession, refreshSessions, refreshSyncStatus]);

  const cloudSync: ChatCloudSync = {
    supported: syncSupported,
    status: cloudStatus,
    phase: syncPhase,
    error: syncError,
    accountId: cloudStatus?.linked ? cloudUserId : null,
    localDeviceId: cloudStatus?.installationId ?? null,
    syncNow,
    refresh: refreshSyncStatus
  };

  return {
    sessions,
    activeId,
    messages,
    thinking,
    turnStartedAt,
    thinkingDurationMs,
    streaming: sending === "chat",
    dispatching: sending === "task",
    error,
    loadingHistory,
    send,
    dispatch,
    cancel,
    selectSession,
    newSession,
    renameSession: (sessionId: string, title: string) => changeSession("chat.renameSession", sessionId, title),
    deleteSession: (sessionId: string) => changeSession("chat.deleteSession", sessionId),
    archiveSession: (sessionId: string) => changeSession("chat.archiveSession", sessionId),
    refreshSessions,
    cloudSync
  };
}
