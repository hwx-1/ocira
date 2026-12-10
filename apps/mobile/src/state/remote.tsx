import Constants from "expo-constants";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, Platform } from "react-native";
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
  TaskSummary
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
  logs: RemoteLogLine[];
  request: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  subscribeEvents: (listener: (event: DaemonEvent) => void) => () => void;
  connect: (pairing: RemotePairingRecord) => void;
  disconnect: () => void;
  addPairing: (record: RemotePairingRecord) => Promise<void>;
  forget: (pairingId: string) => Promise<void>;
  refresh: () => Promise<void>;
  startTask: (params: { prompt: string; workspace: string; isolation: "local" | "worktree" }) => Promise<void>;
  followUp: (taskId: string, prompt: string) => Promise<void>;
  cancelTask: (taskId: string) => Promise<void>;
  resolveApproval: (approvalId: string, approved: boolean, feedback?: string) => Promise<void>;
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
  const [logs, setLogs] = useState<RemoteLogLine[]>([]);

  const clientRef = useRef<RemoteEngineClient | null>(null);
  const seqRef = useRef(0);
  const logSeqRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const extraListenersRef = useRef(new Set<(event: DaemonEvent) => void>());
  const accountRef = useRef<string | null>(null);
  /** 行数据与快照 id（增量合并的事实来源，state 只是投影） */
  const rowsRef = useRef<Record<SyncScope, TaskSummary[]>>({ active: [], archived: [] });
  const snapshotIdsRef = useRef<Partial<Record<SyncScope, string>>>({});
  /** 事件流续订状态：token 绑定当前配对，跨重连复用 */
  const streamRef = useRef<{ pairingId?: string; token?: string; lastSeq: number; unacked: number }>({
    lastSeq: 0,
    unacked: 0
  });
  const handleEventRef = useRef<(event: DaemonEvent) => void>(() => {});

  const clearData = useCallback(() => {
    setTasks([]);
    setArchivedTasks([]);
    setApprovals([]);
    setProjects([]);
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
      const [activeRows, archivedRows, approvalList, projectList] = await Promise.all([
        syncScope(client, "active", 50),
        syncScope(client, "archived", 30),
        client.request<PendingApproval[]>("approval.list", {}),
        client.request<ProjectInfo[]>("project.list", {})
      ]);
      setTasks(activeRows);
      setArchivedTasks(archivedRows);
      setApprovals(approvalList ?? []);
      setProjects(projectList ?? []);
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

  const flushAck = useCallback(async () => {
    const client = clientRef.current;
    const stream = streamRef.current;
    if (!stream.token || !client?.connected) return;
    if (stream.unacked === 0) return;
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
    try {
      const result = await client.request<RemoteSubscribeResult>(
        "remote.subscribe",
        stream.token ? { resume: { streamToken: stream.token, lastSeq: stream.lastSeq } } : {}
      );
      stream.token = result.streamToken;
    } catch {
      stream.token = undefined;
    }
  }, []);

  const backfill = useCallback(async (fromSeq: number) => {
    const client = clientRef.current;
    if (!client || !client.connected) return;
    try {
      const result = await client.request<TaskEventsResult>("task.events", {
        sinceSeq: Math.max(0, fromSeq - 1),
        limit: 500
      });
      for (const record of result.events ?? []) handleEventRef.current({ ...record.event, seq: record.seq });
    } catch {
      // 补拉失败靠下一次 gap 或兜底轮询
    }
  }, []);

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
    (event: DaemonEvent) => {
      for (const listener of extraListenersRef.current) listener(event);
      const seq = typeof event.seq === "number" ? event.seq : 0;
      if (seq > 0) {
        if (seq <= seqRef.current) return; // 补拉与实时流重叠的事件只处理一次
        seqRef.current = seq;
        const stream = streamRef.current;
        stream.lastSeq = Math.max(stream.lastSeq, seq);
        stream.unacked += 1;
        if (stream.unacked >= ACK_BATCH) void flushAck();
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
      if ((type === "approval.required" || type === "task.finished") && AppState.currentState !== "active") {
        void notifyLocal(
          type === "approval.required" ? "需要审批" : "任务已结束",
          type === "approval.required"
            ? String(event.summary ?? "桌面端等待你的确认")
            : `状态：${String(event.status ?? "")}`,
          { type, taskId: String(event.taskId ?? "") }
        );
      }
      if (type === "remote.stream_gap") {
        void backfill(Number(event.fromSeq ?? 0));
        return;
      }
      if (
        type.startsWith("task.") ||
        type.startsWith("approval.") ||
        type.startsWith("worktree.") ||
        type.startsWith("job.") ||
        type === "remote.rows_changed"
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
      if (next === "connecting" || next === "reconnecting") {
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
    if (peerOnline) void refresh();
  }, [peerOnline, refresh]);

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

  const subscribeEvents = useCallback((listener: (event: DaemonEvent) => void) => {
    extraListenersRef.current.add(listener);
    return () => {
      extraListenersRef.current.delete(listener);
    };
  }, []);

  const connect = useCallback((pairing: RemotePairingRecord) => {
    setError(null);
    setActive(pairing);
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
    async (params: { prompt: string; workspace: string; isolation: "local" | "worktree" }) => {
      await request("task.start", {
        prompt: params.prompt.trim(),
        workspace: params.workspace,
        isolation: params.isolation
      });
      await refresh();
    },
    [request, refresh]
  );

  const followUp = useCallback(
    async (taskId: string, prompt: string) => {
      await request("task.followUp", { taskId, prompt: prompt.trim() });
      await refresh();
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
