"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AttachmentInfo, ProjectInfo, WorktreeDiffResult } from "@myagent/protocol-sdk";
import type { AgentRpcClient } from "./cloud-client";
import { rpcErrorMessage } from "./workspace-tabs";
import { applyTaskEvent, emptyDetail, type ApprovalItem, type TaskDetail, type TaskRow } from "./timeline";

interface TaskEventsResult {
  events: { seq: number; taskId: string; event: Record<string, unknown> }[];
}

/**
 * 任务线程数据源：任务列表 + 按任务聚合的时间线 + 待审批 + 已注册项目。
 * 实时事件与断线回放（task.events 按 seq 续传）共用同一 reducer。
 */
export function useWorkspace(client: AgentRpcClient | null, ready: boolean) {
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [details, setDetails] = useState<Record<string, TaskDetail>>({});
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const detailsRef = useRef(details);
  detailsRef.current = details;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  /** 正在回放加载的任务：期间到达的实时事件先入缓冲，回放完成后按 seq 归并 */
  const loadingTasksRef = useRef<Set<string>>(new Set());
  const liveBufferRef = useRef<Record<string, Record<string, unknown>[]>>({});

  const refreshTasks = useCallback(async () => {
    if (!client) return;
    setTasks(await client.call<TaskRow[]>("task.list", { limit: 100 }));
  }, [client]);

  const refreshApprovals = useCallback(async () => {
    if (!client) return;
    setApprovals(await client.call<ApprovalItem[]>("approval.list"));
  }, [client]);

  const refreshProjects = useCallback(async () => {
    if (!client) return;
    setProjects(await client.call<ProjectInfo[]>("project.list"));
  }, [client]);

  const loadBasics = useCallback(async () => {
    if (!client) return;
    setLoading(true);
    setError(null);
    // 重连后旧详情失效，选中时按 seq 全量回放重建
    setDetails((prev) => {
      const next: Record<string, TaskDetail> = {};
      for (const [id, d] of Object.entries(prev)) next[id] = { ...d, loaded: false };
      return next;
    });
    const results = await Promise.allSettled([refreshTasks(), refreshApprovals(), refreshProjects()]);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (failed) setError(rpcErrorMessage(failed.reason, "加载工作台数据失败"));
    setLoading(false);
  }, [client, refreshTasks, refreshApprovals, refreshProjects]);

  /** 切换设备时清空上一台设备的缓存：离线设备的加载会失败，残留数据会被误读成当前设备的 */
  const reset = useCallback(() => {
    loadingTasksRef.current.clear();
    liveBufferRef.current = {};
    setTasks([]);
    setDetails({});
    setApprovals([]);
    setProjects([]);
    setError(null);
  }, []);

  /** 拉取任务历史事件并重建时间线（force=true 时强制重建，供重连 / 手动刷新） */
  const ensureDetail = useCallback(
    async (taskId: string, force = false) => {
      if (!client) return;
      const existing = detailsRef.current[taskId];
      if ((!force && existing?.loaded) || loadingTasksRef.current.has(taskId)) return;
      loadingTasksRef.current.add(taskId);
      try {
        const res = await client.call<TaskEventsResult>("task.events", { taskId, sinceSeq: 0, limit: 2000 });
        let detail = emptyDetail(true);
        for (const row of res.events) detail = applyTaskEvent(detail, { ...row.event, seq: row.seq });
        for (const ev of liveBufferRef.current[taskId] ?? []) detail = applyTaskEvent(detail, ev);
        delete liveBufferRef.current[taskId];
        setDetails((prev) => ({ ...prev, [taskId]: detail }));
      } catch {
        setDetails((prev) => ({ ...prev, [taskId]: prev[taskId] ?? emptyDetail(true) }));
      } finally {
        loadingTasksRef.current.delete(taskId);
      }
    },
    [client]
  );

  useEffect(() => {
    if (!client || !ready) return;

    const unsubConn = client.onConnectionChange((ok) => {
      if (ok) void loadBasics();
    });

    const unsubEvent = client.onEvent((raw) => {
      const ev = raw as Record<string, unknown>;
      const type = String(ev.type ?? "");
      if (type === "project.added" || type === "project.removed") {
        void refreshProjects().catch(() => undefined);
        return;
      }
      if (type === "approval.required") {
        const item: ApprovalItem = {
          approvalId: String(ev.approvalId),
          taskId: String(ev.taskId),
          riskLevel: ev.riskLevel as ApprovalItem["riskLevel"],
          actionType: String(ev.actionType),
          summary: String(ev.summary ?? ""),
          payload: (ev.payload ?? {}) as ApprovalItem["payload"],
          createdAt: Date.now()
        };
        setApprovals((prev) => (prev.some((a) => a.approvalId === item.approvalId) ? prev : [...prev, item]));
      }
      if (type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId));
      }

      const taskId = typeof ev.taskId === "string" ? ev.taskId : null;
      if (!taskId) return;

      if (type === "task.queued") {
        setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, status: "queued" } : t)));
      }
      if (type === "task.started" || type === "task.follow_up") {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === taskId
              ? {
                  ...t,
                  status: "running",
                  updatedAt: Date.now(),
                  round: type === "task.follow_up" ? Number(ev.round ?? t.round) : t.round
                }
              : t
          )
        );
      }
      if (type === "task.finished") {
        const status = ev.status === "completed" ? "completed" : ev.status === "cancelled" ? "cancelled" : "failed";
        setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, status, updatedAt: Date.now() } : t)));
      }
      if (type === "worktree.applied" || type === "worktree.discarded") {
        const worktreeState = type === "worktree.applied" ? "applied" : "discarded";
        setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, worktreeState } : t)));
      }
      // 其他端（桌面 / CLI / 手机）派发的新任务：补拉列表
      if (type === "dag.plan_created" && !tasksRef.current.some((t) => t.id === taskId)) {
        void refreshTasks().catch(() => undefined);
      }

      const detail = detailsRef.current[taskId];
      if (detail?.loaded) {
        setDetails((prev) => {
          const cur = prev[taskId];
          if (!cur?.loaded) return prev;
          const next = applyTaskEvent(cur, ev);
          return next === cur ? prev : { ...prev, [taskId]: next };
        });
      } else if (loadingTasksRef.current.has(taskId)) {
        (liveBufferRef.current[taskId] ??= []).push(ev);
      }
    });

    // ready 蕴含连接已建立：挂载即拉一次快照，重连由 onConnectionChange 再触发
    void loadBasics();

    return () => {
      unsubConn();
      unsubEvent();
    };
  }, [client, ready, loadBasics, refreshProjects, refreshTasks]);

  const startTask = useCallback(
    async (params: {
      prompt: string;
      workspace: string;
      expertId?: string;
      preferredModelId?: string;
      isolation?: "local" | "worktree";
      attachmentIds?: string[];
    }) => {
      if (!client) throw new Error("云端引擎未连接");
      const res = await client.call<{ taskId: string; status: string; isolation?: string; branch?: string }>("task.start", {
        prompt: params.prompt,
        workspace: params.workspace,
        expertId: params.expertId || undefined,
        preferredModelId: params.preferredModelId || undefined,
        isolation: params.isolation ?? "local",
        attachmentIds: params.attachmentIds && params.attachmentIds.length > 0 ? params.attachmentIds : undefined
      });
      const now = Date.now();
      const row: TaskRow = {
        id: res.taskId,
        prompt: params.prompt,
        workspacePath: params.workspace,
        status: res.status === "queued" ? "queued" : "running",
        createdAt: now,
        updatedAt: now,
        isolation: params.isolation ?? "local",
        branchName: res.branch ?? null,
        worktreeState: res.branch ? "active" : null,
        round: 1,
        attachmentIds: params.attachmentIds ?? []
      };
      setTasks((prev) => [row, ...prev.filter((t) => t.id !== res.taskId)]);
      setDetails((prev) => ({ ...prev, [res.taskId]: emptyDetail(true) }));
      return res.taskId;
    },
    [client]
  );

  /** 同任务续跑：携带历史上下文在同一工作目录 / 工作树上继续执行 */
  const followUp = useCallback(
    async (taskId: string, prompt: string, expertId?: string, preferredModelId?: string, attachmentIds?: string[]) => {
      if (!client) throw new Error("云端引擎未连接");
      const res = await client.call<{ taskId: string; round: number; status: string }>("task.followUp", {
        taskId,
        prompt,
        expertId: expertId || undefined,
        preferredModelId: preferredModelId || undefined,
        attachmentIds: attachmentIds && attachmentIds.length > 0 ? attachmentIds : undefined
      });
      setTasks((prev) =>
        prev.map((t) =>
          t.id === taskId
            ? { ...t, status: res.status === "queued" ? "queued" : "running", round: res.round, updatedAt: Date.now() }
            : t
        )
      );
      return res.round;
    },
    [client]
  );

  const cancelTask = useCallback(
    async (taskId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      return client.call<{ cancelled: boolean; message?: string }>("task.cancel", { taskId });
    },
    [client]
  );

  const fetchWorktreeDiff = useCallback(
    async (taskId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      return client.call<WorktreeDiffResult>("worktree.diff", { taskId });
    },
    [client]
  );

  const applyWorktree = useCallback(
    async (taskId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      const res = await client.call<{ applied: boolean; changedFiles: number; message: string }>("worktree.apply", { taskId });
      if (res.applied) setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, worktreeState: "applied" } : t)));
      return res;
    },
    [client]
  );

  const discardWorktree = useCallback(
    async (taskId: string) => {
      if (!client) throw new Error("云端引擎未连接");
      const res = await client.call<{ discarded: boolean }>("worktree.discard", { taskId });
      setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, worktreeState: "discarded" } : t)));
      return res;
    },
    [client]
  );

  const resolveApproval = useCallback(
    async (approvalId: string, approved: boolean) => {
      if (!client) throw new Error("云端引擎未连接");
      await client.call("approval.resolve", { approvalId, approved });
      setApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId));
      // 乐观更新已加载时间线中的审批卡片（广播到达后按 seq 幂等覆盖）
      setDetails((prev) => {
        const next = { ...prev };
        for (const [id, d] of Object.entries(prev)) {
          if (!d.items.some((it) => it.kind === "approval" && it.approval.approvalId === approvalId)) continue;
          next[id] = {
            ...d,
            items: d.items.map((it) =>
              it.kind === "approval" && it.approval.approvalId === approvalId ? { ...it, resolved: true, approved } : it
            )
          };
        }
        return next;
      });
    },
    [client]
  );

  const addProject = useCallback(
    async (path: string, name?: string) => {
      if (!client) throw new Error("云端引擎未连接");
      const info = await client.call<ProjectInfo>("project.add", { path, name: name || undefined });
      setProjects((prev) => [...prev.filter((p) => p.path !== info.path), info]);
      return info;
    },
    [client]
  );

  const removeProject = useCallback(
    async (path: string) => {
      if (!client) throw new Error("云端引擎未连接");
      await client.call("project.remove", { path });
      setProjects((prev) => prev.filter((p) => p.path !== path));
    },
    [client]
  );

  const uploadAttachment = useCallback(
    async (input: { name: string; mimeType: string; data: string }) => {
      if (!client) throw new Error("云端引擎未连接");
      return client.call<AttachmentInfo>("attachment.upload", input);
    },
    [client]
  );

  return {
    tasks,
    details,
    approvals,
    projects,
    loading,
    error,
    ensureDetail,
    startTask,
    followUp,
    cancelTask,
    fetchWorktreeDiff,
    applyWorktree,
    discardWorktree,
    resolveApproval,
    addProject,
    removeProject,
    uploadAttachment,
    refreshTasks,
    refreshProjects,
    reset,
    reload: loadBasics
  };
}

export type WorkspaceApi = ReturnType<typeof useWorkspace>;
