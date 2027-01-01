"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RemoteEventRecovery } from "@myagent/protocol-sdk";
import { ChevronRight, GitBranch, Loader2, MessageSquareText, PlugZap, Send, ShieldCheck, Square } from "lucide-react";
import { AuthDialog } from "@/components/AuthDialog";
import { RemoteTaskThread } from "@/components/RemoteTaskThread";
import { RemoteGitCollabSection } from "@/components/remote/RemoteGitCollabSection";
import { createRemoteGitCollabAdapter } from "@/components/remote/remote-git-collab-model";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { webConfig } from "@/lib/app-config";
import { ensureAccessToken } from "@/lib/cloud-api";
import { CLOUD_SESSION_EVENT, loadCloudSession } from "@/lib/cloud-session";
import {
  claimPairing,
  loadPairings,
  parsePairingLink,
  removePairing,
  savePairing,
  RemoteEngineClient,
  type PendingApproval,
  type RemoteConnectionState,
  type RemotePairing,
  type RemoteProject,
  type RemoteTask,
  type TaskListSyncResult
} from "@/lib/remote-client";
import {
  applyTaskEvents,
  createEmptyTimeline,
  type RemoteDaemonEvent,
  type TaskTimelineState
} from "@/lib/remote-task-timeline";

/**
 * 远控页：手机 / 另一台电脑扫码或粘贴配对链接后，操作已配对的桌面端引擎。
 * 只做三件事：看任务与事件、处理审批、下发指令；其余能力由桌面端「同步范围」决定是否开放。
 */

interface LogLine {
  id: string;
  text: string;
}

function describeEvent(event: Record<string, unknown>): string | null {
  const type = String(event.type ?? "");
  const taskId = String(event.taskId ?? "");
  switch (type) {
    case "task.queued":
      return `任务 ${taskId} 进入队列`;
    case "task.started":
      return `任务 ${taskId} 开始执行`;
    case "task.finished":
      return `任务 ${taskId} 结束：${String(event.status ?? "")}`;
    case "approval.required":
      return `需要审批：${String(event.summary ?? "")}`;
    case "approval.resolved":
      return `审批${event.approved ? "已允许" : "已拒绝"}（${taskId}）`;
    case "dag.node_update":
      return `节点 ${String(event.title ?? event.nodeId ?? "")}：${String(event.status ?? "")}`;
    case "task.follow_up_queued":
      return `追问已排队（${taskId}）`;
    case "collab.changed":
      return `Git 协同状态更新：${String(event.reason ?? "refresh")}`;
    case "git.operation":
      return `Git 操作 ${String(event.action ?? "")}：${String(event.state ?? "")}`;
    default:
      return null;
  }
}

export default function RemotePage() {
  const [signedIn, setSignedIn] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [pairings, setPairings] = useState<RemotePairing[]>([]);
  const [active, setActive] = useState<RemotePairing | null>(null);
  const [peerOnline, setPeerOnline] = useState(false);
  const [linkInput, setLinkInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tasks, setTasks] = useState<RemoteTask[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [projects, setProjects] = useState<RemoteProject[]>([]);
  const [workspace, setWorkspace] = useState("");
  const [worktreeFolder, setWorktreeFolder] = useState("");
  const useWorktree = !!workspace && workspace === worktreeFolder;
  const [prompt, setPrompt] = useState("");
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [protocol, setProtocol] = useState<1 | 2>(1);
  const [connState, setConnState] = useState<RemoteConnectionState>("idle");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<TaskTimelineState>(() => createEmptyTimeline());
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<"tasks" | "git">("tasks");
  const [remoteAllowGitWrite, setRemoteAllowGitWrite] = useState(false);
  const [gitRefreshSignal, setGitRefreshSignal] = useState(0);
  const [gitBadge, setGitBadge] = useState<{ conflicts: number; inaccessible: number }>({ conflicts: 0, inaccessible: 0 });
  const [gitApprovalAck, setGitApprovalAck] = useState<Record<string, boolean>>({});

  const clientRef = useRef<RemoteEngineClient | null>(null);
  const snapshotIdRef = useRef<string | undefined>(undefined);
  const rowsRef = useRef<RemoteTask[]>([]);
  const selectedTaskIdRef = useRef<string | null>(null);
  selectedTaskIdRef.current = selectedTaskId;
  const eventRecordsRef = useRef<Map<number, RemoteDaemonEvent>>(new Map());
  const historyGenRef = useRef(0);

  const rebuildTimelineFromRecords = useCallback(() => {
    const events = [...eventRecordsRef.current.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, ev]) => ev);
    setTimeline(applyTaskEvents(createEmptyTimeline(true), events));
  }, []);

  const loadTaskHistory = useCallback(
    async (taskId: string) => {
      const client = clientRef.current;
      if (!client || !client.connected) return;
      const gen = ++historyGenRef.current;
      setLoadingHistory(true);
      try {
        const result = await client.request<{
          events?: Array<{ seq: number; event: RemoteDaemonEvent }>;
          hasMore?: boolean;
          nextBeforeSeq?: number | null;
        }>("task.events", { taskId, tail: true, limit: 160 });
        if (selectedTaskIdRef.current !== taskId || historyGenRef.current !== gen) return;
        for (const record of result.events ?? []) {
          if (!eventRecordsRef.current.has(record.seq)) {
            eventRecordsRef.current.set(record.seq, { ...record.event, seq: record.seq });
          }
        }
        rebuildTimelineFromRecords();
        setHasMore(Boolean(result.hasMore));
        setNextBeforeSeq(result.nextBeforeSeq ?? null);
      } catch (err) {
        if (selectedTaskIdRef.current === taskId && historyGenRef.current === gen) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (selectedTaskIdRef.current === taskId && historyGenRef.current === gen) {
          setLoadingHistory(false);
        }
      }
    },
    [rebuildTimelineFromRecords]
  );

  const loadOlderHistory = useCallback(async () => {
    const client = clientRef.current;
    const taskId = selectedTaskIdRef.current;
    if (!client || !client.connected || !taskId || !nextBeforeSeq || loadingOlder) return;
    const gen = historyGenRef.current;
    setLoadingOlder(true);
    try {
      const result = await client.request<{
        events?: Array<{ seq: number; event: RemoteDaemonEvent }>;
        hasMore?: boolean;
        nextBeforeSeq?: number | null;
      }>("task.events", { taskId, beforeSeq: nextBeforeSeq, limit: 160 });
      if (selectedTaskIdRef.current !== taskId || historyGenRef.current !== gen) return;
      for (const record of result.events ?? []) {
        eventRecordsRef.current.set(record.seq, { ...record.event, seq: record.seq });
      }
      rebuildTimelineFromRecords();
      setHasMore(Boolean(result.hasMore));
      setNextBeforeSeq(result.nextBeforeSeq ?? null);
    } catch (err) {
      if (selectedTaskIdRef.current === taskId && historyGenRef.current === gen) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (selectedTaskIdRef.current === taskId && historyGenRef.current === gen) {
        setLoadingOlder(false);
      }
    }
  }, [loadingOlder, nextBeforeSeq, rebuildTimelineFromRecords]);

  useEffect(() => {
    eventRecordsRef.current.clear();
    setTimeline(createEmptyTimeline());
    setHasMore(false);
    setNextBeforeSeq(null);
    if (!selectedTaskId) return;
    if (peerOnline) void loadTaskHistory(selectedTaskId);
  }, [selectedTaskId, peerOnline, loadTaskHistory]);

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const syncCapable = client.capabilities.includes("remote.tasks.snapshot.v1");
      const taskResult = syncCapable
        ? await client.request<TaskListSyncResult>("task.list", {
            limit: 20,
            acceptRowDelta: true,
            ...(snapshotIdRef.current ? { afterSnapshotId: snapshotIdRef.current } : {})
          })
        : null;
      const [approvalList, projectList] = await Promise.all([
        client.request<PendingApproval[]>("approval.list", {}),
        client.request<RemoteProject[]>("project.list", {})
      ]);
      if (client !== clientRef.current) return;
      if (taskResult) {
        snapshotIdRef.current = taskResult.snapshotId;
        if (!taskResult.unchanged) {
          if (taskResult.rows) {
            rowsRef.current = taskResult.rows;
          } else if (taskResult.delta) {
            const byId = new Map(rowsRef.current.map((task) => [task.id, task]));
            for (const row of taskResult.delta.upserts) byId.set(row.id, row);
            for (const id of taskResult.delta.removes) byId.delete(id);
            rowsRef.current = taskResult.order
              ? taskResult.order.map((id) => byId.get(id)).filter((task): task is RemoteTask => task !== undefined)
              : [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
          }
        }
      } else {
        const rows = await client.request<RemoteTask[]>("task.list", { limit: 20 });
        if (client !== clientRef.current) return;
        rowsRef.current = rows ?? [];
        snapshotIdRef.current = undefined;
      }
      setTasks(rowsRef.current);
      setApprovals(approvalList ?? []);
      setProjects(projectList ?? []);
      setWorkspace(prev => projectList?.some(project => project.path === prev) ? prev : projectList?.[0]?.path ?? "");
      setWorktreeFolder(prev => projectList?.some(project => project.path === prev) ? prev : "");
      setRemoteAllowGitWrite(client.capabilities.includes("remote.git.write.v1"));
      // 真实后端通过 remote.status 暴露当前宿主的实时 capabilities（settings.get 不在远端白名单内）。
      // 当前后端尚未发布 remote.git.write.v1 时，远控端严格保持只读，不呈现假可执行写入口。
      void client
        .request<{ enabled?: boolean; capabilities?: string[] }>("remote.status", {})
        .then((status) => {
          if (client === clientRef.current && Array.isArray(status?.capabilities)) {
            setRemoteAllowGitWrite(status.capabilities.includes("remote.git.write.v1"));
          }
        })
        .catch(() => {
          /* 若宿主未返回 capabilities，保持握手期能力位 / 默认只读判断 */
        });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // 登录态
  useEffect(() => {
    setSignedIn(Boolean(loadCloudSession()));
    setPairings(loadPairings());
    const onSession = () => setSignedIn(Boolean(loadCloudSession()));
    window.addEventListener(CLOUD_SESSION_EVENT, onSession);
    return () => window.removeEventListener(CLOUD_SESSION_EVENT, onSession);
  }, []);

  const pair = useCallback(
    async (code: string, material: { key?: string; hostPublicKeyB64?: string }, relay: string) => {
      setBusy(true);
      setError(null);
      try {
        const token = await ensureAccessToken();
        const pairing = await claimPairing(relay, token, code, material, navigator.userAgent.slice(0, 60));
        savePairing(pairing);
        setPairings(loadPairings());
        setActive(pairing);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    []
  );

  // 扫码进来：URL 上带 code + #k=（v1）/ #pk=（v2），登录后自动兑换
  useEffect(() => {
    if (!signedIn) return;
    const parsed = parsePairingLink(window.location.href);
    if (!parsed) return;
    window.history.replaceState(null, "", window.location.pathname);
    void pair(parsed.code, { key: parsed.key, hostPublicKeyB64: parsed.hostPublicKeyB64 }, parsed.relay || webConfig.cloudApiUrl);
  }, [signedIn, pair]);

  // 连接当前配对
  useEffect(() => {
    if (!active) return;
    const client = new RemoteEngineClient();
    clientRef.current = client;
    snapshotIdRef.current = undefined;
    rowsRef.current = [];
    const interrupted = "任务事件同步中断，正在自动重试";
    const recovery = new RemoteEventRecovery<RemoteDaemonEvent>({
      request: (method, params) => client.request(method, params),
      apply: (event, replay) => applyEvent(event, replay),
      onPruned: () => {
        eventRecordsRef.current.clear();
        if (selectedTaskIdRef.current) void loadTaskHistory(selectedTaskIdRef.current);
      },
      onInterrupted: failed => setError(old => failed ? interrupted : old === interrupted ? null : old),
      onRecovered: () => { rebuildTimelineFromRecords(); void refresh(); }
    });
    const offState = client.onState((next, message) => {
      setConnState(next);
      setProtocol(client.protocol);
      if (next !== "connected") recovery.disconnect();
      if (next === "failed" && message) setError(message);
      if (next === "connected") {
        setError(null);
        if (client.capabilities.includes("remote.events.ack.v1")) void recovery.connect();
        void refresh();
      }
    });
    const offPeer = client.onPeer((online) => {
      setPeerOnline(online);
      if (!online) { recovery.disconnect(); setWorktreeFolder(""); }
      if (online && client.protocol === 1) void refresh();
    });
    const applyEvent = (event: RemoteDaemonEvent, replay: boolean) => {
      const text = replay ? null : describeEvent(event);
      if (text) setLogs((prev) => [{ id: crypto.randomUUID(), text }, ...prev].slice(0, 40));
      const type = String(event.type ?? "");
      const seq = typeof event.seq === "number" ? event.seq : 0;
      if (selectedTaskIdRef.current && String(event.taskId ?? "") === selectedTaskIdRef.current) {
        if (type === "task.turn_edited" || type === "task.round_recalled") {
          historyGenRef.current++;
          eventRecordsRef.current.clear();
          setTimeline(createEmptyTimeline());
          setLoadingOlder(false);
          setHasMore(false);
          setNextBeforeSeq(null);
          void loadTaskHistory(selectedTaskIdRef.current);
        } else if (seq > 0) {
          if (!eventRecordsRef.current.has(seq)) {
            eventRecordsRef.current.set(seq, event);
            if (!replay) setTimeline((prev) => applyTaskEvents(prev, [event]));
          }
        } else {
          setTimeline((prev) => applyTaskEvents(prev, [event]));
        }
      }
      if (replay) return;
      if (type === "collab.changed" || type === "git.changed" || type === "git.operation") {
        setGitRefreshSignal((n) => n + 1);
      }
      if (type.startsWith("task.") || type.startsWith("approval.") || type === "plan.review_expired" || type === "remote.rows_changed") void refresh();
    };
    const offEvent = client.onEvent(event => {
      if (client.capabilities.includes("remote.events.ack.v1")) recovery.receive(event);
      else applyEvent(event, false);
    });
    setPeerOnline(false);
    setWorktreeFolder("");
    setWorkspace("");
    setProjects([]);
    setLogs([]);
    setConnState("connecting");
    void client.connect(active).catch((err) => setError(err instanceof Error ? err.message : String(err)));
    return () => {
      recovery.disconnect();
      offState();
      offPeer();
      offEvent();
      client.disconnect();
      clientRef.current = null;
      setPeerOnline(false);
      setConnState("idle");
    };
  }, [active, rebuildTimelineFromRecords, loadTaskHistory, refresh]);

  const dispatchTask = async () => {
    const client = clientRef.current;
    if (!client || !peerOnline || !prompt.trim()) return;
    setError(null);
    setWorktreeFolder("");
    try {
      const res = await client.request<{ taskId?: string }>("task.start", {
        prompt: prompt.trim(), workspace, isolation: useWorktree ? "worktree" : "local"
      });
      if (client !== clientRef.current) return;
      setPrompt("");
      await refresh();
      if (res?.taskId) setSelectedTaskId(res.taskId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const followUpTask = async (taskId: string, text: string) => {
    const client = clientRef.current;
    if (!client || !text.trim()) return;
    setError(null);
    try {
      await client.request("task.followUp", { taskId, prompt: text.trim() });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  const replyTaskInput = async (taskId: string, inputReply: import("@myagent/protocol-sdk").TaskInputReply) => {
    const client = clientRef.current;
    if (!client) return;
    setError(null);
    try {
      await client.request("task.followUp", { taskId, inputReply });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  const resolveApproval = async (approvalId: string, approved: boolean, feedback?: string) => {
    const client = clientRef.current;
    if (!client) return;
    setError(null);
    setBusy(true);
    try {
      await client.request("approval.resolve", {
        approvalId,
        approved,
        ...(feedback?.trim() ? { feedback: feedback.trim() } : {})
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelTask = async (taskId: string) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await client.request("task.cancel", { taskId });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const forget = (pairingId: string) => {
    removePairing(pairingId);
    setPairings(loadPairings());
    if (active?.pairingId === pairingId) {
      setSelectedTaskId(null);
      setActive(null);
    }
  };

  const gitAdapter = useMemo(
    () =>
      active
        ? createRemoteGitCollabAdapter({
            request: (m, p) => clientRef.current!.request(m, p as Record<string, unknown> | undefined)
          })
        : null,
    [active]
  );

  const selectedTask = useMemo(
    () => (selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [selectedTaskId, tasks]
  );

  if (active && selectedTask) {
    return (
      <>
        <RemoteTaskThread
          task={selectedTask}
          timeline={timeline}
          approvals={approvals}
          peerOnline={peerOnline}
          loadingHistory={loadingHistory}
          loadingOlder={loadingOlder}
          hasMore={hasMore}
          busy={busy}
          onBack={() => setSelectedTaskId(null)}
          onRefresh={() => {
            void refresh();
            void loadTaskHistory(selectedTask.id);
          }}
          onLoadOlder={() => void loadOlderHistory()}
          onFollowUp={(text) => followUpTask(selectedTask.id, text)}
          onReplyInput={(inputReply) => replyTaskInput(selectedTask.id, inputReply)}
          onCancel={() => cancelTask(selectedTask.id)}
          onResolveApproval={resolveApproval}
        />
        <AuthDialog open={authOpen} onClose={() => setAuthOpen(false)} />
      </>
    );
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-4 px-4 py-6">
      <header className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">远程操作</h1>
          <p className="text-xs text-muted-foreground">经云中继端到端加密操作已配对的桌面端</p>
        </div>
        {!signedIn && (
          <Button size="sm" onClick={() => setAuthOpen(true)}>
            登录
          </Button>
        )}
      </header>

      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}

      {!active && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">配对桌面端</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">
              在桌面端「设置 → 连接 → 远程操作」里生成配对码，用手机相机扫二维码，或把配对链接粘贴到下面。
            </p>
            <div className="flex gap-2">
              <Input
                value={linkInput}
                placeholder="粘贴配对链接"
                onChange={(e) => setLinkInput(e.target.value)}
                disabled={!signedIn || busy}
              />
              <Button
                disabled={!signedIn || busy || !linkInput.trim()}
                onClick={() => {
                  const parsed = parsePairingLink(linkInput);
                  if (!parsed) {
                    setError("配对链接不完整（需要包含配对码与端到端密钥材料）");
                    return;
                  }
                  void pair(
                    parsed.code,
                    { key: parsed.key, hostPublicKeyB64: parsed.hostPublicKeyB64 },
                    parsed.relay || webConfig.cloudApiUrl
                  );
                }}
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlugZap className="h-4 w-4" />}
                配对
              </Button>
            </div>
            {!signedIn && <p className="text-xs text-muted-foreground">配对需要与桌面端相同的云账号，请先登录。</p>}

            {pairings.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-muted-foreground">已配对设备</span>
                {pairings.map((item) => (
                  <div key={item.pairingId} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
                    <span className="min-w-0 flex-1 truncate">{item.hostName}</span>
                    {item.v === 2 && item.hostPublicKeyB64 ? null : (
                      <span className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-600">
                        旧版配对
                      </span>
                    )}
                    <Button size="sm" variant="outline" onClick={() => setActive(item)}>
                      连接
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => forget(item.pairingId)}>
                      移除
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {active && (
        <>
          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <CardTitle className="text-sm">
                {active.hostName}
                <span className={`ml-2 text-xs font-normal ${peerOnline ? "text-emerald-600" : "text-muted-foreground"}`}>
                  {connState === "handshaking" ? "握手中" : peerOnline ? "在线" : "桌面端离线"}
                </span>
                <span
                  className={`ml-2 rounded-full px-2 py-0.5 text-[11px] font-normal ${
                    protocol === 2 ? "bg-emerald-500/10 text-emerald-600" : "bg-amber-500/10 text-amber-600"
                  }`}
                >
                  {protocol === 2 ? "端到端 v2" : "端到端 v1"}
                </span>
              </CardTitle>
              <Button size="sm" variant="ghost" onClick={() => setActive(null)}>
                断开
              </Button>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              <label className="text-xs text-muted-foreground" htmlFor="remote-workspace">
                工作区
              </label>
              <select
                id="remote-workspace"
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm"
                value={workspace}
                onChange={(e) => { setWorkspace(e.target.value); setWorktreeFolder(""); }}
              >
                {projects.map((project) => (
                  <option key={project.path} value={project.path}>
                    {project.name}
                  </option>
                ))}
              </select>
              {workspace && (
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={useWorktree} disabled={!peerOnline} onChange={e => setWorktreeFolder(e.target.checked ? workspace : "")} />
                  本次使用 Git 工作树隔离（默认直连原项目目录，外部编辑器实时可见）
                </label>
              )}
              <div className="flex gap-2">
                <Input
                  value={prompt}
                  placeholder="给桌面端下发一条指令"
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void dispatchTask();
                  }}
                  disabled={!peerOnline}
                />
                <Button onClick={() => void dispatchTask()} disabled={!peerOnline || !prompt.trim()}>
                  <Send className="h-4 w-4" />
                  派发
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* 主机连接卡下紧凑分段切换：任务与审批 / Git 协同 */}
          <div
            role="tablist"
            aria-label="远程操作分区"
            className="grid grid-cols-2 gap-1.5 rounded-xl border border-border bg-surface p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "tasks"}
              onClick={() => setActiveTab("tasks")}
              className={`flex min-h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors ${
                activeTab === "tasks"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>任务与审批</span>
              {approvals.length > 0 && (
                <span className="rounded-full bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] text-[var(--warning-fg)] tabular-nums">
                  {approvals.length}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "git"}
              onClick={() => setActiveTab("git")}
              className={`flex min-h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors ${
                activeTab === "git"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Git 协同</span>
              {(gitBadge.conflicts > 0 || gitBadge.inaccessible > 0) && (
                <span className="rounded-full bg-[var(--danger-bg)] px-1.5 py-0.5 text-[10px] text-[var(--danger-fg)] tabular-nums">
                  {gitBadge.conflicts + gitBadge.inaccessible}
                </span>
              )}
            </button>
          </div>

          {activeTab === "git" ? (
            <RemoteGitCollabSection
              hostName={active.hostName}
              peerOnline={peerOnline}
              projects={projects}
              selectedProjectPath={workspace}
              onSelectProjectPath={setWorkspace}
              remoteAllowGitWrite={remoteAllowGitWrite}
              onPermissionDowngraded={() => setRemoteAllowGitWrite(false)}
              adapter={gitAdapter}
              refreshSignal={gitRefreshSignal}
              onSummaryChange={setGitBadge}
            />
          ) : (
            <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <ShieldCheck className="h-4 w-4" />
                待审批（{approvals.length}）
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {approvals.length === 0 && <p className="text-xs text-muted-foreground">暂无待审批</p>}
              {approvals.map((item) => {
                const isGitApproval = item.actionType.startsWith("git.");
                const gitDesktopOnly = isGitApproval && (item.approvalId.startsWith("git_") || !remoteAllowGitWrite);
                const detailTargets = item.payload?.details ?? [];
                const needsSecond = Boolean(
                  isGitApproval &&
                    (item.payload?.targets?.some((t) => t.requiresSecondConfirm || t.targetProtected) ||
                      detailTargets.some(
                        (d) =>
                          ("requiresSecondConfirm" in d && d.requiresSecondConfirm) ||
                          ("targetProtected" in d && d.targetProtected)
                      ))
                );
                const expired = Boolean(item.payload?.expiresAt && Date.now() >= item.payload.expiresAt);
                const stale = Boolean(item.payload?.stale);
                const acked = Boolean(gitApprovalAck[item.approvalId]);
                const remoteDiscardBlocked = item.actionType === "git.discard" || item.actionType === "git.discardPlan";
                const approveDisabled =
                  busy || remoteDiscardBlocked || gitDesktopOnly || expired || stale || (needsSecond && !acked);
                return (
                  <div key={item.approvalId} className="rounded-lg border border-border p-3 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium">
                      <span>{item.summary}</span>
                      {isGitApproval && (
                        <span className="rounded bg-secondary px-1.5 py-0.5 text-[10.5px] font-normal text-foreground-secondary">
                          {item.actionType === "git.commit"
                            ? "本地提交（不推送）"
                            : item.actionType === "git.merge"
                              ? "本地合并（不推送）"
                              : item.actionType === "git.push"
                                ? "远程推送（禁用 --force）"
                                : "Git 协同审批"}
                        </span>
                      )}
                    </div>
                    {isGitApproval && (
                      <div className="mt-1.5 space-y-1 rounded bg-surface p-2 text-[11px] text-foreground-secondary">
                        {item.payload?.repoName && (
                          <div>
                            仓库：<strong className="text-foreground">{item.payload.repoName}</strong>
                            {item.payload?.botName ? ` · 由 @${item.payload.botName} 请求` : ""}
                          </div>
                        )}
                        {detailTargets.length > 0
                          ? detailTargets.map((d, i) => (
                              <div key={d.targetKey ?? i} className="font-mono">
                                {"sourceBranch" in d && "targetBranch" in d
                                  ? `${d.sourceBranch} → ${d.targetBranch}`
                                  : "remote" in d && "localBranch" in d
                                    ? `${d.localBranch} → ${d.remote}/${d.remoteBranch}`
                                    : d.branch}
                                {"targetProtected" in d && d.targetProtected ? "（受保护分支）" : ""}
                              </div>
                            ))
                          : item.payload?.targets?.map((t, i) => (
                              <div key={t.targetKey ?? i} className="font-mono">
                                {t.sourceBranch && t.targetBranch
                                  ? `${t.sourceBranch} → ${t.targetBranch}`
                                  : t.remote && t.remoteBranch
                                    ? `${t.branch ?? ""} → ${t.remote}/${t.remoteBranch}`
                                    : t.branch ?? t.worktreePath ?? t.targetKey ?? "目标"}
                                {t.targetProtected ? "（受保护分支）" : ""}
                              </div>
                            ))}
                        {item.payload?.message && <div>提交说明：{item.payload.message}</div>}
                        {(item.payload?.excludesSummary || item.payload?.excludes?.length) && (
                          <div>
                            不会处理：
                            {item.payload.excludesSummary ??
                              item.payload.excludes?.map((e) => e.label).join("、")}
                          </div>
                        )}
                        {item.payload?.planFingerprint && (
                          <div className="font-mono text-muted-foreground">
                            快照指纹：{item.payload.planFingerprint.slice(0, 12)}
                          </div>
                        )}
                      </div>
                    )}
                    {item.payload?.command && (
                      <pre className="mt-1 overflow-x-auto rounded bg-muted px-2 py-1 font-code text-[11px]">{item.payload.command}</pre>
                    )}
                    {remoteDiscardBlocked && (
                      <p role="alert" className="mt-1.5 text-[11px] text-[var(--danger-fg)]">
                        远程设备永久禁止批准「丢弃改动」，请在桌面端本机处理。
                      </p>
                    )}
                    {!remoteDiscardBlocked && gitDesktopOnly && (
                      <p role="alert" className="mt-1.5 text-[11px] text-[var(--warning-fg)]">
                        Git 交付审批仅支持在本机桌面端人工批准，远端不可直接批准执行。
                      </p>
                    )}
                    {(expired || stale) && (
                      <p role="alert" className="mt-1.5 text-[11px] text-[var(--warning-fg)]">
                        {stale ? "目标快照已变化，该审批已作废，请在桌面端重新发起。" : "该审批已过期，无法允许，请拒绝并在桌面端重新发起。"}
                      </p>
                    )}
                    {needsSecond && !remoteDiscardBlocked && !gitDesktopOnly && !expired && !stale && (
                      <label className="mt-2 flex min-h-10 cursor-pointer items-center gap-2 rounded bg-[var(--warning-bg)] px-2 py-1.5 text-[11px] text-[var(--warning-fg)]">
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          checked={acked}
                          onChange={(e) =>
                            setGitApprovalAck((prev) => ({ ...prev, [item.approvalId]: e.target.checked }))
                          }
                        />
                        <span>我已知晓涉及受保护分支或外部工作树，确认本次操作</span>
                      </label>
                    )}
                    <div className="mt-2 flex gap-2">
                      <Button
                        size="sm"
                        variant="success"
                        className="min-h-10 flex-1 sm:flex-none"
                        disabled={approveDisabled}
                        onClick={() => void resolveApproval(item.approvalId, true)}
                      >
                        允许
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="min-h-10 flex-1 sm:flex-none"
                        disabled={busy}
                        onClick={() => void resolveApproval(item.approvalId, false)}
                      >
                        拒绝
                      </Button>
                    </div>
                  </div>
                );
              })}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center justify-between text-sm">
                <span>任务与对话</span>
                <span className="text-[11px] font-normal text-muted-foreground">点击查看完整思考与对话过程</span>
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {tasks.length === 0 && <p className="text-xs text-muted-foreground">还没有任务</p>}
              {tasks.map((task) => {
                const pendingCount = approvals.filter((a) => a.taskId === task.id).length;
                return (
                  <div
                    key={task.id}
                    className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs transition-colors hover:bg-surface"
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedTaskId(task.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <MessageSquareText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {task.title?.trim() || task.prompt}
                      </span>
                      {pendingCount > 0 && (
                        <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600">
                          {pendingCount} 待审
                        </span>
                      )}
                      <span className="shrink-0 text-muted-foreground">{task.status}</span>
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    </button>
                    {(task.status === "running" || task.status === "queued") && (
                      <Button size="sm" variant="ghost" onClick={() => void cancelTask(task.id)} aria-label="取消任务">
                        <Square className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-sm">实时事件</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-1">
              {logs.length === 0 && <p className="text-xs text-muted-foreground">等待桌面端事件…</p>}
              {logs.map((line) => (
                <div key={line.id} className="truncate text-xs text-muted-foreground">
                  {line.text}
                </div>
              ))}
            </CardContent>
          </Card>
            </>
          )}
        </>
      )}

      <AuthDialog open={authOpen} onClose={() => setAuthOpen(false)} />
    </main>
  );
}
