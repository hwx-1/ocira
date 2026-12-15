import Constants from "expo-constants";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, Platform } from "react-native";
import { drainEventGap, EVENT_PAGE_SIZE } from "../lib/event-backfill";
import { describeEvent, eventTone, type Tone } from "../lib/format";
import { loadPairings, removePairing, savePairing } from "../lib/pairings";
import {
  configureNotificationHandler,
  getPushState,
  notifyLocal,
  setupPush,
  type PushState
} from "../lib/push";
import { RemoteEngineClient, type RemoteConnectionState } from "../lib/remote-client";
import { prefs } from "../lib/storage";
import type {
  DaemonEvent,
  PendingApproval,
  ProjectInfo,
  RemotePairingRecord,
  RemoteSubscribeResult,
  TaskEventsResult,
  TaskListSyncResult,
  TaskModelOption,
  TaskSummary,
  AttachmentInfo,
  QueuedFollowUp
} from "../lib/types";
import { useSession } from "./session";

export interface RemoteLogLine {
  id: string;
  text: string;
  tone: Tone;
  at: number;
  taskId?: string;
}

type SyncScope = "active" | "archived";

interface RemoteContextValue {
  pairings: RemotePairingRecord[];
  active: RemotePairingRecord | null;
  state: RemoteConnectionState;
  /** 桌面宿主是否在线 */
  peerOnline: boolean;
  error: string | null;
  /** 本次连接使用的协议版本（1 = 静态密钥，2 = 握手式端到端加密） */
  protocol: 1 | 2;
  /** 宿主在握手里声明的能力位 */
  capabilities: string[];
  /** 推送状态：在线通知权限 + 离线推送是否可用（含不可用原因） */
  pushState: PushState;
  enablePush: () => Promise<void>;
  /** 最近一次因快照失效而全量重同步的时刻（UI 用来提示「列表已重新同步」） */
  resyncedAt: number | null;
  tasks: TaskSummary[];
  archivedTasks: TaskSummary[];
  approvals: PendingApproval[];
  projects: ProjectInfo[];
  /** 桌面端当前可派发的任务模型（models.snapshot.taskModels） */
  taskModels: TaskModelOption[];
  logs: RemoteLogLine[];
  request: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  subscribeEvents: (listener: (event: DaemonEvent, opts?: { replay?: boolean }) => void) => () => void;
  connect: (pairing: RemotePairingRecord) => void;
  disconnect: () => void;
  addPairing: (record: RemotePairingRecord) => Promise<void>;
  forget: (pairingId: string) => Promise<void>;
  refresh: () => Promise<void>;
  startTask: (params: {
    prompt: string;
    workspace: string;
    isolation: "local" | "worktree";
    modelChoice?: { mode: "auto" } | { mode: "manual"; modelId: string };
    attachmentIds?: string[];
    requirePlanApproval?: boolean;
  }) => Promise<{ taskId: string }>;
  followUp: (
    taskId: string,
    prompt: string,
    modelChoice?: { mode: "auto" } | { mode: "manual"; modelId: string },
    attachmentIds?: string[]
  ) => Promise<{ queued?: boolean; round?: number }>;
  cancelTask: (taskId: string) => Promise<void>;
  resolveApproval: (approvalId: string, approved: boolean, feedback?: string) => Promise<void>;
  uploadAttachment: (image: { name: string; mimeType: string; data: string }) => Promise<AttachmentInfo>;
  listFollowUps: (taskId: string) => Promise<QueuedFollowUp[]>;
  updateFollowUp: (taskId: string, followUpId: number, prompt: string) => Promise<QueuedFollowUp[]>;
  deleteFollowUp: (taskId: string, followUpId: number) => Promise<QueuedFollowUp[]>;
  prioritizeFollowUp: (taskId: string, followUpId: number) => Promise<QueuedFollowUp[]>;
  renameTask: (taskId: string, title: string | null) => Promise<void>;
  setPlanApproval: (taskId: string, required: boolean) => Promise<void>;
  archiveTask: (taskId: string, archived: boolean) => Promise<void>;
  clearError: () => void;
}

const RemoteContext = createContext<RemoteContextValue | null>(null);

const ACTIVE_PAIRING_PREF = "remote-active-pairing";
const REFRESH_DEBOUNCE_MS = 300;
const LOG_LIMIT = 60;
const ACK_BATCH = 20;
const ACK_INTERVAL_MS = 2000;

export function RemoteProvider({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const [pairings, setPairings] = useState<RemotePairingRecord[]>([]);
  const [active, setActive] = useState<RemotePairingRecord | null>(null);
  const [state, setState] = useState<RemoteConnectionState>("idle");
  const [peerOnline, setPeerOnline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [protocol, setProtocol] = useState<1 | 2>(1);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [resyncedAt, setResyncedAt] = useState<number | null>(null);
  const [pushState, setPushState] = useState<PushState>({
    permission: "undetermined",
    remote: false,
    remoteMessage: null
  });
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [archivedTasks, setArchivedTasks] = useState<TaskSummary[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [taskModels, setTaskModels] = useState<TaskModelOption[]>([]);
  const [logs, setLogs] = useState<RemoteLogLine[]>([]);

  const clientRef = useRef<RemoteEngineClient | null>(null);
  const seqRef = useRef(0);
  const logSeqRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const extraListenersRef = useRef(new Set<(event: DaemonEvent, opts?: { replay?: boolean }) => void>());
  const accountRef = useRef<string | null>(null);
  /** 行数据与快照 id（增量合并的事实来源，state 只是投影） */
  const rowsRef = useRef<Record<SyncScope, TaskSummary[]>>({ active: [], archived: [] });
  const snapshotIdsRef = useRef<Partial<Record<SyncScope, string>>>({});
  /** 事件流续订状态：token 绑定当前配对，跨重连复用 */
  const streamRef = useRef<{ pairingId?: string; token?: string; lastSeq: number; unacked: number }>({
    lastSeq: 0,
    unacked: 0
  });
  const handleEventRef = useRef<(event: DaemonEvent, opts?: { replay?: boolean }) => void>(() => {});

  const clearData = useCallback(() => {
    setTasks([]);
    setArchivedTasks([]);
    setApprovals([]);
    setProjects([]);
    setTaskModels([]);
    setLogs([]);
    seqRef.current = 0;
    rowsRef.current = { active: [], archived: [] };
    snapshotIdsRef.current = {};
    setResyncedAt(null);
  }, []);

  /** 单个 scope 的列表同步：宿主支持快照增量时走增量，否则回落全量 */
  const syncScope = useCallback(async (client: RemoteEngineClient, scope: SyncScope, limit: number): Promise<TaskSummary[]> => {
    const archived = scope === "archived";
    if (!client.capabilities.includes("remote.tasks.snapshot.v1")) {
      const rows = await client.request<TaskSummary[]>("task.list", archived ? { limit, archived: true } : { limit });
      rowsRef.current[scope] = rows ?? [];
      snapshotIdsRef.current[scope] = undefined;
      return rowsRef.current[scope];
    }

    const after = snapshotIdsRef.current[scope];
    const result = await client.request<TaskListSyncResult>("task.list", {
      limit,
      acceptRowDelta: true,
      ...(archived ? { archived: true } : {}),
      ...(after ? { afterSnapshotId: after } : {})
    });
    snapshotIdsRef.current[scope] = result.snapshotId;
    if (result.unchanged) return rowsRef.current[scope];

    if (result.rows) {
      // 之前持有快照却拿到全量：说明快照已被淘汰或行漂移，提示一次
      if (after) setResyncedAt(Date.now());
      rowsRef.current[scope] = result.rows;
      return rowsRef.current[scope];
    }
    if (result.delta) {
      const byId = new Map(rowsRef.current[scope].map((task) => [task.id, task]));
      for (const row of result.delta.upserts) byId.set(row.id, row);
      for (const id of result.delta.removes) byId.delete(id);
      const order = result.order;
      const merged = [...byId.values()];
      rowsRef.current[scope] = order
        ? order.map((id) => byId.get(id)).filter((task): task is TaskSummary => task !== undefined)
        : merged.sort((a, b) => b.createdAt - a.createdAt);
    }
    return rowsRef.current[scope];
  }, []);

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !client.connected) return;
    try {
      const [activeRows, archivedRows, approvalList, projectList, modelSnapshot] = await Promise.all([
        syncScope(client, "active", 50),
        syncScope(client, "archived", 30),
        client.request<PendingApproval[]>("approval.list", {}),
        client.request<ProjectInfo[]>("project.list", {}),
        client.request<{ taskModels?: TaskModelOption[] }>("models.snapshot", {})
      ]);
      setTasks(activeRows);
      setArchivedTasks(archivedRows);
      setApprovals(approvalList ?? []);
      setProjects(projectList ?? []);
      setTaskModels(modelSnapshot?.taskModels ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [syncScope]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refresh();
    }, REFRESH_DEBOUNCE_MS);
  }, [refresh]);

  const flushAck = useCallback(async (force = false) => {
    const client = clientRef.current;
    const stream = streamRef.current;
    if (!stream.token || !client?.connected) return;
    if (stream.unacked === 0 && !force) return;
    stream.unacked = 0;
    try {
      await client.request("remote.ack", { streamToken: stream.token, seq: stream.lastSeq });
    } catch {
      // token 失效（宿主重启 / 配对撤销）：下次连接重新订阅
      stream.token = undefined;
    }
  }, []);

  const ensureSubscription = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !client.connected) return;
    if (!client.capabilities.includes("remote.events.ack.v1")) return;
    const stream = streamRef.current;
    const token = stream.token;
    try {
      const result = await client.request<RemoteSubscribeResult>(
        "remote.subscribe",
        token ? { resume: { streamToken: token, lastSeq: stream.lastSeq } } : {}
      );
      if (streamRef.current === stream && client.connected) stream.token = result.streamToken;
    } catch {
      if (streamRef.current !== stream || !client.connected) return;
      stream.token = undefined;
      if (!token) return;
      // A restarted desktop may no longer know the token from the prior
      // process. Mint a subscription on the freshly authenticated connection.
      try {
        const result = await client.request<RemoteSubscribeResult>("remote.subscribe", {});
        if (streamRef.current === stream && client.connected) stream.token = result.streamToken;
      } catch {
        // The connection may have dropped again; retry on the next handshake.
      }
    }
  }, []);

  const backfillRunningRef = useRef(false);
  const backfill = useCallback(async (fromSeq: number, targetSeq?: number) => {
    const client = clientRef.current;
    if (!client || !client.connected || backfillRunningRef.current) return;
    backfillRunningRef.current = true;
    try {
      // 大缺口必须循环补完：宿主在收到 gapTo 的 ack 前会保持 paused，单次 500 条会永久卡住。
      await drainEventGap({
        fromSeq,
        toSeq: targetSeq,
        pageSize: EVENT_PAGE_SIZE,
        shouldContinue: () => client.connected,
        fetchPage: (cursor, limit) =>
          client.request<TaskEventsResult>("task.events", { sinceSeq: cursor, limit }),
        onRecord: (record) => {
          handleEventRef.current({ ...record.event, seq: record.seq }, { replay: true });
        },
        onAck: (cursor) => {
          // 即使记录已在实时流中见过，也要推进到实际返回位置，才能解除宿主 paused。
          streamRef.current.lastSeq = Math.max(streamRef.current.lastSeq, cursor);
          return flushAck(true);
        }
      });
    } catch {
      // 保留当前 lastSeq；下一次 gap / 重连 / 手动刷新会继续，不推进未收到的事件。
    } finally {
      backfillRunningRef.current = false;
    }
  }, [flushAck]);

  /** 应用推送状态：拿到 token 且宿主支持时把凭证注册到宿主（失败不影响在线通知） */
  const applyPushState = useCallback(async (next: PushState) => {
    setPushState(next);
    const client = clientRef.current;
    if (!next.remote || !next.token || !client?.connected) return;
    if (!client.capabilities.includes("notifications.remote-push.v1")) return;
    try {
      await client.request("notifications.registerPush", {
        token: next.token,
        platform: Platform.OS,
        clientName: Constants.deviceName ?? "iPhone"
      });
    } catch {
      // 注册失败只影响离线推送，在线通知照常
    }
  }, []);

  /** 用户主动开启：申请通知权限 + 尝试离线推送（没有 APNs 凭证时降级为仅在线通知） */
  const enablePush = useCallback(async () => {
    const next = await setupPush();
    await applyPushState(next);
  }, [applyPushState]);

  const handleEvent = useCallback(
    (event: DaemonEvent, opts: { replay?: boolean } = {}) => {
      const replay = opts.replay === true;
      const seq = typeof event.seq === "number" ? event.seq : 0;
      // replay 可能包含高水位以下、此前真正漏掉的 seq；交给订阅方按具体 seq 去重。
      const duplicate = !replay && seq > 0 && seq <= seqRef.current;
      if (seq > 0) {
        if (seq > seqRef.current) seqRef.current = seq;
        const stream = streamRef.current;
        stream.lastSeq = Math.max(stream.lastSeq, seq);
        stream.unacked += 1;
        if (!replay && stream.unacked >= ACK_BATCH) void flushAck();
      }
      if (duplicate) return;
      // 新补拉事件仍交给任务详情归并；replay 标记用于抑制命令列表等附加请求。
      for (const listener of extraListenersRef.current) listener(event, { replay });
      if (replay) return; // 补拉不弹通知、不写全局日志、不触发全量列表刷新
      if (event.type === "computer.frame" || event.type === "computer.stream_error" || event.type === "chat.delta") {
        // 高频实时画面帧与桌面对话流式分片不写全局日志、不触发全量刷新
        return;
      }
      const text = describeEvent(event);
      if (text) {
        logSeqRef.current += 1;
        const line: RemoteLogLine = {
          id: `log-${logSeqRef.current}`,
          text,
          tone: eventTone(event),
          at: Date.now(),
          taskId: typeof event.taskId === "string" ? event.taskId : undefined
        };
        setLogs((prev) => [line, ...prev].slice(0, LOG_LIMIT));
      }
      const type = event.type;
      // 手机在线但 app 在后台：宿主不会推（避免重复），这里自己弹本地通知
      if (!replay && (type === "approval.required" || type === "plan.review_required" || type === "task.finished") && AppState.currentState !== "active") {
        const needsDecision = type !== "task.finished";
        const waitingInput = event.status === "waiting_input";
        void notifyLocal(
          type === "plan.review_required" ? "等待批准执行计划" : needsDecision ? "需要审批" : waitingInput ? "等待你的回答" : "任务已结束",
          needsDecision
            ? String(event.summary ?? (type === "plan.review_required" ? "请查看计划并决定是否执行" : "桌面端等待你的确认"))
            : waitingInput ? "请查看问题并回复" : `状态：${String(event.status ?? "")}`,
          { type, taskId: String(event.taskId ?? ""), approvalId: String(event.approvalId ?? "") }
        );
      }
      if (type === "remote.stream_gap") {
        void backfill(Number(event.fromSeq ?? 0), Number(event.toSeq ?? event.gapTo ?? event.headSeq ?? 0));
        return;
      }
      const highFrequencyOutput =
        type === "dag.node_update" || type === "pty.stdout" || type === "worker.output" || type === "terminal.output";
      // task.follow_ups_changed 由任务详情订阅并局部刷新，避免全量列表请求。
      if (
        !highFrequencyOutput &&
        (type === "plan.review_required" ||
          type === "plan.review_resolved" ||
          type.startsWith("task.") ||
          type.startsWith("approval.") ||
          type.startsWith("worktree.") ||
          type.startsWith("job.") ||
          type.startsWith("plan.review_") ||
          type === "remote.rows_changed")
      ) {
        scheduleRefresh();
      }
    },
    [backfill, flushAck, scheduleRefresh]
  );

  useEffect(() => {
    handleEventRef.current = handleEvent;
  }, [handleEvent]);

  const getClient = useCallback(() => {
    if (clientRef.current) return clientRef.current;
    const client = new RemoteEngineClient();
    client.setClientAppVersion(Constants.expoConfig?.version ?? undefined);
    client.onState((next, message) => {
      setState(next);
      if (next === "failed") setError(message ?? "远程操作连接失败");
      if (next === "connected") {
        setError(null);
        setProtocol(client.protocol);
        setCapabilities([...client.capabilities]);
      }
      if (next !== "connected") {
        setCapabilities([]);
      }
    });
    client.onPeer(setPeerOnline);
    client.onEvent((event) => handleEventRef.current(event));
    clientRef.current = client;
    return client;
  }, []);

  // 账号维度：登录后加载配对；换号或登出时旧凭证整体作废
  useEffect(() => {
    const email = session?.user.email ?? null;
    if (accountRef.current === email) return;
    const previous = accountRef.current;
    accountRef.current = email;

    if (email !== null && previous === null) {
      void (async () => {
        const list = await loadPairings();
        setPairings(list);
        const savedId = await prefs.get<string>(ACTIVE_PAIRING_PREF, "");
        const found = list.find((item) => item.pairingId === savedId);
        if (found) setActive(found);
      })();
      return;
    }

    void (async () => {
      const list = await loadPairings();
      for (const record of list) await removePairing(record.pairingId);
      setPairings([]);
      setActive(null);
      await prefs.set(ACTIVE_PAIRING_PREF, "");
    })();
  }, [session]);

  // 连接 / 断开当前配对
  useEffect(() => {
    const client = getClient();
    if (!active) {
      client.disconnect();
      setState("idle");
      setPeerOnline(false);
      setProtocol(1);
      setCapabilities([]);
      clearData();
      return;
    }
    // 换了配对：旧 streamToken 失效，重新订阅
    if (streamRef.current.pairingId !== active.pairingId) {
      streamRef.current = { pairingId: active.pairingId, lastSeq: 0, unacked: 0 };
    }
    clearData();
    void client.connect(active).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  }, [active, clearData, getClient]);

  useEffect(() => {
    if (state === "connected" && peerOnline) void refresh();
  }, [state, peerOnline, refresh]);

  // 连接就绪后订阅事件流（宿主支持 ack 能力位时）
  useEffect(() => {
    if (state !== "connected") return;
    void ensureSubscription();
  }, [state, ensureSubscription]);

  useEffect(() => {
    configureNotificationHandler();
  }, []);

  // 连接就绪后静默探测推送状态（不弹权限框）：权限已授予则顺带注册离线推送凭证
  useEffect(() => {
    if (state !== "connected") return;
    void (async () => {
      const next = await getPushState();
      await applyPushState(next);
    })();
  }, [state, applyPushState]);

  // 定时把未确认的事件推进给宿主
  useEffect(() => {
    if (state !== "connected") return;
    const timer = setInterval(() => {
      if (streamRef.current.unacked > 0) void flushAck();
    }, ACK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [state, flushAck]);

  useEffect(
    () => () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      clientRef.current?.disconnect();
    },
    []
  );

  const request = useCallback(<T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const client = clientRef.current;
    if (!client) return Promise.reject(new Error("尚未连接桌面端"));
    return client.request<T>(method, params);
  }, []);

  const subscribeEvents = useCallback((listener: (event: DaemonEvent, opts?: { replay?: boolean }) => void) => {
    extraListenersRef.current.add(listener);
    return () => {
      extraListenersRef.current.delete(listener);
    };
  }, []);

  const connect = useCallback((pairing: RemotePairingRecord) => {
    setError(null);
    setActive({ ...pairing });
    void prefs.set(ACTIVE_PAIRING_PREF, pairing.pairingId);
  }, []);

  const disconnect = useCallback(() => {
    setActive(null);
    void prefs.set(ACTIVE_PAIRING_PREF, "");
  }, []);

  const addPairing = useCallback(async (record: RemotePairingRecord) => {
    await savePairing(record);
    setPairings(await loadPairings());
    setError(null);
    setActive(record);
    await prefs.set(ACTIVE_PAIRING_PREF, record.pairingId);
  }, []);

  const forget = useCallback(
    async (pairingId: string) => {
      await removePairing(pairingId);
      setPairings(await loadPairings());
      if (active?.pairingId === pairingId) {
        setActive(null);
        await prefs.set(ACTIVE_PAIRING_PREF, "");
      }
    },
    [active]
  );

  const startTask = useCallback(
    async (params: {
      prompt: string;
      workspace: string;
      isolation: "local" | "worktree";
      modelChoice?: { mode: "auto" } | { mode: "manual"; modelId: string };
      attachmentIds?: string[];
      requirePlanApproval?: boolean;
    }) => {
      const result = await request<{ taskId: string }>("task.start", {
        prompt: params.prompt.trim(),
        workspace: params.workspace,
        isolation: params.isolation,
        ...(params.modelChoice ? { modelChoice: params.modelChoice } : {}),
        ...(params.attachmentIds?.length ? { attachmentIds: params.attachmentIds } : {}),
        ...(params.requirePlanApproval ? { requirePlanApproval: true } : {})
      });
      await refresh();
      return result;
    },
    [request, refresh]
  );

  const followUp = useCallback(
    async (
      taskId: string,
      prompt: string,
      modelChoice?: { mode: "auto" } | { mode: "manual"; modelId: string },
      attachmentIds?: string[]
    ) => {
      const result = await request<{ queued?: boolean; round?: number }>("task.followUp", {
        taskId,
        prompt: prompt.trim(),
        ...(modelChoice ? { modelChoice } : {}),
        ...(attachmentIds?.length ? { attachmentIds } : {})
      });
      await refresh();
      return result;
    },
    [request, refresh]
  );

  const cancelTask = useCallback(
    async (taskId: string) => {
      await request("task.cancel", { taskId });
      await refresh();
    },
    [request, refresh]
  );

  const resolveApproval = useCallback(
    async (approvalId: string, approved: boolean, feedback?: string) => {
      await request("approval.resolve", {
        approvalId,
        approved,
        ...(feedback && feedback.trim() ? { feedback: feedback.trim() } : {})
      });
      await refresh();
    },
    [request, refresh]
  );

  const uploadAttachment = useCallback(
    async (image: { name: string; mimeType: string; data: string }) => {
      const result = await request<AttachmentInfo>("attachment.upload", image);
      return result;
    },
    [request]
  );

  const listFollowUps = useCallback(
    async (taskId: string) => {
      const result = await request<{ items: QueuedFollowUp[] }>("task.followUp.list", { taskId });
      return result.items ?? [];
    },
    [request]
  );

  const mutateFollowUp = useCallback(
    async (method: string, taskId: string, followUpId: number, prompt?: string) => {
      const result = await request<{ items: QueuedFollowUp[] }>(method, { taskId, followUpId, prompt });
      return result.items ?? [];
    },
    [request]
  );

  const updateFollowUp = useCallback(
    (taskId: string, id: number, prompt: string) => mutateFollowUp("task.followUp.update", taskId, id, prompt),
    [mutateFollowUp]
  );
  const deleteFollowUp = useCallback(
    (taskId: string, id: number) => mutateFollowUp("task.followUp.delete", taskId, id),
    [mutateFollowUp]
  );
  const prioritizeFollowUp = useCallback(
    (taskId: string, id: number) => mutateFollowUp("task.followUp.prioritize", taskId, id),
    [mutateFollowUp]
  );

  const renameTask = useCallback(
    async (taskId: string, title: string | null) => {
      await request("task.rename", { taskId, title });
      await refresh();
    },
    [request, refresh]
  );

  const setPlanApproval = useCallback(
    async (taskId: string, required: boolean) => {
      await request("task.setPlanApproval", { taskId, required });
      await refresh();
    },
    [request, refresh]
  );

  const archiveTask = useCallback(
    async (taskId: string, archived: boolean) => {
      await request(archived ? "task.archive" : "task.unarchive", { taskId });
      await refresh();
    },
    [request, refresh]
  );

  const clearError = useCallback(() => setError(null), []);

  const value = useMemo<RemoteContextValue>(
    () => ({
      pairings,
      active,
      state,
      peerOnline,
      error,
      protocol,
      capabilities,
      pushState,
      enablePush,
      resyncedAt,
      tasks,
      archivedTasks,
      approvals,
      projects,
      taskModels,
      logs,
      request,
      subscribeEvents,
      connect,
      disconnect,
      addPairing,
      forget,
      refresh,
      startTask,
      followUp,
      cancelTask,
      resolveApproval,
      uploadAttachment,
      listFollowUps,
      updateFollowUp,
      deleteFollowUp,
      prioritizeFollowUp,
      renameTask,
      setPlanApproval,
      archiveTask,
      clearError
    }),
    [
      pairings,
      active,
      state,
      peerOnline,
      error,
      protocol,
      capabilities,
      pushState,
      enablePush,
      resyncedAt,
      tasks,
      archivedTasks,
      approvals,
      projects,
      taskModels,
      logs,
      request,
      subscribeEvents,
      connect,
      disconnect,
      addPairing,
      forget,
      refresh,
      startTask,
      followUp,
      cancelTask,
      resolveApproval,
      uploadAttachment,
      listFollowUps,
      updateFollowUp,
      deleteFollowUp,
      prioritizeFollowUp,
      renameTask,
      setPlanApproval,
      archiveTask,
      clearError
    ]
  );

  return <RemoteContext.Provider value={value}>{children}</RemoteContext.Provider>;
}

export function useRemote(): RemoteContextValue {
  const value = useContext(RemoteContext);
  if (!value) throw new Error("useRemote 必须在 RemoteProvider 内使用");
  return value;
}
