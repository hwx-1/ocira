import { mobileDeviceName } from "../lib/device-name";
import Constants from "expo-constants";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, Platform } from "react-native";
import { drainEventGap, EVENT_PAGE_SIZE } from "../lib/event-backfill";
import { describeEvent, eventTone, type Tone } from "../lib/format";
import { loadPairings, removePairings, savePairing, type PairingIdentity } from "../lib/pairings";
import { createRemoteSnapshots } from "../lib/remote-snapshots";
import {
  configureNotificationHandler,
  getPushState,
  notifyLocal,
  readPushPermission,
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

interface RemoteContextValue {
  pairings: RemotePairingRecord[];
  pairingWarning: string | null;
  retryPairings: () => void;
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
    attachmentIds?: string[],
    returnAttemptId?: string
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
  const { api, session } = useSession();
  const userId = session?.user.id;
  const gateway = api.getServerUrl();
  const owner = useMemo(() => userId ? { userId, gateway } : null, [userId, gateway]);
  const [pairingWarning, setPairingWarning] = useState<string | null>(null);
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
  const accountRef = useRef<PairingIdentity | null>(null);
  const pairingLoadRef = useRef(0);
  const snapshots = useMemo(() => createRemoteSnapshots(), []);
  const pushAttempt = useRef(0);
  /** 事件流续订状态：token 绑定当前配对，跨重连复用 */
  const streamRef = useRef<{ pairingId?: string; token?: string; ready?: boolean; pendingHead?: number; lastSeq: number; unacked: number }>({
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
    snapshots.clear();
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = null;
    setResyncedAt(null);
    setError(null);
    ++pushAttempt.current;
    setPushState(previous => ({ permission: previous.permission, remote: false, remoteMessage: null }));
  }, [snapshots]);

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    const account = accountRef.current;
    if (!client || !account) return;
    await snapshots.refresh(JSON.stringify([account.gateway, account.userId]), client, view => {
      setTasks(view.tasks);
      setArchivedTasks(view.archivedTasks);
      setApprovals(view.approvals);
      setProjects(view.projects);
      setTaskModels(view.models);
      if (view.resynced) setResyncedAt(Date.now());
    }, err => setError(err instanceof Error ? err.message : String(err)));
  }, [snapshots]);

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
    const token = stream.token;
    if (!token || !client?.connected || (!force && (stream.unacked === 0 || stream.pendingHead !== undefined))) return;
    stream.unacked = 0;
    try {
      const response = await client.request<{ catchUpTo?: number }>("remote.ack", { streamToken: token, seq: stream.lastSeq });
      return response?.catchUpTo;
    } catch {
      if (stream.token === token) stream.token = undefined;
    }
  }, []);

  const backfillRunningRef = useRef<typeof streamRef.current | null>(null);
  const backfill = useCallback(async (fromSeq: number, targetSeq?: number) => {
    const client = clientRef.current;
    const stream = streamRef.current;
    if (!client?.connected) return;
    stream.pendingHead = Math.max(stream.pendingHead ?? 0, targetSeq ?? 0);
    if (backfillRunningRef.current === stream) return;
    backfillRunningRef.current = stream;
    try {
      // 大缺口必须循环补完：宿主在收到 gapTo 的 ack 前会保持 paused，单次 500 条会永久卡住。
      const result = await drainEventGap({
        fromSeq,
        toSeq: targetSeq,
        pageSize: EVENT_PAGE_SIZE,
        shouldContinue: () => streamRef.current === stream && clientRef.current === client && client.connected,
        fetchPage: (cursor, limit) =>
          client.request<TaskEventsResult>("task.events", { sinceSeq: cursor, limit }),
        onPruned: () => setResyncedAt(Date.now()),
        onRecord: (record) => {
          handleEventRef.current({ ...record.event, seq: record.seq }, { replay: true });
        },
        onAck: async cursor => {
          if (streamRef.current !== stream) return;
          stream.lastSeq = Math.max(stream.lastSeq, cursor);
          const head = await flushAck(true);
          return Math.max(head ?? 0, stream.pendingHead ?? 0);
        }
      });
      if (streamRef.current === stream && result.completed) scheduleRefresh();
    } catch {
      // 保留当前 lastSeq；下一次 gap / 重连 / 手动刷新会继续，不推进未收到的事件。
    } finally {
      if (backfillRunningRef.current === stream) backfillRunningRef.current = null;
      stream.pendingHead = undefined;
    }
  }, [flushAck, scheduleRefresh]);

  const ensureSubscription = useCallback(async () => {
    const client = clientRef.current;
    if (!client?.connected || !client.capabilities.includes("remote.events.ack.v1")) return;
    const stream = streamRef.current;
    const current = () => streamRef.current === stream && clientRef.current === client && client.connected;
    const { token, lastSeq } = stream;
    stream.pendingHead = lastSeq;
    try {
      let result: RemoteSubscribeResult;
      try {
        result = await client.request<RemoteSubscribeResult>("remote.subscribe",
          token ? { resume: { streamToken: token, lastSeq } } : {});
      } catch {
        if (!token || !current()) return;
        // The host may have restarted. A fresh token must not erase our local cursor.
        result = await client.request<RemoteSubscribeResult>("remote.subscribe", {});
      }
      if (!current()) return;
      stream.token = result.streamToken;
      const start = stream.ready ? Math.min(lastSeq, result.headSeq) : result.resumedFromSeq;
      const head = Math.max(result.headSeq, stream.pendingHead ?? 0);
      stream.ready = true;
      stream.lastSeq = start;
      if (head > start) await backfill(start + 1, head);
    } catch {
      if (current()) stream.token = undefined;
    } finally {
      if (current() && backfillRunningRef.current !== stream) stream.pendingHead = undefined;
    }
  }, [backfill]);

  /** Revoke only the currently authenticated pairing, and don't delay removing local keys. */
  const releasePush = useCallback(async (pairingId: string | undefined) => {
    const client = clientRef.current;
    if (!pairingId || !client?.connected || client.activePairingId !== pairingId ||
        !client.capabilities.includes("notifications.remote-push.v1")) return;
    ++pushAttempt.current;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.request("notifications.unregisterPush", {}),
        new Promise<void>((resolve) => { timeout = setTimeout(resolve, 1_200); })
      ]);
    } catch { /* A host already offline can be revoked in the desktop pairing list. */ }
    finally { if (timeout) clearTimeout(timeout); }
  }, []);

  /** Token acquisition isn't successful delivery. Show offline push only after host registration. */
  const applyPushState = useCallback(async (next: PushState) => {
    const attempt = ++pushAttempt.current;
    const client = clientRef.current;
    const update = (state: PushState) => {
      if (pushAttempt.current === attempt && client === clientRef.current) setPushState(state);
    };
    if (!next.remote || !next.token) {
      update(next);
      if (next.permission !== "granted") await releasePush(client?.activePairingId);
      return;
    }
    const offline = (remoteMessage: string) => update({ ...next, remote: false, remoteMessage });
    if (!client?.connected) { offline("桌面端未连接；连接后再注册离线通知"); return; }
    const harmony = (Platform.OS as string) === "harmony";
    if (!client.capabilities.includes("notifications.remote-push.v1") ||
        (harmony && !client.capabilities.some(capability => capability === "notifications.harmony-push.v1"))) {
      offline(harmony ? "桌面端未启用鸿蒙 Push Kit，仍可使用在线通知" : "此桌面端不支持离线通知");
      return;
    }
    offline("正在向桌面端注册离线通知…");
    try {
      const result = await client.request<{ registered?: boolean; reason?: string }>("notifications.registerPush", {
        token: next.token,
        platform: Platform.OS,
        clientName: mobileDeviceName()
      });
      if (result?.registered !== true) {
        offline(result?.reason === "harmony_not_configured"
          ? "桌面端未配置鸿蒙 Push Kit，仍可使用在线通知"
          : "桌面端未接受离线通知注册，仍可使用在线通知");
        return;
      }
      update(next);
    } catch {
      offline("离线通知注册失败，仍可使用在线通知");
    }
  }, [releasePush]);

  /** 用户主动开启：申请通知权限 + 尝试离线推送（没有 APNs 凭证时降级为仅在线通知） */
  const enablePush = useCallback(async () => {
    const stream = streamRef.current;
    const attempt = ++pushAttempt.current;
    const next = await setupPush();
    if (attempt === pushAttempt.current && streamRef.current === stream) await applyPushState(next);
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
        if (stream.pendingHead !== undefined) {
          stream.pendingHead = Math.max(stream.pendingHead, seq);
        } else {
          stream.lastSeq = Math.max(stream.lastSeq, seq);
          stream.unacked += 1;
          if (!replay && stream.unacked >= ACK_BATCH) void flushAck();
        }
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
      if (!replay && (event.botReminder !== true || (event.botReminderSilent === false && type !== "plan.review_required"))
          && (type === "approval.required" || type === "plan.review_required" || type === "task.finished") && AppState.currentState !== "active") {
        const stream = streamRef.current;
        const needsDecision = type !== "task.finished";
        const waitingInput = event.status === "waiting_input";
        void notifyLocal(
          type === "plan.review_required" ? "等待批准执行计划" : needsDecision ? "需要审批" : waitingInput ? "等待你的回答" : "任务已结束",
          event.botReminder === true ? "请打开 Ocira 查看任务" : needsDecision
            ? String(event.summary ?? (type === "plan.review_required" ? "请查看计划并决定是否执行" : "桌面端等待你的确认"))
            : waitingInput ? "请查看问题并回复" : `状态：${String(event.status ?? "")}`,
          { type, taskId: String(event.taskId ?? ""), approvalId: String(event.approvalId ?? "") },
          event.botReminder === true ? () => streamRef.current === stream && !!clientRef.current?.connected
            && AppState.currentState !== "active" : undefined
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
          type === "bot.run.updated" ||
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
      if (clientRef.current !== client) return;
      setState(next);
      if (next === "failed") setError(message ?? "远程操作连接失败");
      if (next === "connected") {
        setError(null);
        setProtocol(client.protocol);
        setCapabilities([...client.capabilities]);
      }
      if (next !== "connected") {
        if (streamRef.current.ready) streamRef.current = { ...streamRef.current, pendingHead: undefined };
        setCapabilities([]);
      }
    });
    client.onPeer((online) => {
      if (clientRef.current !== client) return;
      if (!online) snapshots.clear();
      setPeerOnline(online);
    });
    client.onEvent((event) => {
      if (clientRef.current === client) handleEventRef.current(event);
    });
    clientRef.current = client;
    return client;
  }, [snapshots]);

  const retryPairings = useCallback(() => {
    if (!owner || accountRef.current !== owner) return;
    const generation = ++pairingLoadRef.current;
    const current = () => accountRef.current === owner && pairingLoadRef.current === generation;
    setPairingWarning(null);
    void (async () => {
      const { records, unverified } = await loadPairings(owner, () => api.listPairingProofs(), current);
      if (!current()) return;
      const savedId = await prefs.get<string>(ACTIVE_PAIRING_PREF, "");
      if (!current()) return;
      setPairings(records);
      if (unverified) setPairingWarning("部分旧配对尚未通过当前账号验证，已暂时隐藏。联网后可重试或重新扫码配对。");
      const found = records.find((item) => item.pairingId === savedId);
      if (found) setActive(previous => previous ?? found);
    })().catch(() => {
      if (current()) setPairingWarning("读取已配对设备失败，请重试。");
    });
  }, [api, owner]);

  // Clear visible data before painting a new account. Detach the old client
  // immediately, but allow its bounded notification revocation to finish.
  useLayoutEffect(() => {
    const previous = accountRef.current;
    accountRef.current = owner;
    ++pairingLoadRef.current;
    if (previous && previous !== owner) {
      const old = clientRef.current;
      const releasing = releasePush(old?.activePairingId);
      clientRef.current = null;
      void releasing.finally(() => old?.disconnect());
      streamRef.current = { lastSeq: 0, unacked: 0 };
      clearData();
      setState("idle");
      setPeerOnline(false);
      setCapabilities([]);
      setProtocol(1);
      setPairingWarning(null);
      setPairings([]);
      setActive(null);
      void removePairings(previous).catch(() => undefined);
      void prefs.set(ACTIVE_PAIRING_PREF, "");
    }
    if (owner) retryPairings();
    return () => { ++pairingLoadRef.current; };
  }, [owner, clearData, releasePush, retryPairings]);

  // A pairing change invalidates both snapshot cursors and event high-water
  // marks. Automatic reconnects within the same pairing keep stream state.
  useLayoutEffect(() => {
    clearData();
    const client = getClient();
    const stream = streamRef.current = { pairingId: active?.pairingId, lastSeq: 0, unacked: 0 };
    setPeerOnline(false);
    setProtocol(1);
    setCapabilities([]);
    if (!active) {
      client.disconnect();
      setState("idle");
      return;
    }
    void client.connect(active).catch((err: unknown) => {
      if (streamRef.current === stream) setError(err instanceof Error ? err.message : String(err));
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
    let current = true;
    const stream = streamRef.current;
    const attempt = ++pushAttempt.current;
    void getPushState().then(next => {
      if (current && attempt === pushAttempt.current && streamRef.current === stream) return applyPushState(next);
    });
    return () => { current = false; };
  }, [state, applyPushState]);

  // Returning from OS settings must revoke an opted-out phone even if the connection
  // survived. This is a permission read only; never request a token just for resuming.
  useEffect(() => {
    if (state !== "connected") return;
    let current = true;
    const sub = AppState.addEventListener("change", status => {
      if (status !== "active") return;
      const stream = streamRef.current;
      const attempt = pushAttempt.current;
      void readPushPermission().catch(() => "undetermined" as const).then(permission => {
        if (permission === "granted" || !current || streamRef.current !== stream || pushAttempt.current !== attempt) return;
        return applyPushState({ permission, remote: false, remoteMessage: null });
      });
    });
    return () => { current = false; sub.remove(); };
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
      snapshots.clear();
      clientRef.current?.disconnect();
    },
    [snapshots]
  );

  const request = useCallback(<T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const client = clientRef.current;
    if (!client || !active || accountRef.current !== owner || client.activePairingId !== active.pairingId) {
      return Promise.reject(new Error("桌面连接已变更，请重新选择设备"));
    }
    return client.request<T>(method, params);
  }, [active, owner]);

  const subscribeEvents = useCallback((listener: (event: DaemonEvent, opts?: { replay?: boolean }) => void) => {
    extraListenersRef.current.add(listener);
    return () => {
      extraListenersRef.current.delete(listener);
    };
  }, []);

  const connect = useCallback((pairing: RemotePairingRecord) => {
    if (!owner || owner !== accountRef.current || pairing.relay !== owner.gateway) return;
    const saved = pairings.find(record => record.pairingId === pairing.pairingId);
    if (!saved) return;
    ++pairingLoadRef.current;
    setActive({ ...saved });
    void prefs.set(ACTIVE_PAIRING_PREF, pairing.pairingId);
  }, [owner, pairings]);

  const disconnect = useCallback(() => {
    if (owner !== accountRef.current) return;
    ++pairingLoadRef.current;
    setActive(null);
    void prefs.set(ACTIVE_PAIRING_PREF, "");
  }, [owner]);

  const addPairing = useCallback(async (record: RemotePairingRecord) => {
    if (!owner || owner !== accountRef.current) throw new Error("账号或服务器已变更，请重新配对");
    const generation = ++pairingLoadRef.current;
    await savePairing(record, owner);
    if (owner !== accountRef.current) throw new Error("账号或服务器已变更，请重新配对");
    setPairings(previous => [record, ...previous.filter(item => item.pairingId !== record.pairingId)]);
    if (generation !== pairingLoadRef.current) return;
    setActive(record);
    await prefs.set(ACTIVE_PAIRING_PREF, record.pairingId);
  }, [owner]);

  const forget = useCallback(async (pairingId: string) => {
    if (!owner || owner !== accountRef.current) return;
    ++pairingLoadRef.current;
    await releasePush(pairingId);
    if (owner !== accountRef.current) return;
    await removePairings(owner, pairingId);
    if (owner !== accountRef.current) return;
    setPairings(previous => previous.filter(item => item.pairingId !== pairingId));
    if (streamRef.current.pairingId === pairingId) {
      setActive(null);
      await prefs.set(ACTIVE_PAIRING_PREF, "");
    }
  }, [owner, releasePush]);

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
      attachmentIds?: string[],
      returnAttemptId?: string
    ) => {
      try {
        return await request<{ queued?: boolean; round?: number }>("task.followUp", {
          taskId,
          prompt: prompt.trim(),
          ...(modelChoice ? { modelChoice } : {}),
          ...(attachmentIds?.length ? { attachmentIds } : {}),
          ...(returnAttemptId && { returnAttemptId })
        });
      } finally {
        // If a reply was lost, get the current round. Never auto-resend the prompt.
        await refresh();
      }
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
      pairingWarning,
      retryPairings,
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
      pairingWarning,
      retryPairings,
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
