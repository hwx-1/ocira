import { useCallback, useEffect, useRef, useState } from "react";
import { createGroupStreamStore } from "../lib/group-stream-store";
import type { RetryNotice } from "../lib/reply-progress";
import { daemonRpc } from "../lib/daemon-rpc";
import { getBotFile } from "./useBotFile";
import {
  discussionReceiptKey, groupTaskOutcome, reconcileGroupGates, reconcileGroupMembers, settleGroupTaskStream,
  terminalDiscussionKey, updateGroupMember, type GroupTaskOutcome
} from "../lib/group-recovery";
import { BOARD_RESYNC_DELAY_MS, needsBoardResync, upsertBoardTask } from "../lib/group-board-state";
import {
  applyGroupChatStreamBatch,
  applyGroupTaskStreamBatch,
  queueGroupChatStream,
  queueGroupTaskStream,
  STREAM_FLUSH_MS,
  shouldFlushDiscussion,
  type PendingGroupChatStream,
  type PendingGroupTaskStream
} from "../lib/group-stream-coalesce";
import type {
  BotInfo,
  BotAutomation,
  BotRun,
  BotFileView,
  BotWebhookSecret,
  BotWebhookStatus,
  GroupInfo,
  GroupThreadInfo,
  GroupBoardTaskView,
  GroupMemberStatus,
  GroupMessageView,
  DecisionGateView,
  MailboxMessage,
  RunDetail,
  RunInfo,
  RunTaskInfo,
  WorkerAuditEntry,
  WorkerInfo,
  WorkerInstruction,
  WorkerReadResult,
  WorkerState,
  WorkerTranscriptItem
} from "../lib/workspace-types";
import { defaultGroupThreadId, type BotMemoryTopicView, type BotReviewDecision, type BotPackageBundle, type BotSkillView, type BotSyncStatus, type BotTemplate, type CreateBotAutomationInput, type CreateBotInput, type GroupMessagesResult, type GroupSendResult, type ImportBotBundleInput, type UpdateBotAutomationInput, type UpdateBotInput } from "@myagent/protocol-sdk";

/** 单个 worker 的抽屉详情（转录按游标增量累积） */
export interface WorkerDetail {
  worker: WorkerInfo;
  instructions: WorkerInstruction[];
  audit: WorkerAuditEntry[];
  mailbox: MailboxMessage[];
  transcript: WorkerTranscriptItem[];
  cursor: number;
  loaded: boolean;
}

export interface GroupChatStreamItem {
  summary?: string;
  firstTextAt?: number;
  retry?: RetryNotice;
  compacting?: boolean;
  streamId: string;
  botId: string;
  replyToId?: number;
  thinking: string;
  thinkingDurationMs?: number;
  thinkingStartedAt: number | null;
  content: string;
  modelId?: string;
  startedAt: number;
}

export interface GroupTaskStepItem {
  id: string;
  title: string;
  status: "pending" | "running" | "completed" | "failed";
}

export interface GroupTaskStreamItem {
  taskId: string;
  status: "running" | GroupTaskOutcome;
  error?: string;
  thinking: string;
  thinkingDurationMs?: number;
  thinkingStartedAt: number | null;
  output: string;
  phase?: string;
  nodeTitle?: string;
  branch?: string;
  goalSummary?: string;
  steps?: GroupTaskStepItem[];
}

/**
 * 群聊协作数据源：自定义机器人 + 群聊房间 + 群消息流 + 成员实时状态 + worker（并行执行体）。
 * 群消息由 daemon 持久化并经 group.message 事件推送；成员状态 pill 走 group.member_status；
 * worker 状态走 worker.status，指令/邮箱/审计走 worker.* 与 mailbox.message 事件后按需重拉。
 */
export function useCollab(enabled: boolean) {
  const [bots, setBots] = useState<BotInfo[]>([]);
  const [botSync, setBotSync] = useState<BotSyncStatus | null>(null);
  const [botTemplates, setBotTemplates] = useState<BotTemplate[]>([]);
  const [automations, setAutomations] = useState<BotAutomation[]>([]);
  const [botRuns, setBotRuns] = useState<BotRun[]>([]);
  const [webhookStatus, setWebhookStatus] = useState<BotWebhookStatus | null>(null);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [threads, setThreads] = useState<Record<string, GroupThreadInfo[]>>({});
  const [streams] = useState(createGroupStreamStore);
  const { updateChats: setStreamingMessages, updateTasks: setGroupTaskStreams } = streams;
  const [statuses, setStatuses] = useState<Record<string, GroupMemberStatus[]>>({});
  const [boardTasks, setBoardTasks] = useState<Record<string, GroupBoardTaskView[]>>({});
  const [gates, setGates] = useState<Record<string, DecisionGateView[]>>({});
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [openWorkerId, setOpenWorkerId] = useState<string | null>(null);
  const [workerDetail, setWorkerDetail] = useState<WorkerDetail | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<RunDetail | null>(null);
  const loadedRef = useRef<Set<string>>(new Set());
  const loadedThreadsRef = useRef<Map<string, Set<string>>>(new Map());
  /** 镜像 boardTasks，供事件回调同步判断该群任务板是否已有快照（不依赖闭包 state） */
  const boardTasksRef = useRef<Record<string, GroupBoardTaskView[]>>({});
  boardTasksRef.current = boardTasks;
  /** 转录游标（事件驱动的增量拉取要读到最新值，不能依赖闭包里的 state） */
  const cursorRef = useRef<Record<string, number>>({});
  const openWorkerRef = useRef<string | null>(null);
  openWorkerRef.current = openWorkerId;
  const openRunRef = useRef<string | null>(null);
  const runRequest = useRef(0);
  /** 高频流式事件先入队，按时间窗合并后再更新 React 状态，避免每个 token 重渲染整页 */
  const pendingGroupChatRef = useRef<Map<string, PendingGroupChatStream>>(new Map());
  const pendingGroupTaskRef = useRef<Map<string, PendingGroupTaskStream>>(new Map());
  const settledDiscussionRef = useRef(new Set<string>());
  const streamFlushTimerRef = useRef<number | null>(null);

  // A slow list response must not roll back a freshly saved or deleted profile.
  const botRead = useRef(0);
  const refreshBots = useCallback(async () => {
    const read = ++botRead.current;
    const list = await daemonRpc.request<BotInfo[]>("bot.list");
    if (read === botRead.current) setBots(list);
  }, []);

  const refreshBotSync = useCallback(async (sync = false) => {
    const status = await daemonRpc.request<BotSyncStatus>(sync ? "bot.syncNow" : "bot.syncStatus");
    setBotSync(status);
  }, []);

  const bindBotAccount = useCallback(async (botId: string) => {
    await daemonRpc.request("bot.bindAccount", { botId });
  }, []);

  const refreshBotTemplates = useCallback(async () => {
    const list = await daemonRpc.request<BotTemplate[]>("bot.templates");
    setBotTemplates(list);
    return list;
  }, []);

  const listBotSkills = useCallback(async (botId: string) => {
    return daemonRpc.request<BotSkillView[]>("bot.skills.list", { botId });
  }, []);

  const saveBotSkill = useCallback(async (botId: string, skillId: string, content: string) => {
    return daemonRpc.request<BotSkillView>("bot.skills.save", { botId, skillId, content });
  }, []);

  const deleteBotSkill = useCallback(async (botId: string, skillId: string) => {
    return daemonRpc.request<{ deleted: boolean }>("bot.skills.delete", { botId, skillId });
  }, []);

  const listBotMemoryTopics = useCallback(async (botId: string) => {
    return daemonRpc.request<BotMemoryTopicView[]>("bot.memory.topics", { botId });
  }, []);

  const saveBotMemoryTopic = useCallback(async (botId: string, topic: string, content: string) => {
    return daemonRpc.request<BotMemoryTopicView>("bot.memory.topic.save", { botId, topic, content });
  }, []);

  const deleteBotMemoryTopic = useCallback(async (botId: string, topic: string) => {
    return daemonRpc.request<{ deleted: boolean }>("bot.memory.topic.delete", { botId, topic });
  }, []);

  const appendBotMemory = useCallback(async (botId: string, entry: string) => {
    return daemonRpc.request<BotFileView>("bot.memory.append", { botId, entry });
  }, []);

  const refreshAutomations = useCallback(async (botId?: string) => {
    const result = await daemonRpc.request<{ automations: BotAutomation[]; webhook: BotWebhookStatus }>(
      "bot.automation.list", botId ? { botId } : {}
    );
    setAutomations((prev) => {
      if (!botId) return result.automations;
      return [...prev.filter((a) => a.botId !== botId), ...result.automations];
    });
    setWebhookStatus(result.webhook);
    return result.automations;
  }, []);

  const refreshBotRuns = useCallback(async (botId?: string, automationId?: string) => {
    const result = await daemonRpc.request<{ runs: BotRun[]; total: number }>("bot.run.list", {
      botId, automationId, limit: 100, prioritizeOpen: true
    });
    setBotRuns((prev) => {
      if (automationId) {
        return [...prev.filter((r) => r.automationId !== automationId), ...result.runs]
          .sort((a, b) => b.createdAt - a.createdAt);
      }
      if (botId) return [...prev.filter((r) => r.botId !== botId), ...result.runs].sort((a, b) => b.createdAt - a.createdAt);
      return result.runs;
    });
    return result.runs;
  }, []);

  const refreshGroups = useCallback(async () => {
    const list = await daemonRpc.request<GroupInfo[]>("group.list");
    setGroups(list);
    setThreads((prev) => {
      const next: Record<string, GroupThreadInfo[]> = {};
      for (const g of list) {
        if (Array.isArray(g.threads) && g.threads.length > 0) {
          next[g.id] = g.threads;
        } else if (prev[g.id]) {
          next[g.id] = prev[g.id];
        } else {
          next[g.id] = [{
            id: g.defaultThreadId ?? defaultGroupThreadId(g.id),
            groupId: g.id,
            title: "主对话",
            isDefault: true,
            messageCount: 0,
            createdAt: g.createdAt,
            updatedAt: g.updatedAt
          }];
        }
      }
      return next;
    });
    // 群被删除后清理本地缓存
    const alive = new Set(list.map((g) => g.id));
    for (const id of [...loadedRef.current]) {
      if (!alive.has(id)) {
        loadedRef.current.delete(id);
        const tids = loadedThreadsRef.current.get(id);
        if (tids) {
          for (const tid of tids) streams.forget(tid);
          loadedThreadsRef.current.delete(id);
        }
        streams.forget(id);
        streams.forget(defaultGroupThreadId(id));
        setStatuses((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setBoardTasks((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    }
  }, [streams]);

  const refreshGroupThreads = useCallback(async (groupId: string) => {
    const list = await daemonRpc.request<GroupThreadInfo[]>("group.thread.list", { groupId });
    setThreads((prev) => ({ ...prev, [groupId]: list }));
    setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, threads: list } : g)));
    return list;
  }, []);

  const refreshWorkers = useCallback(async (groupId?: string) => {
    const list = await daemonRpc.request<WorkerInfo[]>(
      "worker.list",
      groupId ? { groupId, includeReleased: true } : { includeReleased: true }
    );
    setWorkers(list);
  }, []);

  const acceptGroupMessages = useCallback((groupId: string, incoming: GroupMessageView[], explicitThreadId?: string,
    history?: GroupMessagesResult) => {
    if (!loadedRef.current.has(groupId)) return;
    const byThread = new Map<string, GroupMessageView[]>();
    if (history?.plan && explicitThreadId) byThread.set(explicitThreadId, []);
    for (const msg of incoming) {
      if (msg.groupId !== groupId) continue;
      const tid = msg.threadId ?? explicitThreadId ?? defaultGroupThreadId(groupId);
      const bucket = byThread.get(tid) ?? [];
      bucket.push(msg.threadId ? msg : { ...msg, threadId: tid });
      byThread.set(tid, bucket);
    }
    const loadedSet = loadedThreadsRef.current.get(groupId);
    for (const [tid, list] of byThread) {
      if (loadedSet && !loadedSet.has(tid) && tid !== explicitThreadId) continue;
      streams.accept(tid, list, history);
      const receipts = new Set(list.map(terminalDiscussionKey).filter((key) => key !== undefined));
      if (!receipts.size) continue;
      const settled = settledDiscussionRef.current;
      for (const receipt of receipts) settled.add(JSON.stringify([tid, receipt]));
      // Bound the reconnect buffer; only recent turns can still have frames in flight.
      if (settled.size > 1024) settledDiscussionRef.current = new Set([...settled].slice(-1024));
      for (const [key, queued] of pendingGroupChatRef.current) {
        const receiptKey = discussionReceiptKey(queued.botId, queued.replyToId);
        if (queued.groupId === tid && receiptKey !== undefined && receipts.has(receiptKey)) {
          pendingGroupChatRef.current.delete(key);
        }
      }
    }
  }, [streams]);

  const refreshGroupMessages = useCallback(async (groupId: string, threadId?: string) => {
    const resolvedThreadId = threadId || defaultGroupThreadId(groupId);
    let set = loadedThreadsRef.current.get(groupId);
    if (!set) {
      set = new Set();
      loadedThreadsRef.current.set(groupId, set);
    }
    set.add(resolvedThreadId);
    const result = await daemonRpc.request<GroupMessagesResult>("group.messages",
      { groupId, threadId: resolvedThreadId, limit: 300, includeActiveReplies: true });
    const actualThreadId = result.threadId ?? resolvedThreadId;
    if (result.groupId === groupId && actualThreadId === resolvedThreadId &&
        loadedThreadsRef.current.get(groupId) === set && set.has(actualThreadId)) {
      acceptGroupMessages(groupId, result.messages, actualThreadId, result);
    }
    return result.messages;
  }, [acceptGroupMessages]);

  /** Opening starts live collection before the history RPC completes; neither response can erase the other. */
  const openGroup = useCallback(async (groupId: string, threadId?: string) => {
    loadedRef.current.add(groupId);
    const requestedAt = Date.now();
    await Promise.all([
      refreshGroupThreads(groupId).catch(() => undefined),
      refreshGroupMessages(groupId, threadId),
      daemonRpc.request<GroupMemberStatus[]>("group.members", { groupId }).then((members) => {
        if (loadedRef.current.has(groupId)) setStatuses((prev) => ({
          ...prev, [groupId]: reconcileGroupMembers(prev[groupId], members, requestedAt)
        }));
      }),
      daemonRpc.request<GroupBoardTaskView[]>("group.board.list", { groupId }).then((board) => {
        if (loadedRef.current.has(groupId)) setBoardTasks((prev) => ({ ...prev, [groupId]: board }));
      }),
      daemonRpc.request<{ groupId: string; gates: DecisionGateView[] }>("group.gate.list", { groupId }).then((res) => {
        if (loadedRef.current.has(groupId)) setGates((prev) => ({
          ...prev, [groupId]: reconcileGroupGates(groupId, prev[groupId], res?.gates)
        }));
      }).catch(() => undefined)
    ]);
  }, [refreshGroupMessages, refreshGroupThreads]);

  const openGroupThread = useCallback(async (groupId: string, threadId: string) => {
    if (!loadedRef.current.has(groupId)) {
      await openGroup(groupId, threadId);
      return;
    }
    await refreshGroupMessages(groupId, threadId);
  }, [openGroup, refreshGroupMessages]);

  const refreshStatuses = useCallback(async (groupId: string) => {
    const requestedAt = Date.now();
    const members = await daemonRpc.request<GroupMemberStatus[]>("group.members", { groupId });
    if (loadedRef.current.has(groupId)) setStatuses((prev) => ({
      ...prev, [groupId]: reconcileGroupMembers(prev[groupId], members, requestedAt)
    }));
  }, []);

  const refreshBoard = useCallback(async (groupId: string) => {
    const board = await daemonRpc.request<GroupBoardTaskView[]>("group.board.list", { groupId });
    setBoardTasks((prev) => ({ ...prev, [groupId]: board }));
    return board;
  }, []);

  // ---------- Worker：详情 / 转录 / 指令 / 生命周期 ----------

  const pullTranscript = useCallback(async (workerId: string, reset: boolean) => {
    const cursor = reset ? 0 : cursorRef.current[workerId] ?? 0;
    const read = await daemonRpc.request<WorkerReadResult>("worker.read", { workerId, cursor, limit: 200 });
    cursorRef.current[workerId] = read.nextCursor;
    setWorkerDetail((prev) => {
      if (!prev || prev.worker.id !== workerId) return prev;
      return {
        ...prev,
        transcript: reset ? read.items : [...prev.transcript, ...read.items],
        cursor: read.nextCursor
      };
    });
  }, []);

  const refreshWorkerDetail = useCallback(
    async (workerId: string, opts: { resetTranscript?: boolean } = {}) => {
      const show = await daemonRpc.request<{
        worker: WorkerInfo;
        instructions: WorkerInstruction[];
        audit: WorkerAuditEntry[];
        mailbox: MailboxMessage[];
      }>("worker.show", { workerId });
      setWorkerDetail((prev) => ({
        worker: show.worker,
        instructions: show.instructions,
        audit: show.audit,
        mailbox: show.mailbox,
        transcript: prev && prev.worker.id === workerId && !opts.resetTranscript ? prev.transcript : [],
        cursor: prev && prev.worker.id === workerId && !opts.resetTranscript ? prev.cursor : 0,
        loaded: true
      }));
      setWorkers((prev) => prev.map((w) => (w.id === workerId ? show.worker : w)));
      await pullTranscript(workerId, opts.resetTranscript === true);
    },
    [pullTranscript]
  );

  const openWorker = useCallback(
    async (workerId: string) => {
      setOpenWorkerId(workerId);
      await refreshWorkerDetail(workerId, { resetTranscript: true });
    },
    [refreshWorkerDetail]
  );

  const closeWorker = useCallback(() => {
    setOpenWorkerId(null);
    setWorkerDetail(null);
  }, []);

  const instructWorker = useCallback(
    async (workerId: string, prompt: string) => {
      await daemonRpc.request("worker.instruct", { workerId, prompt, source: "user" });
      await refreshWorkerDetail(workerId);
    },
    [refreshWorkerDetail]
  );

  const overrideWorker = useCallback(
    async (workerId: string, prompt: string, reason?: string) => {
      await daemonRpc.request("worker.override", { workerId, prompt, reason });
      await refreshWorkerDetail(workerId);
    },
    [refreshWorkerDetail]
  );

  const interruptWorker = useCallback(
    async (workerId: string) => {
      await daemonRpc.request("worker.interrupt", { workerId });
      await refreshWorkerDetail(workerId);
    },
    [refreshWorkerDetail]
  );

  const stopWorker = useCallback(
    async (workerId: string) => {
      await daemonRpc.request("worker.stop", { workerId });
      await refreshWorkerDetail(workerId);
    },
    [refreshWorkerDetail]
  );

  const abandonWorker = useCallback(
    async (workerId: string) => {
      await daemonRpc.request("worker.abandon", { workerId });
      await refreshWorkerDetail(workerId);
      await refreshWorkers();
    },
    [refreshWorkerDetail, refreshWorkers]
  );

  const releaseWorker = useCallback(
    async (workerId: string) => {
      await daemonRpc.request("worker.release", { workerId });
      await refreshWorkerDetail(workerId);
      await refreshWorkers();
    },
    [refreshWorkerDetail, refreshWorkers]
  );

  const setWorkerKeepOpen = useCallback(
    async (workerId: string, keepOpen: boolean) => {
      await daemonRpc.request("worker.keepOpen", { workerId, keepOpen });
      await refreshWorkerDetail(workerId);
    },
    [refreshWorkerDetail]
  );

  const replyMailbox = useCallback(
    async (workerId: string, messageId: number, body: string) => {
      await daemonRpc.request("mailbox.reply", { id: messageId, body });
      await refreshWorkerDetail(workerId);
    },
    [refreshWorkerDetail]
  );

  // ---------- 跨任务 Run / Task DAG ----------

  const refreshRuns = useCallback(async () => {
    setRuns(await daemonRpc.request<RunInfo[]>("run.list", { limit: 50 }));
  }, []);

  const refreshRunDetail = useCallback(async (runId: string) => {
    if (openRunRef.current !== runId) return;
    const request = ++runRequest.current;
    const detail = await daemonRpc.request<RunDetail>("run.taskList", { runId });
    if (openRunRef.current !== runId || runRequest.current !== request) return;
    setRunDetail(detail);
    setRuns((previous) => previous.map((run) => run.id === runId ? detail.run : run));
  }, []);

  const openRun = useCallback(async (runId: string) => {
    if (openRunRef.current !== runId) setRunDetail(null);
    openRunRef.current = runId;
    setOpenRunId(runId);
    await refreshRunDetail(runId);
  }, [refreshRunDetail]);

  const createRun = useCallback(
    async (params: { objective: string; projectPath?: string }) => {
      const run = await daemonRpc.request<RunInfo>("run.create", params);
      await refreshRuns();
      return run;
    },
    [refreshRuns]
  );

  const createRunTask = useCallback(
    async (params: { runId: string; spec: string; deps?: string[]; contract?: RunTaskInfo["contract"]; expertId?: string; preferredModelId?: string }) => {
      const task = await daemonRpc.request<RunTaskInfo>("run.taskCreate", params);
      await refreshRunDetail(params.runId);
      return task;
    },
    [refreshRunDetail]
  );

  const updateRunTask = useCallback(
    async (params: { id: string; status?: string; note?: string }) => {
      const task = await daemonRpc.request<RunTaskInfo>("run.taskUpdate", params);
      await refreshRunDetail(task.runId);
      return task;
    },
    [refreshRunDetail]
  );

  useEffect(() => {
    if (!enabled) {
      streams.clear();
      return;
    }
    /** 把当前窗口内累积的高频流式事件一次性写入状态（同一轮事件走一次 React 更新） */
    let runRefreshTimer: number | undefined;
    let runListDirty = false;
    /** 事件落在「该群任务板快照还没到」的窗口里时去抖补拉一次全量，避免被丢弃后长期停在旧快照 */
    const boardResyncTimers = new Map<string, number>();
    const scheduleBoardResync = (groupId: string) => {
      if (!groupId || boardResyncTimers.has(groupId)) return;
      const timer = window.setTimeout(() => {
        boardResyncTimers.delete(groupId);
        void refreshBoard(groupId).catch(() => undefined);
      }, BOARD_RESYNC_DELAY_MS);
      boardResyncTimers.set(groupId, timer);
    };
    let runDetailDirty: string | undefined;
    const scheduleRunRefresh = (runId: string, refreshList: boolean) => {
      runListDirty ||= refreshList;
      if (runId === openRunRef.current) runDetailDirty = runId;
      if (runRefreshTimer !== undefined || (!runListDirty && !runDetailDirty)) return;
      runRefreshTimer = window.setTimeout(() => {
        runRefreshTimer = undefined;
        if (runListDirty) void refreshRuns().catch(() => undefined);
        if (runDetailDirty) void refreshRunDetail(runDetailDirty).catch(() => undefined);
        runListDirty = false;
        runDetailDirty = undefined;
      }, 80);
    };
    const startedReplies = new Set<string>();
    const flushGroupStreams = () => {
      streamFlushTimerRef.current = null;
      const chatBatch = [...pendingGroupChatRef.current.values()];
      if (chatBatch.length > 0) {
        pendingGroupChatRef.current.clear();
        setStreamingMessages((prev) => applyGroupChatStreamBatch(prev, chatBatch));
      }
      const taskBatch = [...pendingGroupTaskRef.current.values()];
      if (taskBatch.length > 0) {
        pendingGroupTaskRef.current.clear();
        setGroupTaskStreams((prev) => applyGroupTaskStreamBatch(prev, taskBatch));
      }
    };
    const scheduleGroupStreamFlush = (immediate = false) => {
      if (immediate) {
        if (streamFlushTimerRef.current !== null) {
          window.clearTimeout(streamFlushTimerRef.current);
          streamFlushTimerRef.current = null;
        }
        flushGroupStreams();
        return;
      }
      if (streamFlushTimerRef.current !== null) return;
      streamFlushTimerRef.current = window.setTimeout(flushGroupStreams, STREAM_FLUSH_MS);
    };
    const syncOnOpen = () => {
      void refreshBotSync().catch(() => undefined);
      void refreshBots().catch(() => undefined);
      void refreshAutomations().catch(() => undefined);
      void refreshBotRuns().catch(() => undefined);
      void refreshGroups().catch(() => undefined);
      void refreshWorkers().catch(() => undefined);
      void refreshRuns().catch(() => undefined);
      for (const id of loadedRef.current) {
        const tids = loadedThreadsRef.current.get(id);
        const firstTid = tids ? [...tids][0] : undefined;
        void openGroup(id, firstTid).catch(() => undefined);
        if (tids && tids.size > 1) {
          for (const tid of [...tids].slice(1)) void refreshGroupMessages(id, tid).catch(() => undefined);
        }
      }
    };
    const unsubState = daemonRpc.onState((state) => {
      if (state === "open") syncOnOpen();
    });
    // Both final frames and group.message can carry the same persisted message ID.
    const acceptMessage = (groupId: string, message?: GroupMessageView, eventThreadId?: string) => {
      if (message?.groupId === groupId && Number.isSafeInteger(message.id)) {
        const tid = message.threadId ?? eventThreadId ?? defaultGroupThreadId(groupId);
        acceptGroupMessages(groupId, [message], tid);
        // 实时刷新左侧对话预览与最近活跃时间，避免多余 RPC 往返
        if (message.kind === "text" || message.kind === "result" || message.kind === "gate" || message.kind === "collab") {
          const previewText = (message.kind === "result" && typeof message.meta?.result === "string"
            ? message.meta.result : message.content).replace(/\s+/g, " ").trim().slice(0, 120);
          setThreads((prev) => {
            const list = prev[groupId];
            if (!list) return prev;
            const exists = list.some((t) => t.id === tid);
            if (!exists) return prev;
            return {
              ...prev,
              [groupId]: list
                .map((t) =>
                  t.id === tid
                    ? {
                        ...t,
                        updatedAt: Math.max(t.updatedAt, message.createdAt),
                        lastMessageAt: Math.max(t.lastMessageAt ?? 0, message.createdAt),
                        ...(previewText ? { lastMessagePreview: previewText } : {}),
                        messageCount: t.messageCount + 1
                      }
                    : t
                )
                .sort((a, b) => b.updatedAt - a.updatedAt)
            };
          });
        }
      }
    };
    const unsubEvent = daemonRpc.onEvent((ev) => {
      const type = String(ev.type ?? "");
      if (type === "bot.sync") {
        setBotSync(ev.status as BotSyncStatus);
        return;
      }
      if (type === "bot.accountChanged") {
        setBotSync(null);
        void refreshBots().catch(() => undefined);
        void refreshAutomations().catch(() => undefined);
        void refreshBotRuns().catch(() => undefined);
        return;
      }
      if (type === "bot.updated") {
        void refreshBots().catch(() => undefined);
        return;
      }
      if (type === "bot.automation.updated") {
        void refreshAutomations().catch(() => undefined);
        void refreshBotRuns(String(ev.botId ?? "")).catch(() => undefined);
        return;
      }
      if (type === "bot.run.updated" || type === "bot.run.finished") {
        const runId = String(ev.runId ?? "");
        setBotRuns((prev) => prev.map((r) => r.id === runId ? {
          ...r,
          status: ev.status as BotRun["status"],
          taskId: typeof ev.taskId === "string" ? ev.taskId : r.taskId
        } : r));
        void refreshBotRuns(String(ev.botId ?? "")).catch(() => undefined);
        return;
      }
      if (type === "group.updated") {
        void refreshGroups().catch(() => undefined);
        const groupId = String(ev.groupId ?? "");
        if (loadedRef.current.has(groupId)) void refreshStatuses(groupId).catch(() => undefined);
        return;
      }
      if (type === "group.thread.updated") {
        const groupId = String(ev.groupId ?? "");
        if (groupId) void refreshGroupThreads(groupId).catch(() => undefined);
        return;
      }
      if (type === "group.chat_stream") {
        const groupId = String(ev.groupId ?? "");
        const threadId = (typeof ev.threadId === "string" && ev.threadId) || defaultGroupThreadId(groupId);
        const botId = String(ev.botId ?? "");
        const streamId = String(ev.streamId ?? "");
        const phase = String(ev.phase ?? "");
        const modelId = typeof ev.modelId === "string" && ev.modelId ? ev.modelId : undefined;
        const replyToId = typeof ev.replyToId === "number" ? ev.replyToId : undefined;
        if (!groupId || !streamId) return;
        if (phase === "done" || phase === "error") acceptMessage(groupId, ev.message as GroupMessageView | undefined, threadId);
        const receipt = discussionReceiptKey(botId, replyToId);
        if (phase !== "done" && phase !== "error" && receipt !== undefined &&
          settledDiscussionRef.current.has(JSON.stringify([threadId, receipt]))) return;
        const delta = typeof ev.delta === "string" ? ev.delta : undefined;
        queueGroupChatStream(
          pendingGroupChatRef.current,
          {
            groupId: threadId,
            streamId,
            botId,
            phase,
            delta,
            summary: typeof ev.summary === "string" ? ev.summary : undefined,
            replace: ev.replace === true,
            attempt: ev.attempt,
            waitMs: ev.waitMs,
            modelId,
            replyToId
          },
          Date.now()
        );
        // 首段正文直接显示；高频增量才合批，其余阶段变化不再逐字追赶。
        scheduleGroupStreamFlush(shouldFlushDiscussion(startedReplies, threadId, streamId, phase, delta));
        return;
      }
      if (type === "dag.plan_created") {
        const taskId = String(ev.taskId ?? "");
        if (!taskId) return;
        const plan = (ev.plan ?? {}) as {
          goalSummary?: string;
          nodes?: Array<{ id?: string; title?: string }>;
        };
        const nodes = Array.isArray(plan.nodes) ? plan.nodes : [];
        const steps: GroupTaskStepItem[] = nodes.map((n) => ({
          id: String(n.id ?? ""),
          title: String(n.title ?? n.id ?? ""),
          status: "pending"
        }));
        setGroupTaskStreams((prev) => {
          const cur: GroupTaskStreamItem = prev[taskId] ?? {
            taskId,
            status: "running",
            thinking: "",
            thinkingStartedAt: null,
            output: ""
          };
          return {
            ...prev,
            [taskId]: {
              ...cur,
              goalSummary: typeof plan.goalSummary === "string" ? plan.goalSummary : cur.goalSummary,
              steps
            }
          };
        });
        return;
      }
      if (type === "dag.node_update") {
        const taskId = String(ev.taskId ?? "");
        if (!taskId) return;
        const nodeId = typeof ev.nodeId === "string" ? ev.nodeId : "";
        const nodeStatus = typeof ev.status === "string" ? ev.status : "";
        const thinkingChunk = typeof ev.thinkingChunk === "string" ? ev.thinkingChunk : "";
        const outputChunk = typeof ev.outputChunk === "string" ? ev.outputChunk : "";
        const chunkKind = typeof ev.chunkKind === "string" ? ev.chunkKind : "";
        const phase = typeof ev.phase === "string" ? ev.phase : undefined;
        const nodeTitle = typeof ev.title === "string" ? ev.title : undefined;
        if (!thinkingChunk && !outputChunk && !phase && !nodeTitle && !nodeStatus) return;
        queueGroupTaskStream(
          pendingGroupTaskRef.current,
          { taskId, nodeId, nodeStatus, nodeTitle, phase, thinkingChunk, outputChunk, chunkKind },
          Date.now()
        );
        scheduleGroupStreamFlush();
        return;
      }
      if (type === "worktree.committed") {
        const taskId = String(ev.taskId ?? "");
        const branch = typeof ev.branch === "string" ? ev.branch : "";
        if (!taskId || !branch) return;
        setGroupTaskStreams((prev) => {
          const cur = prev[taskId];
          if (!cur) return prev;
          return { ...prev, [taskId]: { ...cur, branch } };
        });
        return;
      }
      if (type === "task.started") {
        const taskId = typeof ev.taskId === "string" ? ev.taskId : "";
        if (taskId) setGroupTaskStreams((prev) => {
          const current = prev[taskId];
          if (!current || current.status === "running") return prev;
          return { ...prev, [taskId]: { taskId, status: "running", thinking: "", thinkingStartedAt: null, output: "", branch: current.branch } };
        });
        return;
      }
      if (type === "task.finished") {
        const taskId = typeof ev.taskId === "string" ? ev.taskId : "";
        const status = groupTaskOutcome(ev.status);
        if (!taskId || !status) return;
        const now = Date.now();
        const error = typeof ev.error === "string" ? ev.error : undefined;
        scheduleGroupStreamFlush(true);
        setGroupTaskStreams((prev) => ({
          ...prev,
          [taskId]: settleGroupTaskStream(prev[taskId], taskId, status, now, error)
        }));
        return;
      }
      if (type === "group.messagesChanged") {
        const groupId = String(ev.groupId ?? "");
        const threadId = typeof ev.threadId === "string" && ev.threadId ? ev.threadId : undefined;
        if (groupId && Array.isArray(ev.messages)) {
          acceptGroupMessages(groupId, (ev.messages as GroupMessageView[]).filter(m => m.groupId === groupId), threadId);
          void refreshStatuses(groupId).catch(() => undefined);
          void refreshGroups().catch(() => undefined);
        }
        return;
      }
      if (type === "group.message") {
        const groupId = String(ev.groupId ?? "");
        const threadId = typeof ev.threadId === "string" && ev.threadId ? ev.threadId : undefined;
        const msg = ev.message as GroupMessageView | undefined;
        acceptMessage(groupId, msg, threadId);
        // 兜底同步：结果消息落群时，若对应成员状态仍停留在 running/queued，立即收敛为终态，避免底部「正在处理请求…」残留。
        if (msg && msg.kind === "result" && msg.botId && msg.taskId) {
          const terminal = typeof msg.meta?.status === "string" ? (msg.meta.status as GroupMemberStatus["status"]) : "completed";
          const now = Date.now();
          setStatuses((prev) => {
            const list = prev[groupId];
            if (!list) return prev;
            const cur = list.find((s) => s.botId === msg.botId);
            if (!cur || cur.taskId !== msg.taskId) return prev;
            if (cur.status !== "running" && cur.status !== "queued" && cur.status !== "awaiting_approval") return prev;
            return {
              ...prev,
              [groupId]: list.map((s) => (s.botId === msg.botId ? { ...s, status: terminal, updatedAt: now } : s))
            };
          });
        }
        return;
      }
      if (type === "group.member_status") {
        const groupId = String(ev.groupId ?? "");
        const botId = String(ev.botId ?? "");
        const now = Date.now();
        setStatuses((prev) => {
          if (!loadedRef.current.has(groupId) || !botId) return prev;
          const list = prev[groupId] ?? [];
          const taskId = typeof ev.taskId === "string" ? ev.taskId : null;
          const status = ev.status as GroupMemberStatus["status"];
          const next = updateGroupMember(list, { botId, taskId, status, updatedAt: now,
            ...(typeof ev.threadId === "string" && { threadId: ev.threadId }) });
          return next === list ? prev : { ...prev, [groupId]: next };
        });
        return;
      }
      if (type === "group.board.updated") {
        const groupId = String(ev.groupId ?? "");
        const task = ev.task as GroupBoardTaskView;
        // 列表还没返回时事件会被丢弃，因此已打开但无快照的群要补拉一次全量。
        if (needsBoardResync({ opened: loadedRef.current.has(groupId), hasSnapshot: Boolean(boardTasksRef.current[groupId]) })) {
          scheduleBoardResync(groupId);
        }
        setBoardTasks((prev) => {
          const list = prev[groupId];
          if (!list) return prev;
          return { ...prev, [groupId]: upsertBoardTask(list, task) };
        });
        return;
      }
      if (type === "group.gate.updated") {
        const groupId = String(ev.groupId ?? "");
        const gate = ev.gate as DecisionGateView;
        if (!groupId || !gate?.id || gate.groupId !== groupId) return;
        setGates((prev) => ({
          ...prev, [groupId]: reconcileGroupGates(groupId, prev[groupId], [gate])
        }));
        return;
      }
      if (type === "worker.created" || type === "worker.released") {
        void refreshWorkers().catch(() => undefined);
        const workerId = String(ev.workerId ?? "");
        if (workerId && openWorkerRef.current === workerId) void refreshWorkerDetail(workerId).catch(() => undefined);
        return;
      }
      if (type === "worker.status") {
        // 状态高频事件：本地打补丁，不发 RPC
        const workerId = String(ev.workerId ?? "");
        setWorkers((prev) =>
          prev.map((w) =>
            w.id === workerId
              ? {
                  ...w,
                  state: ev.state as WorkerState,
                  taskId: typeof ev.taskId === "string" ? ev.taskId : w.taskId,
                  round: Number(ev.round ?? w.round)
                }
              : w
          )
        );
        return;
      }
      if (type.startsWith("worker.") || type === "mailbox.message") {
        const message = ev.message as MailboxMessage | undefined;
        const workerId = String(ev.workerId ?? message?.workerId ?? "");
        if (workerId && openWorkerRef.current === workerId) void refreshWorkerDetail(workerId).catch(() => undefined);
        return;
      }
      if (type === "run.updated" || type === "run.task_update") {
        const runId = String(ev.runId ?? "");
        if (runId) scheduleRunRefresh(runId, type === "run.updated");
        return;
      }
    });
    // Workspace re-enables this hook *after* the open event has already fired.
    if (daemonRpc.getState() === "open") syncOnOpen();
    return () => {
      unsubState();
      unsubEvent();
      if (runRefreshTimer !== undefined) window.clearTimeout(runRefreshTimer);
      for (const timer of boardResyncTimers.values()) window.clearTimeout(timer);
      boardResyncTimers.clear();
      runRequest.current++;
      pendingGroupChatRef.current.clear();
      pendingGroupTaskRef.current.clear();
      if (streamFlushTimerRef.current !== null) {
        window.clearTimeout(streamFlushTimerRef.current);
        streamFlushTimerRef.current = null;
      }
    };
  }, [enabled, streams, setStreamingMessages, setGroupTaskStreams, refreshBots, refreshBotSync, refreshAutomations, refreshBotRuns, refreshGroups, refreshGroupThreads, refreshGroupMessages, refreshWorkers, refreshRuns, openGroup, refreshStatuses, refreshWorkerDetail, refreshRunDetail, acceptGroupMessages, refreshBoard]);

  // ---------- 机器人 ----------

  const createBot = useCallback(async (params: CreateBotInput) => {
    const bot = await daemonRpc.request<BotInfo>("bot.create", params);
    ++botRead.current;
    setBots((prev) => [...prev.filter((b) => b.id !== bot.id), bot]);
    if (params.templateId) {
      void refreshAutomations(bot.id).catch(() => undefined);
    }
    return bot;
  }, [refreshAutomations]);

  const exportBotBundle = useCallback(async (botId: string) => {
    return daemonRpc.request<BotPackageBundle>("bot.export", { botId });
  }, []);

  const importBotBundle = useCallback(async (input: ImportBotBundleInput) => {
    const bot = await daemonRpc.request<BotInfo>("bot.import", input);
    ++botRead.current;
    setBots((prev) => [...prev.filter((b) => b.id !== bot.id), bot]);
    void refreshAutomations(bot.id).catch(() => undefined);
    return bot;
  }, [refreshAutomations]);

  const updateBot = useCallback(async (botId: string, patch: Omit<UpdateBotInput, "botId">) => {
    const bot = await daemonRpc.request<BotInfo>("bot.update", { botId, ...patch });
    ++botRead.current;
    setBots((prev) => prev.map((b) => (b.id === botId ? bot : b)));
    return bot;
  }, []);

  const deleteBot = useCallback(async (botId: string) => {
    await daemonRpc.request("bot.delete", { botId });
    ++botRead.current;
    setBots((prev) => prev.filter((b) => b.id !== botId));
    void refreshGroups().catch(() => undefined);
  }, [refreshGroups]);

  const saveBotFile = useCallback(async (botId: string, file: "SOUL.md" | "MEMORY.md", content: string) => {
    return daemonRpc.request<BotFileView>("bot.files.save", { botId, file, content });
  }, []);

  const createAutomation = useCallback(async (params: CreateBotAutomationInput) => {
    const secret = await daemonRpc.request<BotWebhookSecret>("bot.automation.create", params);
    await refreshAutomations();
    return secret;
  }, [refreshAutomations]);

  const updateAutomation = useCallback(async (automationId: string, patch: Omit<UpdateBotAutomationInput, "automationId">) => {
    const automation = await daemonRpc.request<BotAutomation>("bot.automation.update", { automationId, ...patch });
    setAutomations((prev) => prev.map((a) => a.id === automationId ? automation : a));
    return automation;
  }, []);

  const deleteAutomation = useCallback(async (automationId: string) => {
    await daemonRpc.request("bot.automation.delete", { automationId });
    setAutomations((prev) => prev.filter((a) => a.id !== automationId));
  }, []);

  const runAutomation = useCallback(async (automationId: string, prompt?: string) => {
    const result = await daemonRpc.request<{ run: BotRun; duplicated: boolean }>("bot.automation.runNow", { automationId, prompt });
    await refreshBotRuns();
    return result;
  }, [refreshBotRuns]);

  const rotateWebhook = useCallback(async (automationId: string) => {
    return daemonRpc.request<BotWebhookSecret>("bot.webhook.rotate", { automationId });
  }, []);

  const getWebhookSecret = useCallback(async (automationId: string) => {
    return daemonRpc.request<BotWebhookSecret>("bot.webhook.secret", { automationId });
  }, []);

  const cancelBotRun = useCallback(async (runId: string) => {
    const run = await daemonRpc.request<BotRun>("bot.run.cancel", { runId });
    setBotRuns((prev) => prev.map((r) => r.id === runId ? run : r));
    return run;
  }, []);

  const reviewBotRun = useCallback(async (runId: string, attemptId: string, decision: BotReviewDecision) => {
    try {
      const run = await daemonRpc.request<BotRun>("bot.run.review", { runId, attemptId, decision });
      setBotRuns(prev => prev.map(r => r.id === runId && r.review?.attemptId === attemptId ? run : r));
      return run;
    } catch (err) {
      void refreshBotRuns().catch(() => undefined);
      throw err;
    }
  }, [refreshBotRuns]);

  const retryBotRun = useCallback(async (runId: string) => {
    const run = await daemonRpc.request<BotRun>("bot.run.retry", { runId });
    await refreshBotRuns();
    return run;
  }, [refreshBotRuns]);

  // ---------- 群聊 ----------

  const createGroup = useCallback(async (params: {
    name: string;
    projectPath: string;
    projectPaths?: string[];
    isolation?: "local" | "worktree";
    memberIds?: string[];
  }) => {
    const group = await daemonRpc.request<GroupInfo>("group.create", params);
    setGroups((prev) => [...prev.filter((g) => g.id !== group.id), group]);
    if (Array.isArray(group.threads) && group.threads.length > 0) {
      setThreads((prev) => ({ ...prev, [group.id]: group.threads! }));
    }
    return group;
  }, []);

  const createGroupThread = useCallback(async (groupId: string, title?: string) => {
    const thread = await daemonRpc.request<GroupThreadInfo>("group.thread.create", { groupId, ...(title ? { title } : {}) });
    let set = loadedThreadsRef.current.get(groupId);
    if (!set) {
      set = new Set();
      loadedThreadsRef.current.set(groupId, set);
    }
    set.add(thread.id);
    setThreads((prev) => {
      const existing = prev[groupId] ?? [];
      return {
        ...prev,
        [groupId]: [thread, ...existing.filter((t) => t.id !== thread.id)]
      };
    });
    return thread;
  }, []);

  const renameGroupThread = useCallback(async (groupId: string, threadId: string, title: string) => {
    const res = await daemonRpc.request<{ renamed: boolean; thread: GroupThreadInfo }>("group.thread.rename", {
      groupId,
      threadId,
      title
    });
    setThreads((prev) => ({
      ...prev,
      [groupId]: (prev[groupId] ?? []).map((t) => (t.id === threadId ? res.thread : t))
    }));
    return res.thread;
  }, []);

  const deleteGroupThread = useCallback(async (groupId: string, threadId: string) => {
    const res = await daemonRpc.request<{ deleted: boolean }>("group.thread.delete", { groupId, threadId });
    if (res.deleted) {
      loadedThreadsRef.current.get(groupId)?.delete(threadId);
      streams.forget(threadId);
      setThreads((prev) => ({
        ...prev,
        [groupId]: (prev[groupId] ?? []).filter((t) => t.id !== threadId)
      }));
      setBoardTasks((prev) => {
        const list = prev[groupId];
        if (!list) return prev;
        const next = list.filter((t) => t.planThreadId !== threadId);
        return next.length === list.length ? prev : { ...prev, [groupId]: next };
      });
    }
    return res.deleted;
  }, [streams]);

  const updateGroupProjects = useCallback(async (groupId: string, projectPaths: string[]) => {
    const group = await daemonRpc.request<GroupInfo>("group.updateProjects", {
      groupId,
      projectPath: projectPaths[0],
      projectPaths
    });
    setGroups((prev) => prev.map((g) => (g.id === groupId ? group : g)));
    return group;
  }, []);

  const updateGroupIsolation = useCallback(async (groupId: string, isolation: "local" | "worktree") => {
    const group = await daemonRpc.request<GroupInfo>("group.updateIsolation", {
      groupId,
      isolation
    });
    setGroups((prev) => prev.map((g) => (g.id === groupId ? group : g)));
    return group;
  }, []);

  const renameGroup = useCallback(async (groupId: string, name: string) => {
    await daemonRpc.request("group.rename", { groupId, name });
    setGroups((prev) => prev.map((g) => (g.id === groupId ? { ...g, name } : g)));
  }, []);

  const deleteGroup = useCallback(async (groupId: string) => {
    await daemonRpc.request("group.delete", { groupId });
    loadedRef.current.delete(groupId);
    const tids = loadedThreadsRef.current.get(groupId);
    if (tids) {
      for (const tid of tids) streams.forget(tid);
      loadedThreadsRef.current.delete(groupId);
    }
    setGroups((prev) => prev.filter((g) => g.id !== groupId));
    setThreads((prev) => {
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
    streams.forget(groupId);
    streams.forget(defaultGroupThreadId(groupId));
    setStatuses((prev) => {
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
  }, [streams]);

  const addMember = useCallback(async (groupId: string, botId: string) => {
    await daemonRpc.request("group.addMember", { groupId, botId });
    await refreshGroups();
    if (loadedRef.current.has(groupId)) await refreshStatuses(groupId);
  }, [refreshGroups, refreshStatuses]);

  const removeMember = useCallback(async (groupId: string, botId: string) => {
    await daemonRpc.request("group.removeMember", { groupId, botId });
    await refreshGroups();
    if (loadedRef.current.has(groupId)) await refreshStatuses(groupId);
  }, [refreshGroups, refreshStatuses]);

  /** 群内发言：支持轻量讨论（mode="chat"）、并行派活（mode="task"，可带 targetBotIds 一次性多选成员）、任务板认领（mode="board"）、图片附件、引用回复与 / Skill 召唤 */
  const sendGroupMessage = useCallback(
    async (
      groupId: string,
      content: string,
      options?: {
        threadId?: string;
        mode?: "chat" | "task" | "board";
        replyToId?: number;
        skillIds?: string[];
        /** 有序图片附件 ID 列表（通过 attachment.upload 上传得到，最多 4 张） */
        attachmentIds?: string[];
        /** 一次性多选的派活对象，优先于正文里的 @ 解析 */
        targetBotIds?: string[];
        requestId?: string;
      }
    ) => {
      const result = await daemonRpc.request<GroupSendResult>("group.send", {
        groupId,
        ...(options?.threadId ? { threadId: options.threadId } : {}),
        content,
        mode: options?.mode ?? "task",
        requestId: options?.requestId ?? globalThis.crypto.randomUUID(),
        ...(options?.replyToId ? { replyToId: options.replyToId } : {}),
        ...(options?.skillIds && options.skillIds.length > 0 ? { skillIds: options.skillIds } : {}),
        ...(options?.attachmentIds && options.attachmentIds.length > 0 ? { attachmentIds: options.attachmentIds } : {}),
        ...(options?.targetBotIds && options.targetBotIds.length > 0 ? { targetBotIds: options.targetBotIds } : {})
      });
      // A confirmed send is not a failure just because a UI refresh is still pending.
      // Recover a missed push event without sending the work a second time.
      const resolvedThreadId = result.threadId ?? options?.threadId ?? defaultGroupThreadId(groupId);
      const received = streams.getState().messages[resolvedThreadId]?.some(m => m.id === result.messageId);
      if (!received || result.duplicated || result.dispatchUnknown) void refreshGroupMessages(groupId, resolvedThreadId).catch(() => undefined);
      return result;
    },
    [refreshGroupMessages, streams]
  );

  /** 任务板：发布（可一次多条）/ 取消 / 删除；Bot 侧认领与汇报由 daemon 工具写入 */
  const createBoardTasks = useCallback(
    async (
      groupId: string,
      tasks: { title: string; instruction: string; prerequisiteId?: string; assigneeBotId?: string }[],
      threadId?: string
    ) => {
      const result = await daemonRpc.request<{ tasks: GroupBoardTaskView[] }>("group.board.create", {
        groupId,
        ...(threadId ? { threadId } : {}),
        tasks
      });
      await refreshBoard(groupId);
      return result.tasks;
    },
    [refreshBoard]
  );

  const cancelBoardTask = useCallback(
    async (groupId: string, boardTaskId: string) => {
      const result = await daemonRpc.request<{ cancelled: boolean; task: GroupBoardTaskView | null }>("group.board.cancel", { boardTaskId });
      await refreshBoard(groupId);
      return result.cancelled;
    },
    [refreshBoard]
  );

  const deleteBoardTask = useCallback(
    async (groupId: string, boardTaskId: string) => {
      const result = await daemonRpc.request<{ deleted: boolean }>("group.board.delete", { boardTaskId });
      await refreshBoard(groupId);
      return result.deleted;
    },
    [refreshBoard]
  );

  const reviewBoardTask = useCallback(
    async (groupId: string, boardTaskId: string, decision: "approved" | "revising", note?: string) => {
      const result = await daemonRpc.request<{ task: GroupBoardTaskView; wokenTaskId?: string | null }>(
        "group.board.review",
        { boardTaskId, decision, note }
      );
      await refreshBoard(groupId);
      void refreshWorkers().catch(() => undefined);
      return result;
    },
    [refreshBoard, refreshWorkers]
  );

  const saveGroupSoul = useCallback(
    async (groupId: string, content: string, coordinatorBotId?: string | null) => {
      await daemonRpc.request<{ groupId: string; content: string }>("group.soul.save", { groupId, content, coordinatorBotId });
      await refreshGroups();
    },
    [refreshGroups]
  );

  const resolveGroupGate = useCallback(
    async (input: {
      groupId: string;
      gateId: string;
      status: "resolved" | "rejected" | "cancelled";
      selectedOption?: string;
      note?: string;
    }) => {
      const result = await daemonRpc.request<{ gate: DecisionGateView; wokenTaskId?: string | null }>(
        "group.gate.resolve",
        {
          gateId: input.gateId,
          status: input.status,
          selectedOption: input.selectedOption,
          note: input.note
        }
      );
      setGates((prev) => ({
        ...prev, [input.groupId]: reconcileGroupGates(input.groupId, prev[input.groupId], [result.gate])
      }));
      void refreshWorkers().catch(() => undefined);
      return result;
    },
    [refreshWorkers]
  );

  return {
    bots,
    botSync,
    refreshBotSync,
    bindBotAccount,
    botTemplates,
    refreshBotTemplates,
    listBotSkills,
    saveBotSkill,
    deleteBotSkill,
    listBotMemoryTopics,
    saveBotMemoryTopic,
    deleteBotMemoryTopic,
    appendBotMemory,
    exportBotBundle,
    importBotBundle,
    automations,
    botRuns,
    webhookStatus,
    refreshAutomations,
    refreshBotRuns,
    getBotFile,
    saveBotFile,
    createAutomation,
    updateAutomation,
    deleteAutomation,
    runAutomation,
    rotateWebhook,
    getWebhookSecret,
    cancelBotRun,
    retryBotRun,
    reviewBotRun,
    groups,
    threads,
    streams,
    statuses,
    boardTasks,
    gates,
    workers,
    openWorkerId,
    workerDetail,
    refreshBots,
    refreshGroups,
    refreshGroupThreads,
    refreshWorkers,
    openGroup,
    openGroupThread,
    refreshStatuses,
    refreshBoard,
    openWorker,
    closeWorker,
    refreshWorkerDetail,
    instructWorker,
    overrideWorker,
    interruptWorker,
    stopWorker,
    abandonWorker,
    releaseWorker,
    setWorkerKeepOpen,
    replyMailbox,
    runs,
    openRunId,
    runDetail,
    refreshRuns,
    openRun,
    createRun,
    createRunTask,
    updateRunTask,
    createBot,
    updateBot,
    deleteBot,
    createGroup,
    createGroupThread,
    renameGroupThread,
    deleteGroupThread,
    updateGroupProjects,
    updateGroupIsolation,
    renameGroup,
    deleteGroup,
    addMember,
    removeMember,
    sendGroupMessage,
    createBoardTasks,
    cancelBoardTask,
    deleteBoardTask,
    reviewBoardTask,
    saveGroupSoul,
    resolveGroupGate
  };
}

export type CollabApi = ReturnType<typeof useCollab>;
