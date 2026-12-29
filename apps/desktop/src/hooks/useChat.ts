import { useConfirmAction } from "../components/ConfirmAction";
import { activeAgent, mergeAgentRun, retryableAgent } from "../lib/named-agent";
import type { ChatTurnTarget, NamedAgentRun } from "@myagent/protocol-sdk";
import { chatProjectMismatch, outgoingChatProject } from "../lib/chat-project";
import { projectModelKey, useModelPreferences, withChoice } from "../lib/model-preferences";
import { t } from "../lib/i18n";
import { startReplyTiming } from "../lib/reply-timing";
import { useCallback, useEffect, useRef, useState } from "react";
import { isBotCreatedKickoff, type AttachmentInfo, type BotTaskCreatedResult, type CloudSyncStatus, type ReasoningEffort } from "@myagent/protocol-sdk";
import { advanceReply, type ReplyProgress } from "../lib/reply-progress";
import { applyCommittedChat, parseCommittedChat, snapshotReply } from "../lib/chat-finalization";
import { createChatStream, createReplyText, type ReplyMessage } from "../lib/chat-stream";
import { daemonRpc } from "../lib/daemon-rpc";
import type { ChatMessageView, ChatSessionInfo } from "../lib/workspace-types";
import { MAX_COMPOSER_ATTACHMENTS } from "../lib/document-attachments";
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
  replacement?: { original: ChatMessageView[]; target: ChatTurnTarget; text: string };
  kind: "chat";
  initialModelId?: string;
  requestId: string;
  chatId?: string;
  cancelRequested?: boolean;
  stream: ReturnType<typeof createChatStream>;
  timing: ReturnType<typeof startReplyTiming>;
  progress: ReplyProgress;
  images: string[];
  attachments?: AttachmentInfo[];
}

/** 普通对话的可选参数：召唤 Bot / Skill、重试、以及 AI 生成素材落盘的项目目录 */
export interface ChatSendOptions {
  replacement?: ChatTurnTarget;
  reasoningEffort?: ReasoningEffort;
  attachments?: AttachmentInfo[];
  retry?: boolean;
  summonedBotId?: string;
  skillIds?: string[];
  /** 当前打开的项目目录：AI 生成的素材（图片/图标/PDF 等）会写进该项目的 myagent-assets/ */
  projectPath?: string;
}

export interface QueuedChatMessage {
  id: string;
  text: string;
  images: string[];
  preferredModelId?: string;
  expertId?: string;
  options?: ChatSendOptions;
  createdAt: number;
}

type PendingTurn = ChatTurn | { kind: "task"; taskStateChanged: boolean };

const TASK_STATE_EVENTS = new Set(["task.queued", "task.started", "task.finished", "task.artifact_created", "approval.required", "approval.resolved"]);

function sameImages(a?: string[], b?: string[]) {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((img, idx) => img === right[idx]);
}

export function useChat(enabled: boolean, botId?: string, options?: { fixedSession?: boolean; owner?: string; project?: string }) {
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const confirmAction = useConfirmAction(JSON.stringify([options?.owner, botId, enabled, activeId]));
  const [modelChoices, setModelChoices] = useModelPreferences(options?.owner, "chat");
  const modelKey = activeId ? "chat:" + activeId : projectModelKey(options?.project ?? "");
  const modelId = modelChoices.get(modelKey) ?? "";
  const setModelId = (id: string) => setModelChoices(prev => withChoice(prev, modelKey, id));
  const [historyProject, setHistoryProject] = useState<{ sessionId: string; path: string | null } | null>(null);
  const [messages, setMessages] = useState<ReplyMessage[]>([]);
  const [failedEdit, setFailedEdit] = useState<{ target: ChatTurnTarget; text: string }>();
  const restoreEdit = useCallback((change: NonNullable<ChatTurn["replacement"]>) => {
    setMessages(change.original);
    setFailedEdit({ text: change.text, target: change.target });
  }, []);
  const [queuedMessages, setQueuedMessages] = useState<QueuedChatMessage[]>([]);
  const [sending, setSending] = useState<"chat" | "task" | null>(null);
  const [progress, setProgress] = useState<ReplyProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [cloudStatus, setCloudStatus] = useState<CloudSyncStatus | null>(null);
  const [cloudUserId, setCloudUserId] = useState<string | null>(null);
  const [syncSupported, setSyncSupported] = useState<boolean | null>(null);

  const syncRequestRef = useRef(0);
  const syncTimersRef = useRef<number[]>([]);

  const [agentSyncError, setAgentSyncError] = useState(false);
  const agentAck = useRef<{ requestId: string; latest?: NamedAgentRun } | null>(null);
  const cancelling = useRef(new Set<string>());
  const activeIdRef = useRef<string | null>(null);
  const activeProjectPath = historyProject?.sessionId === activeId
    ? historyProject?.path : sessions.find(session => session.id === activeId)?.projectPath;
  const activeProjectRef = useRef(activeProjectPath);
  activeProjectRef.current = activeProjectPath;
  const pending = useRef<PendingTurn | null>(null);
  const historyVersion = useRef(0);
  const hydratedSession = useRef<string | null>(null);
  const settledRequest = useRef<string | undefined>(undefined);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const queuedRef = useRef(queuedMessages);
  queuedRef.current = queuedMessages;
  const immediateNextRef = useRef<QueuedChatMessage | null>(null);
  const sendNowRef = useRef<((item: QueuedChatMessage) => Promise<boolean>) | null>(null);

  const setSession = useCallback((sessionId: string | null) => {
    if (activeIdRef.current !== sessionId) {
      // Either the first push or the RPC acknowledgement can allocate the session.
      const turn = pending.current;
      if (sessionId && !activeIdRef.current && turn?.kind === "chat" && turn.initialModelId) {
        const id = turn.initialModelId;
        setModelChoices(prev => withChoice(prev, "chat:" + sessionId, id));
      }
      setFailedEdit(undefined);
      activeProjectRef.current = undefined;
      setHistoryProject(null);
      setAgentSyncError(false);
    }
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
  }, []);

  const fixedSession = options?.fixedSession ?? false;
  const refreshSessions = useCallback(async () => {
    if (fixedSession) return;
    const list = await daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { botId, limit: 100 });
    setSessions(list);
  }, [botId, fixedSession]);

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
      setFailedEdit(undefined);
      if (agentAck.current || messagesRef.current.some(message => message.agentRun)) {
        historyVersion.current++;
        if (pending.current?.kind === "chat") pending.current.stream.cancel();
        agentAck.current = null;
        pending.current = null;
        setSending(null);
        setProgress(null);
        setMessages([]);
        setQueuedMessages([]);
        setSession(null);
        setLoadingHistory(false);
        setError(null);
        void refreshSessions().catch(() => undefined);
      }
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
  }, [enabled, refreshSyncStatus, refreshSessions, setSession]);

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
      const res = await daemonRpc.request<{ messages: ChatMessageView[]; projectPath?: string | null }>("chat.history", { sessionId, limit: 200 });
      if (version === historyVersion.current && sessionId === activeIdRef.current) {
        hydratedSession.current = sessionId;
        if (typeof res.projectPath === "string" || res.projectPath === null) {
          activeProjectRef.current = res.projectPath;
          setHistoryProject({ sessionId, path: res.projectPath });
        }
        setMessages(prev => prev.reduce((rows, message) =>
          message.agentRun ? mergeAgentRun(rows, sessionId, message.agentRun) : rows, res.messages));
        setAgentSyncError(false);
      }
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
    hydratedSession.current = null;
    setSession(sessionId);
    setMessages([]);
    setQueuedMessages([]);
    immediateNextRef.current = null;
    setProgress(null);
    setError(null);
    void loadHistory(sessionId);
  }, [loadHistory, setSession]);

  const newSession = useCallback(() => {
    if (pending.current) return;
    historyVersion.current += 1;
    hydratedSession.current = null;
    setSession(null);
    setMessages([]);
    setQueuedMessages([]);
    immediateNextRef.current = null;
    setProgress(null);
    setError(null);
    setLoadingHistory(false);
  }, [setSession]);

  useEffect(() => {
    if (!enabled) {
      agentAck.current = null;
      if (pending.current) {
        if (pending.current.kind === "chat") {
          pending.current.stream.cancel();
          pending.current.timing.finish("error");
        }
        // Uncertain delivery is reconciled by reading history after auth, never by resending.
        immediateNextRef.current = null;
        const turn = pending.current;
        pending.current = null;
        setSending(null);
        if (turn.kind === "chat" && turn.replacement) restoreEdit(turn.replacement);
        else setMessages((prev) => prev.filter((message) => message.id >= 0));
        setProgress(null);
        setError("连接已断开");
      }
      return;
    }
    void refreshSessions().catch(() => undefined);
    if (activeIdRef.current) void loadHistory(activeIdRef.current);

    const unsubscribe = daemonRpc.onEvent((event) => {
      const type = String(event.type ?? "");
      if (!botId && type === "agent.run.updated") {
        const run = event.run as NamedAgentRun | undefined;
        if (!run?.sessionId || !run.requestId) return;
        const ack = agentAck.current;
        if (ack && ack.requestId === run.requestId && (!ack.latest || ack.latest.updatedAt < run.updatedAt)) {
          ack.latest = run;
        }
        if (run.sessionId === activeIdRef.current) {
          setMessages(rows => mergeAgentRun(rows, run.sessionId, run));
        }
        return;
      }
      if (type === "chat.session.updated" && botId && event.botId === botId) {
        if (typeof event.requestId === "string" && event.requestId === settledRequest.current) return;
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
      if (type !== "chat.delta" && type !== "chat.thinking" && type !== "chat.done" && type !== "chat.error" && type !== "chat.compaction" && type !== "chat.retry") return;
      const turn = pending.current;
      if (turn?.kind !== "chat") return;
      const eventChatId = typeof event.chatId === "string" ? event.chatId : undefined;
      if (typeof event.requestId === "string") {
        if (event.requestId !== turn.requestId) return;
      } else if (botId || (turn.chatId && turn.chatId !== eventChatId)) {
        return;
      }
      turn.chatId = eventChatId ?? turn.chatId;
      if (type === "chat.delta" && typeof event.delta === "string" && event.delta.trim()) turn.timing.received();
      if (type === "chat.done" || type === "chat.error") {
        turn.timing.finish(type === "chat.error" ? "error" : event.cancelled ? "cancelled" : "done", event.timing);
      }
      const sessionId = typeof event.sessionId === "string" ? event.sessionId : activeIdRef.current;
      if (sessionId && sessionId !== activeIdRef.current) setSession(sessionId);

      const advance = (step: Parameters<typeof advanceReply>[1]) => {
        const next = advanceReply(turn.progress, step, Date.now());
        if (next === turn.progress) return;
        turn.progress = next;
        setProgress(next);
      };
      if (type === "chat.compaction") {
        advance({ type: "compact", active: event.active === true });
        return;
      }
      if (type === "chat.retry") {
        advance({ type: "retry", attempt: event.attempt, waitMs: event.waitMs });
        return;
      }
      if (type === "chat.thinking") {
        // Both the current marker and a legacy text delta are just stage signals.
        if (event.active === true || event.delta) advance({ type: "reasoning" });
        return;
      }

      if (type === "chat.delta") {
        const delta = String(event.delta ?? "");
        if (!delta) return;
        const firstBody = turn.progress.firstTextAt === undefined;
        const resumed = firstBody || turn.progress.retry || turn.progress.compacting;
        // Preserve leading Markdown whitespace without counting it as visible text.
        const visible = resumed && !!delta.trim();
        if (visible) advance({ type: "text" });
        turn.stream.push(type, delta);
        if (firstBody && visible) turn.stream.flush();
        return;
      }

      if (turn.replacement && (type === "chat.error" || event.cancelled)) {
        turn.stream.cancel();
        restoreEdit(turn.replacement);
        const immediate = immediateNextRef.current;
        if (immediate) {
          immediateNextRef.current = null;
          setQueuedMessages(prev => [immediate, ...prev]);
        }
        pending.current = null;
        setSending(null);
        setProgress(null);
        setError(type === "chat.error" ? String(event.message ?? "重新回答失败") + "，原对话已保留" : "已停止，原对话已保留");
        if (sessionId) void loadHistory(sessionId, true);
        return;
      }
      if (turn.replacement) setFailedEdit(undefined);
      const committed = sessionId ? parseCommittedChat(event.committedTurn, sessionId, event.messageId) : null;
      advance({ type: "done", messageId: typeof event.messageId === "number" ? event.messageId : undefined,
        cancelled: event.cancelled === true || type === "chat.error" });
      settledRequest.current = turn.requestId;
      if (committed) turn.stream.cancel();
      else {
        turn.stream.flush();
        if (type === "chat.done") setMessages(prev => prev.map(snapshotReply));
      }
      pending.current = null;
      setSending(null);
      if (type === "chat.error" && !immediateNextRef.current) setError(String(event.message ?? "对话失败"));
      if (committed) {
        hydratedSession.current = sessionId;
        historyVersion.current += 1;
        setLoadingHistory(false);
        setMessages((prev) => applyCommittedChat(prev, committed, turn.images, turn.attachments));
      } else {
        if (type === "chat.error") setMessages((prev) => prev.filter((message) => message.id !== -1));
        if (type === "chat.done" && Array.isArray(event.artifacts) && event.artifacts.length > 0) {
          const artifacts = event.artifacts as AttachmentInfo[];
          setMessages((prev) => {
            const last = prev.at(-1);
            if (last?.id === -1) return [...prev.slice(0, -1), { ...last, artifacts }];
            return [...prev, { id: -1, sessionId: sessionId ?? "", role: "assistant", content: "", artifacts, createdAt: Date.now() }];
          });
        }
        if (sessionId) void loadHistory(sessionId, true);
      }
      void refreshSessions().catch(() => undefined);

      // 若有「一键发送」待立刻执行的消息，优先执行；否则按 FIFO 自动消耗等待队列
      // A persisted terminal event is the handoff point. Wait only for the
      // next event-loop turn, not a fixed animation delay. Legacy daemons
      // still have the history reload path.
      const nextTurnDelay = committed ? 0 : 40;
      const immediate = immediateNextRef.current;
      if (immediate) {
        immediateNextRef.current = null;
        window.setTimeout(() => void sendNowRef.current?.(immediate), nextTurnDelay);
      } else if (type === "chat.done" && queuedRef.current.length > 0) {
        const [nextItem, ...rest] = queuedRef.current;
        setQueuedMessages(rest);
        window.setTimeout(() => void sendNowRef.current?.(nextItem), nextTurnDelay);
      }
    });
    return unsubscribe;
  }, [enabled, botId, refreshSessions, loadHistory, setSession, restoreEdit]);

  // 事件订阅可能随配置变更重新绑定；仅卸载时取消当前轮的待渲染帧。
  useEffect(() => () => {
    if (pending.current?.kind === "chat") pending.current.stream.cancel();
  }, []);

  // Events are the fast path. Poll only while there are unsettled rows, never replace a
  // live ordinary chat stream with a full history reload on a lost terminal event.
  const hasLiveAgents = messages.some(row => row.agentRun && activeAgent(row.agentRun));
  useEffect(() => {
    if (!enabled || botId || !activeId || !hasLiveAgents) return;
    let stale = false;
    let polling = false;
    const refresh = async () => {
      if (polling) return;
      polling = true;
      try {
        const runs = await daemonRpc.request<NamedAgentRun[]>("agent.runs", { sessionId: activeId });
        if (stale || activeIdRef.current !== activeId) return;
        if (!Array.isArray(runs) || messagesRef.current.some(row => row.agentRun && activeAgent(row.agentRun)
          && !runs.some(run => run.id === row.agentRun!.id && run.sessionId === activeId))) throw new Error("agent.runs");
        setMessages(rows => runs.reduce((next, run) => mergeAgentRun(next, activeId, run), rows));
        setAgentSyncError(false);
      } catch {
        if (!stale && activeIdRef.current === activeId) setAgentSyncError(true);
      } finally {
        polling = false;
      }
    };
    const timer = window.setInterval(() => void refresh(), 6000);
    return () => { stale = true; window.clearInterval(timer); };
  }, [activeId, enabled, botId, hasLiveAgents]);

  const send = useCallback(async (
    text: string,
    images: string[],
    preferredModelId?: string,
    expertId?: string,
    options?: ChatSendOptions
  ) => {
    const trimmed = text.trim();
    if (!trimmed && !images.length && !options?.attachments?.length) return false;
    const edit = options?.replacement;
    if (edit && (pending.current || activeIdRef.current !== edit.sessionId ||
        messagesRef.current.at(-1)?.id !== edit.expectedLastId)) return false;
    // 上一条消息仍在处理中时，自动进入等待发送队列，支持用户编辑或一键打断并发送
    if (pending.current) {
      const queued: QueuedChatMessage = {
        id: globalThis.crypto?.randomUUID?.() ?? `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        text: trimmed,
        images: [...images],
        preferredModelId,
        expertId,
        options,
        createdAt: Date.now()
      };
      setQueuedMessages((prev) => [...prev, queued]);
      return true;
    }
    const requestId = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
    const liveText = createReplyText();
    const turn: ChatTurn = {
      replacement: edit ? { original: messagesRef.current, target: edit, text: trimmed } : undefined,
      kind: "chat",
      initialModelId: !botId && !activeIdRef.current ? preferredModelId : undefined,
      timing: startReplyTiming(),
      requestId,
      images,
      attachments: options?.attachments,
      progress: { requestId, startedAt: Date.now() },
      stream: createChatStream((phase, delta) => {
        if (pending.current !== turn) return;
        if (phase === "chat.thinking") return;
        const first = !liveText.getState();
        liveText.setState(text => text + delta);
        if (!first) return;
        const draft: ReplyMessage = {
          id: -1, sessionId: activeIdRef.current ?? "", role: "assistant", content: delta,
          liveText, createdAt: Date.now(), ...turn.timing.binding
        };
        setMessages(prev => [...prev, draft]);
      })
    };
    pending.current = turn;
    historyVersion.current += 1;
    setError(null);
    setProgress(turn.progress);
    setSending("chat");
    const content = images.length
      ? [
          ...(trimmed ? [{ type: "text" as const, text: trimmed }] : []),
          ...images.map((image) => ({ type: "image" as const, image }))
        ]
      : trimmed;
    const kickoff = botId && isBotCreatedKickoff(trimmed);
    const reuseLastUser = !edit && Boolean(kickoff || options?.retry);
    if (edit) setMessages(prev => prev.filter(message => message.id < edit.messageId));
    setMessages((prev) => {
      const last = prev.at(-1);
      if (reuseLastUser && last?.role === "user" && last.content === trimmed && sameImages(last.images, images)) return prev;
      return [...prev, {
        id: -2, sessionId: activeIdRef.current ?? "", role: "user", content: trimmed,
        images: images.length ? images : undefined, attachments: options?.attachments, createdAt: Date.now()
      }];
    });

    try {
      const res = await daemonRpc.request<{ chatId: string; sessionId: string }>(edit ? "chat.editMessage" : "chat.send", {
        ...edit,
        messages: [{ role: "user", content }],
        attachmentIds: options?.attachments?.length ? options.attachments.map((file) => file.id) : undefined,
        sessionId: activeIdRef.current ?? undefined,
        preferredModelId: preferredModelId || undefined,
        reasoningEffort: options?.reasoningEffort,
        strict: botId && preferredModelId ? true : undefined,
        expertId: !botId && expertId ? expertId : undefined,
        botId,
        summonedBotId: options?.summonedBotId || undefined,
        skillIds: options?.skillIds && options.skillIds.length > 0 ? options.skillIds : undefined,
        projectPath: outgoingChatProject(activeIdRef.current, options?.projectPath),
        requestId: turn.requestId,
        committedTurnV1: activeIdRef.current === null || hydratedSession.current === activeIdRef.current,
        retry: options?.retry ? true : undefined
      });
      turn.timing.accepted();
      if (pending.current === turn) {
        turn.chatId = res.chatId;
        setSession(res.sessionId);
        if (turn.cancelRequested) void daemonRpc.request("chat.cancel", { chatId: res.chatId }).catch(() => undefined);
      }
      return true;
    } catch (err) {
      if (pending.current === turn) {
        turn.timing.finish("error");
        turn.stream.cancel();
        pending.current = null;
        setSending(null);
        setProgress(null);
        setError(err instanceof Error ? err.message : String(err));
        // 引导消息没有输入框草稿，RPC 未受理时也保留它供用户重试。
        if (turn.replacement) restoreEdit(turn.replacement);
        else if (!kickoff) setMessages((prev) => prev.filter((message) => message.id !== -2));
      }
      return false;
    }
  }, [botId, setSession, restoreEdit]);

  const dispatch = useCallback(async (prompt: string, projectPath: string, skillIds?: string[], attachmentIds?: string[]) => {
    if (!botId || pending.current) return false;
    const turn: PendingTurn = { kind: "task", taskStateChanged: false };
    pending.current = turn;
    historyVersion.current += 1;
    setProgress(null);
    setSending("task");
    setError(null);
    try {
      const res = await daemonRpc.request<BotTaskCreatedResult>("bot.task.create", {
        botId,
        prompt,
        autoWorkflow: true,
        projectPath,
        attachmentIds: attachmentIds?.length ? attachmentIds : undefined,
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

  // The daemon persists each pair before ack. Hold the ordinary composer lock only for
  // this handshake, not the independent run. Never re-route to chat.send on rejection.
  const startAgent = useCallback(async (
    input: { botId: string; prompt: string; projectPath?: string } | { retry: NamedAgentRun }
  ) => {
    const sessionId = activeIdRef.current;
    if (!enabled || botId || pending.current || loadingHistory) return false;
    const retry = "retry" in input ? input.retry : undefined;
    if (retry && (retry.sessionId !== sessionId || !retryableAgent(retry))) return false;
    const turn: PendingTurn = { kind: "task", taskStateChanged: false };
    pending.current = turn;
    historyVersion.current++;
    setError(null);
    setSending("task");
    try {
      const requestId = crypto.randomUUID();
      const ack: { requestId: string; latest?: NamedAgentRun } = { requestId };
      agentAck.current = ack;
      const run = await daemonRpc.request<NamedAgentRun>(retry ? "agent.retry" : "agent.invoke", {
        ...(retry ? { runId: retry.id } : input), requestId, sessionId: sessionId ?? undefined
      });
      if (pending.current !== turn) return false;
      if (!run?.sessionId || (sessionId && run.sessionId !== sessionId) || run.requestId !== requestId ||
          run.botId !== ("retry" in input ? input.retry.botId : input.botId) ||
          (retry && run.retryOf !== retry.id) || !mergeAgentRun([], run.sessionId, run, true).length) {
        throw new Error("智能体回执不匹配，请重新打开会话核对记录");
      }
      setSession(run.sessionId);
      if (!sessionId) {
        activeProjectRef.current = run.projectPath;
        setHistoryProject({ sessionId: run.sessionId, path: run.projectPath });
        hydratedSession.current = run.sessionId;
      }
      const latest = ack.latest;
      setMessages(rows => {
        const paired = mergeAgentRun(rows, run.sessionId, run, true);
        return latest ? mergeAgentRun(paired, run.sessionId, latest) : paired;
      });
      setAgentSyncError(false);
      return true;
    } catch (err) {
      if (pending.current === turn) setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (pending.current === turn) {
        pending.current = null;
        agentAck.current = null;
        setSending(null);
        void refreshSessions().catch(() => undefined);
      }
    }
  }, [enabled, botId, loadingHistory, setSession, refreshSessions]);

  const cancelAgent = useCallback(async (run: NamedAgentRun) => {
    const sessionId = activeIdRef.current;
    if (!enabled || botId || sessionId !== run.sessionId || !activeAgent(run) || cancelling.current.has(run.id)) return;
    cancelling.current.add(run.id);
    setError(null);
    try {
      const updated = await daemonRpc.request<NamedAgentRun>("agent.cancel", { sessionId, runId: run.id });
      if (updated?.id !== run.id || updated.sessionId !== sessionId) throw new Error("智能体取消回执不匹配");
      if (activeIdRef.current === sessionId) setMessages(rows => mergeAgentRun(rows, sessionId, updated));
    } catch (err) {
      if (activeIdRef.current === sessionId) setError(err instanceof Error ? err.message : String(err));
    } finally {
      cancelling.current.delete(run.id);
    }
  }, [enabled, botId]);

  sendNowRef.current = (item) => send(item.text, item.images, item.preferredModelId, item.expertId, item.options);

  const cancel = useCallback(async () => {
    const turn = pending.current;
    if (turn?.kind !== "chat") return;
    turn.cancelRequested = true;
    if (turn.chatId) await daemonRpc.request("chat.cancel", { chatId: turn.chatId }).catch(() => undefined);
  }, []);

  const updateQueuedMessage = useCallback((id: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setQueuedMessages((prev) => prev.map((item) => (item.id === id ? { ...item, text: trimmed } : item)));
  }, []);

  const removeQueuedMessage = useCallback((id: string) => {
    setQueuedMessages((prev) => prev.filter((item) => item.id !== id));
  }, []);

  /** 一键发送等待队列中的消息：停止当前未完成的回复，立即请求 AI 处理最新消息 */
  const sendQueuedNow = useCallback(async (id?: string) => {
    const list = queuedRef.current;
    if (list.length === 0) return;
    let target: QueuedChatMessage;
    let remaining: QueuedChatMessage[];
    if (id) {
      const found = list.find((item) => item.id === id);
      if (!found) return;
      target = found;
      remaining = list.filter((item) => item.id !== id);
    } else {
      const latest = list[list.length - 1];
      const mergedImages = [...new Set(list.flatMap((item) => item.images))];
      const mergedAttachments = Array.from(new Map(list.flatMap((item) =>
        (item.options?.attachments ?? []).map((file) => [file.id, file] as const))).values());
      if (mergedImages.length + mergedAttachments.length > MAX_COMPOSER_ATTACHMENTS) {
        setError("合并后附件超过 4 个，请逐条发送队列消息。");
        return;
      }
      target =
        list.length === 1
          ? latest
          : {
              ...latest,
              text: list.map((m) => m.text).filter(Boolean).join("\n\n"),
              images: mergedImages,
              options: { ...latest.options, attachments: mergedAttachments }
            };
      remaining = [];
    }
    setQueuedMessages(remaining);
    const turn = pending.current;
    if (turn?.kind === "chat") {
      immediateNextRef.current = target;
      await cancel();
      // 兜底：若 1.2s 内流尚未结束，强制重置并直接发出最新队列消息
      window.setTimeout(() => {
        if (immediateNextRef.current === target) {
          immediateNextRef.current = null;
          if (pending.current === turn) {
            turn.stream.flush();
            setMessages(prev => prev.map(snapshotReply));
            pending.current = null;
            setSending(null);
          }
          void send(target.text, target.images, target.preferredModelId, target.expertId, target.options);
        }
      }, 1200);
    } else {
      await send(target.text, target.images, target.preferredModelId, target.expertId, target.options);
    }
  }, [cancel, send]);

  // A chat mutation is scoped to the exact tail the user saw. Never cancel a
  // different in-flight request or discard a temporary local bubble as a recall.
  const targetFor = useCallback((messageId: number): ChatTurnTarget => {
    const sessionId = activeIdRef.current;
    const rows = messagesRef.current;
    const expectedLastId = rows.at(-1)?.id;
    if (!sessionId || !expectedLastId || expectedLastId < 0 || pending.current || queuedRef.current.length ||
        !rows.some(row => row.id === messageId && row.sessionId === sessionId && row.role === "user" && row.id > 0)) {
      throw new Error("对话已更新或仍有待发送的消息，请稍后重试");
    }
    return { sessionId, messageId, expectedLastId };
  }, []);

  const recallMessage = useCallback(async (messageId: number) => {
    const target = targetFor(messageId);
    const count = messagesRef.current.filter(row => row.id >= messageId && row.role === "user").length;
    if (!await confirmAction({ title: `撤回${count > 1 ? "本轮及后续 " + (count - 1) + " 轮" : "本轮"}提问与回答？`,
      description: "已执行的操作会保留。", confirmLabel: "撤回", tone: "danger" })) return false;
    if (activeIdRef.current !== target.sessionId || targetFor(messageId).expectedLastId !== target.expectedLastId) return false;
    historyVersion.current++;
    await daemonRpc.request("chat.recallMessage", target);
    if (activeIdRef.current !== target.sessionId) return false;
    historyVersion.current++;
    setFailedEdit(undefined);
    setMessages(rows => rows.filter(row => row.id < messageId || row.id > target.expectedLastId));
    void refreshSessions().catch(() => undefined);
    return true;
  }, [confirmAction, targetFor, refreshSessions]);

  const editMessage = useCallback(async (
    messageId: number, newText: string, images: string[] = [], preferredModelId?: string,
    expertId?: string, options?: ChatSendOptions, botProjectPath?: string | null
  ) => {
    const target = targetFor(messageId);
    const bound = activeProjectRef.current;
    if (chatProjectMismatch(bound, options?.projectPath) || chatProjectMismatch(bound, botProjectPath)) {
      throw new Error(t("projectArchive.chatProjectMismatch"));
    }
    const later = messagesRef.current.filter(row => row.id > messageId && row.role === "user").length;
    if (later && !await confirmAction({ title: "重新生成回答？",
      description: `生成成功后将替换本轮和后续 ${later} 轮对话。已执行的操作会保留。`,
      confirmLabel: "重新生成", tone: "warn" })) return false;
    if (activeIdRef.current !== target.sessionId || targetFor(messageId).expectedLastId !== target.expectedLastId) return false;
    return send(newText, images, preferredModelId, expertId, { ...options, projectPath: undefined, replacement: target });
  }, [confirmAction, send, targetFor]);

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
    failedEdit: failedEdit?.target.sessionId === activeId ? failedEdit : undefined,
    activeId,
    modelId,
    setModelId,
    activeProjectPath,
    messages,
    queuedMessages,
    progress,
    streaming: sending === "chat",
    dispatching: sending === "task",
    error,
    loadingHistory,
    send,
    dispatch,
    startAgent,
    cancelAgent,
    agentSyncError: agentSyncError && hasLiveAgents,
    cancel,
    updateQueuedMessage,
    removeQueuedMessage,
    sendQueuedNow,
    recallMessage,
    editMessage,
    selectSession,
    newSession,
    renameSession: (sessionId: string, title: string) => changeSession("chat.renameSession", sessionId, title),
    deleteSession: (sessionId: string) => changeSession("chat.deleteSession", sessionId),
    archiveSession: (sessionId: string) => changeSession("chat.archiveSession", sessionId),
    refreshSessions,
    cloudSync
  };
}
