import { useCallback, useEffect, useRef, useState } from "react";
import type { AddPersonalModelInput, UpdatePersonalModelInput, ExpertConfig, LocalSkillView, LogicalModel, ModelPoolSnapshot, TaskModelChoice, TaskModelOption, WorktreeDiffResult } from "@myagent/protocol-sdk";
import { t } from "../lib/i18n";
import type { ManagedMemory, MemoryPatch } from "../lib/memory-manager";
import { daemonRpc, type ConnectionState } from "../lib/daemon-rpc";
import {
  applyTaskEvent,
  emptyDetail,
  type ApprovalItem,
  type AttachmentInfo,
  type ComputerActionEntry,
  type ComputerFrameSnapshot,
  type PluginInfo,
  type ProjectInfo,
  type TaskDetail,
  turnEndStatus,
  type TaskSummary
} from "../lib/workspace-types";

interface TaskEventsResult {
  events: { seq: number; taskId: string; event: Record<string, unknown>; createdAt?: number }[];
}

/**
 * 工作台数据源：任务列表 + 按任务聚合的时间线 + 专家 / 模型 / 待审批。
 * 实时事件与断线回放（task.events 按 seq 续传）共用同一 reducer。
 */
export function useWorkspace(enabled: boolean) {
  const [connState, setConnState] = useState<ConnectionState>(daemonRpc.getState());
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [tasksReady, setTasksReady] = useState(false);
  const [details, setDetails] = useState<Record<string, TaskDetail>>({});
  const [experts, setExperts] = useState<ExpertConfig[]>([]);
  const expertRead = useRef(0);
  const [models, setModels] = useState<LogicalModel[]>([]);
  const [taskModels, setTaskModels] = useState<TaskModelOption[] | null>(null);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [skills, setSkills] = useState<LocalSkillView[]>([]);
  const [memories, setMemories] = useState<ManagedMemory[]>([]);
  const [memoriesReady, setMemoriesReady] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const memoryRead = useRef(0);
  const [computerActions, setComputerActions] = useState<ComputerActionEntry[]>([]);
  const [latestComputerFrame, setLatestComputerFrame] = useState<ComputerFrameSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  /** 正在回放加载的任务：期间到达的实时事件先入缓冲，回放完成后按 seq 归并 */
  const loadingTasksRef = useRef<Set<string>>(new Set());
  const liveBufferRef = useRef<Record<string, Record<string, unknown>[]>>({});

  const refreshTasks = useCallback(async () => {
    const list = await daemonRpc.request<TaskSummary[]>("task.list", { limit: 100 });
    setTasks(list.filter((t) => !(t as { groupId?: string | null }).groupId));
    setTasksReady(true);
  }, []);

  const refreshExperts = useCallback(async () => {
    const version = ++expertRead.current;
    const list = await daemonRpc.request<ExpertConfig[]>("experts.list", { includeDisabled: true });
    if (version === expertRead.current) setExperts(list);
  }, []);

  const applyExpert = useCallback((saved: ExpertConfig) => {
    ++expertRead.current;
    setExperts((previous) => previous.some((expert) => expert.id === saved.id)
      ? previous.map((expert) => expert.id === saved.id ? saved : expert)
      : [...previous, saved]);
    // Keep returned state immediately, then reconcile any out-of-band watcher updates.
    void refreshExperts().catch(() => undefined);
  }, [refreshExperts]);

  const saveExpert = useCallback(async (input: unknown) => {
    const saved = await daemonRpc.request<ExpertConfig>("experts.save", { expert: input });
    applyExpert(saved);
    return saved;
  }, [applyExpert]);

  const deleteExpert = useCallback(async (id: string) => {
    const result = await daemonRpc.request<{ deleted: boolean }>("experts.delete", { id });
    if (!result.deleted) throw new Error("专家删除未确认");
    ++expertRead.current;
    setExperts((prev) => prev.filter((expert) => expert.id !== id));
    void refreshExperts().catch(() => undefined);
  }, [refreshExperts]);

  const setExpertEnabled = useCallback(async (id: string, enabled: boolean) => {
    const saved = await daemonRpc.request<ExpertConfig>("experts.setEnabled", { id, enabled });
    applyExpert(saved);
  }, [applyExpert]);

  const duplicateExpert = useCallback(async (id: string) => {
    const saved = await daemonRpc.request<ExpertConfig>("experts.duplicate", { id });
    applyExpert(saved);
    return saved;
  }, [applyExpert]);

  const resetBuiltinExpert = useCallback(async (id: string) => {
    const saved = await daemonRpc.request<ExpertConfig>("experts.resetBuiltin", { id });
    applyExpert(saved);
    return saved;
  }, [applyExpert]);

  const exportExperts = useCallback(async (ids?: string[]) => {
    return daemonRpc.request<{ files: Array<{ fileName: string; content: string }> }>("experts.export", { ids });
  }, []);

  const importExperts = useCallback(async (files: Array<{ fileName: string; content: string }>) => {
    const result = await daemonRpc.request<{ imported: string[]; skipped: Array<{ fileName: string; reason: string }> }>("experts.import", { files });
    // The import is already committed. A failed refresh must not tell the
    // user to import a second time and accidentally create another copy.
    await refreshExperts().catch(() => undefined);
    return result;
  }, [refreshExperts]);

  const applyModelSnapshot = useCallback((snap: ModelPoolSnapshot) => {
    setModels(snap.logicalModels);
    setTaskModels(snap.taskModels ?? null);
  }, []);

  const refreshModels = useCallback(async () => {
    applyModelSnapshot(await daemonRpc.request<ModelPoolSnapshot>("models.snapshot"));
  }, [applyModelSnapshot]);

  const addPersonalModel = useCallback(async (input: AddPersonalModelInput) => {
    applyModelSnapshot(await daemonRpc.request<ModelPoolSnapshot>("models.addPersonal", input));
  }, [applyModelSnapshot]);

  const updatePersonalModel = useCallback(async (input: UpdatePersonalModelInput) => {
    applyModelSnapshot(await daemonRpc.request<ModelPoolSnapshot>("models.updatePersonal", input));
  }, [applyModelSnapshot]);

  const loadRemoteModels = useCallback(async (input: Pick<AddPersonalModelInput, "providerType" | "baseUrl" | "apiKey">) => {
    const result = await daemonRpc.request<{ ok: boolean; models: string[]; message: string }>("models.fetchRemoteModels", input);
    if (!result.ok) throw new Error(result.message);
    return result.models;
  }, []);

  const toggleModel = useCallback(async (endpointId: string, enabled: boolean) => {
    applyModelSnapshot(await daemonRpc.request<ModelPoolSnapshot>("models.toggleEndpoint", { endpointId, enabled }));
  }, [applyModelSnapshot]);

  const refreshApprovals = useCallback(async () => {
    const list = await daemonRpc.request<ApprovalItem[]>("approval.list");
    setApprovals(list);
  }, []);

  const refreshProjects = useCallback(async () => {
    const list = await daemonRpc.request<ProjectInfo[]>("project.list");
    setProjects(list);
  }, []);

  const refreshPlugins = useCallback(async () => {
    const list = await daemonRpc.request<PluginInfo[]>("plugin.list");
    setPlugins(list);
  }, []);

  const refreshSkills = useCallback(async (workspace?: string) => {
    try {
      const list = await daemonRpc.request<LocalSkillView[]>("skills.list", workspace ? { workspace } : {});
      if (Array.isArray(list)) setSkills(list);
    } catch {
      // 旧版引擎未提供 skills.list 时安静降级，不阻塞工作台加载
    }
  }, []);

  const refreshMemories = useCallback(async () => {
    const version = ++memoryRead.current;
    try {
      const list = await daemonRpc.request<ManagedMemory[]>("memory.list");
      if (version !== memoryRead.current) return;
      setMemories(list);
      setMemoriesReady(true);
      setMemoryError(null);
    } catch (err) {
      if (version === memoryRead.current) {
        setMemoriesReady(false);
        setMemoryError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  }, []);

  const loadBasics = useCallback(async () => {
    if (!enabledRef.current) return;
    setLoading(true);
    setError(null);
    // 重连后旧详情失效，选中时按 seq 全量回放重建
    setDetails((prev) => {
      const next: Record<string, TaskDetail> = {};
      for (const [id, d] of Object.entries(prev)) next[id] = { ...d, loaded: false };
      return next;
    });
    const results = await Promise.allSettled([
      refreshTasks(),
      refreshExperts(),
      refreshModels(),
      refreshApprovals(),
      refreshProjects(),
      refreshPlugins(),
      refreshSkills(),
      refreshMemories()
    ]);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (failed) setError(failed.reason instanceof Error ? failed.reason.message : String(failed.reason));
    setLoading(false);
  }, [refreshTasks, refreshExperts, refreshModels, refreshApprovals, refreshProjects, refreshPlugins, refreshSkills, refreshMemories]);

  /** 拉取任务全部历史事件并重建时间线（按 seq 分页拉满，避免超过单页 2000 条被截断；force=true 时强制重建） */
  const ensureDetail = useCallback(async (taskId: string, force = false) => {
    const existing = detailsRef.current[taskId];
    if ((!force && existing?.loaded) || loadingTasksRef.current.has(taskId)) return;
    loadingTasksRef.current.add(taskId);
    try {
      const PAGE_LIMIT = 2000;
      const MAX_PAGES = 50;
      let sinceSeq = 0;
      let detail = emptyDetail(true);
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await daemonRpc.request<TaskEventsResult>("task.events", { taskId, sinceSeq, limit: PAGE_LIMIT });
        const rows = res.events ?? [];
        for (const row of rows) {
          // 回放时用落库时间补齐事件时间戳，保证步骤耗时（「已处理 2m 13s」）可还原
          const evTs = (row.event as Record<string, unknown>).timestamp;
          const timestamp = typeof evTs === "number" ? evTs : row.createdAt;
          detail = applyTaskEvent(detail, { ...row.event, seq: row.seq, timestamp });
        }
        if (rows.length < PAGE_LIMIT) break;
        const nextSeq = rows[rows.length - 1]?.seq ?? sinceSeq;
        if (nextSeq <= sinceSeq) break;
        sinceSeq = nextSeq;
      }
      for (const ev of liveBufferRef.current[taskId] ?? []) {
        detail = applyTaskEvent(detail, ev);
      }
      delete liveBufferRef.current[taskId];
      detailsRef.current = { ...detailsRef.current, [taskId]: detail };
      setDetails((prev) => ({ ...prev, [taskId]: detail }));
    } catch {
      setDetails((prev) => ({ ...prev, [taskId]: prev[taskId] ?? emptyDetail(true) }));
    } finally {
      loadingTasksRef.current.delete(taskId);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;

    const unsubState = daemonRpc.onState((state) => {
      setConnState(state);
      if (state === "open") void loadBasics();
      else {
        ++expertRead.current;
        ++memoryRead.current;
        setMemoriesReady(false);
        setMemoryError(null);
      }
    });

    const unsubEvent = daemonRpc.onEvent((ev) => {
      const type = String(ev.type ?? "");
      if (type === "models.updated") {
        void refreshModels().catch(() => undefined);
        return;
      }
      if (type === "experts.updated") {
        void refreshExperts().catch(() => undefined);
        return;
      }
      if (type === "project.added" || type === "project.removed") {
        void refreshProjects().catch(() => undefined);
        void refreshSkills().catch(() => undefined);
        return;
      }
      if (type === "plugin.installed" || type === "plugin.uninstalled" || type === "pluginV2.changed") {
        void refreshPlugins().catch(() => undefined);
        void refreshExperts().catch(() => undefined);
        void refreshSkills().catch(() => undefined);
        return;
      }
      if (type === "memory.updated") {
        void refreshMemories().catch(() => undefined);
        return;
      }
      if (type === "computer.frame" && typeof ev.dataUrl === "string") {
        setLatestComputerFrame({
          dataUrl: ev.dataUrl,
          logicalWidth: typeof ev.logicalWidth === "number" ? ev.logicalWidth : typeof ev.width === "number" ? ev.width : 1440,
          logicalHeight: typeof ev.logicalHeight === "number" ? ev.logicalHeight : typeof ev.height === "number" ? ev.height : 900,
          frontApp: typeof ev.frontApp === "string" ? ev.frontApp : "",
          capturedAt: typeof ev.capturedAt === "number" ? ev.capturedAt : Date.now()
        });
        return;
      }
      if (type === "computer.action") {
        const actionId = String(ev.actionId ?? `ca_${Date.now()}`);
        setComputerActions((prev) => {
          const idx = prev.findIndex((a) => a.actionId === actionId);
          const existing = idx >= 0 ? prev[idx] : undefined;
          const entry: ComputerActionEntry = {
            actionId,
            taskId: String(ev.taskId ?? existing?.taskId ?? ""),
            actionType: String(ev.actionType ?? existing?.actionType ?? "computer.action"),
            status: (ev.status as ComputerActionEntry["status"]) ?? existing?.status ?? "running",
            frontApp: String(ev.frontApp ?? existing?.frontApp ?? ""),
            summary: String(ev.summary ?? existing?.summary ?? ""),
            reason: typeof ev.reason === "string" ? ev.reason : existing?.reason,
            x: typeof ev.x === "number" ? ev.x : existing?.x,
            y: typeof ev.y === "number" ? ev.y : existing?.y,
            text: typeof ev.text === "string" ? ev.text : existing?.text,
            keys: typeof ev.keys === "string" ? ev.keys : existing?.keys,
            direction: ev.direction === "up" || ev.direction === "down" ? ev.direction : existing?.direction,
            amount: typeof ev.amount === "number" ? ev.amount : existing?.amount,
            logicalWidth: typeof ev.logicalWidth === "number" ? ev.logicalWidth : existing?.logicalWidth,
            logicalHeight: typeof ev.logicalHeight === "number" ? ev.logicalHeight : existing?.logicalHeight,
            screenshotDataUrl: typeof ev.screenshotDataUrl === "string" ? ev.screenshotDataUrl : existing?.screenshotDataUrl,
            description: typeof ev.description === "string" ? ev.description : existing?.description,
            error: typeof ev.error === "string" ? ev.error : existing?.error,
            timestamp: typeof ev.timestamp === "number" ? ev.timestamp : Date.now()
          };
          return idx >= 0 ? prev.map((a, i) => (i === idx ? entry : a)) : [...prev.slice(-39), entry];
        });
        if (typeof ev.screenshotDataUrl === "string") {
          setLatestComputerFrame({
            dataUrl: ev.screenshotDataUrl,
            logicalWidth: typeof ev.logicalWidth === "number" ? ev.logicalWidth : 1440,
            logicalHeight: typeof ev.logicalHeight === "number" ? ev.logicalHeight : 900,
            frontApp: typeof ev.frontApp === "string" ? ev.frontApp : "",
            capturedAt: typeof ev.timestamp === "number" ? ev.timestamp : Date.now()
          });
        }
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
        setApprovals((prev) =>
          prev.some((a) => a.approvalId === item.approvalId) ? prev : [...prev, item]
        );
        // 兼容手机远控或未提前发 computer.action 的审批请求：自动登记一条待审批电脑操控记录，拉起小窗
        if (item.actionType.startsWith("computer.")) {
          const synthId = `app_${item.approvalId}`;
          setComputerActions((prev) => {
            const hasRecentSame = prev.some(
              (a) =>
                a.taskId === item.taskId &&
                a.actionType === item.actionType &&
                a.status === "awaiting_approval" &&
                Date.now() - a.timestamp < 5000
            );
            if (hasRecentSame || prev.some((a) => a.actionId === synthId)) return prev;
            const entry: ComputerActionEntry = {
              actionId: synthId,
              taskId: item.taskId,
              actionType: item.actionType,
              status: "awaiting_approval",
              frontApp: item.payload.frontApp ?? "",
              summary: item.summary,
              reason: item.payload.reason,
              x: item.payload.x,
              y: item.payload.y,
              text: item.payload.text,
              keys: item.payload.keys,
              direction: item.payload.direction,
              amount: item.payload.amount,
              timestamp: Date.now()
            };
            return [...prev.slice(-39), entry];
          });
        }
      }
      if (type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId));
        const synthId = `app_${String(ev.approvalId)}`;
        setComputerActions((prev) =>
          prev.map((a) =>
            a.actionId === synthId
              ? { ...a, status: ev.approved ? "completed" : "failed", error: ev.approved ? undefined : "已拒绝" }
              : a
          )
        );
      }

      const taskId = typeof ev.taskId === "string" ? ev.taskId : null;
      if (!taskId) return;

      if (type === "task.turn_edited") {
        // 某一轮被覆盖：旧时间线已从事件流删除，必须从头回放，避免残留旧轮次。
        loadingTasksRef.current.delete(taskId);
        void ensureDetail(taskId, true);
        void refreshTasks().catch(() => undefined);
        return;
      }

      if (type === "task.queued") {
        setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, status: "queued" } : t)));
      }
      if (type === "task.started" || type === "task.follow_up") {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === taskId
              ? { ...t, status: "running", updatedAt: Date.now(), round: type === "task.follow_up" ? Number(ev.round ?? t.round) : t.round }
              : t
          )
        );
      }
      if (type === "task.finished") {
        const status = turnEndStatus(ev.status);
        setTasks((prev) =>
          prev.map((t) => (t.id === taskId ? { ...t, status, updatedAt: Date.now() } : t))
        );
      }
      if (type === "task.model_selected") {
        setTasks((prev) => prev.map((t) => t.id === taskId
          ? { ...t, modelName: String(ev.modelName), modelSource: ev.modelSource as TaskSummary["modelSource"] }
          : t));
      }
      if (type === "worktree.applied" || type === "worktree.discarded") {
        const worktreeState = type === "worktree.applied" ? "applied" : "discarded";
        setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, worktreeState } : t)));
      }
      // 其他端（Web / CLI / 手机）派发的新任务：补拉列表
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

    if (daemonRpc.getState() === "open") void loadBasics();
    const modelsTimer = window.setInterval(() => {
      if (daemonRpc.getState() === "open") void refreshModels().catch(() => undefined);
    }, 30_000);
    return () => {
      unsubState();
      unsubEvent();
      window.clearInterval(modelsTimer);
    };
  }, [enabled, loadBasics, refreshTasks, refreshModels, refreshProjects, refreshPlugins, refreshSkills, refreshExperts, refreshMemories, ensureDetail]);

  const startTask = useCallback(
    async (params: {
      prompt: string;
      workspace: string;
      /** 附加根：与主目录共同访问的其它本机文件夹（各自独立 Git 仓库，直接访问原目录） */
      extraRoots?: string[];
      expertId?: string;
      botId?: string;
      skillIds?: string[];
      preferredModelId?: string;
      modelChoice?: TaskModelChoice;
      isolation?: "local" | "worktree";
      attachmentIds?: string[];
    }) => {
      const res = await daemonRpc.request<Pick<TaskSummary, "modelChoice" | "modelName" | "modelSource"> & { taskId: string; status: string; isolation?: string; branch?: string }>(
        "task.start",
        {
          prompt: params.prompt,
          workspace: params.workspace,
          extraRoots: params.extraRoots && params.extraRoots.length > 0 ? params.extraRoots : undefined,
          expertId: params.expertId || undefined,
          botId: params.botId || undefined,
          skillIds: params.skillIds && params.skillIds.length > 0 ? params.skillIds : undefined,
          preferredModelId: params.preferredModelId || undefined,
          modelChoice: params.modelChoice,
          isolation: params.isolation ?? "local",
          attachmentIds: params.attachmentIds && params.attachmentIds.length > 0 ? params.attachmentIds : undefined
        }
      );
      const now = Date.now();
      const summary: TaskSummary = {
        id: res.taskId,
        prompt: params.prompt,
        workspacePath: params.workspace,
        extraRoots: params.extraRoots && params.extraRoots.length > 0 ? params.extraRoots : undefined,
        status: res.status === "queued" ? "queued" : "running",
        createdAt: now,
        updatedAt: now,
        isolation: params.isolation ?? "local",
        branchName: res.branch ?? null,
        worktreeState: res.branch ? "active" : null,
        round: 1,
        attachmentIds: params.attachmentIds ?? [],
        modelChoice: res.modelChoice,
        modelName: res.modelName,
        modelSource: res.modelSource
      };
      setTasks((prev) => [summary, ...prev.filter((t) => t.id !== res.taskId)]);
      // 不再预置空的 loaded: true，避免吞掉 task.start 返回前已广播的早期事件；
      // 立即按 seq 回放并缓冲实时事件，确保首屏第一时间展示拆解与思考进展。
      void ensureDetail(res.taskId, true);
      return res.taskId;
    },
    [ensureDetail]
  );

  /** 同任务续跑：携带历史上下文在同一工作目录 / 工作树上继续执行；执行中调用会进入排队（本轮结束后自动续跑） */
  const followUp = useCallback(
    async (
      taskId: string,
      prompt: string,
      options: { expertId?: string; botId?: string; skillIds?: string[]; preferredModelId?: string; modelChoice?: TaskModelChoice; attachmentIds: string[] }
    ): Promise<{ queued: boolean; round?: number; position?: number; steered?: boolean }> => {
      const res = await daemonRpc.request<
        Pick<TaskSummary, "modelChoice" | "modelName" | "modelSource"> & {
          taskId: string;
          round?: number;
          status?: string;
          queued?: boolean;
          forwarded?: boolean;
          position?: number;
          steered?: boolean;
        }
      >("task.followUp", {
        taskId,
        prompt,
        expertId: options.expertId || undefined,
        botId: options.botId || undefined,
        skillIds: options.skillIds && options.skillIds.length > 0 ? options.skillIds : undefined,
        preferredModelId: options.preferredModelId || undefined,
        modelChoice: options.modelChoice,
        attachmentIds: options.attachmentIds
      });
      if (res.queued || res.forwarded) return { queued: true, position: res.position ?? 1, steered: res.steered };
      setTasks((prev) =>
        prev.map((t) =>
          t.id === taskId
            ? { ...t, status: res.status === "queued" ? "queued" : "running", round: res.round ?? t.round, updatedAt: Date.now(),
                modelChoice: res.modelChoice, modelName: res.modelName, modelSource: res.modelSource }
            : t
        )
      );
      return { queued: false, round: res.round };
    },
    []
  );

  const cancelTask = useCallback(async (taskId: string) => {
    return daemonRpc.request<{ cancelled: boolean; message?: string }>("task.cancel", { taskId });
  }, []);

  const fetchWorktreeDiff = useCallback(async (taskId: string) => {
    return daemonRpc.request<WorktreeDiffResult>("worktree.diff", { taskId });
  }, []);

  const applyWorktree = useCallback(async (taskId: string) => {
    const res = await daemonRpc.request<{ applied: boolean; changedFiles: number; message: string }>("worktree.apply", { taskId });
    if (res.applied) {
      setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, worktreeState: "applied" } : t)));
    }
    return res;
  }, []);

  const discardWorktree = useCallback(async (taskId: string) => {
    const res = await daemonRpc.request<{ discarded: boolean }>("worktree.discard", { taskId });
    setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, worktreeState: "discarded" } : t)));
    return res;
  }, []);

  /** content：逐块接受时把合并后的最终内容交给引擎（仅 fs.writeFile 审批使用）；feedback：拒绝时附带的行级批注 */
  const resolveApproval = useCallback(async (approvalId: string, approved: boolean, content?: string, feedback?: string) => {
    await daemonRpc.request("approval.resolve", {
      approvalId,
      approved,
      ...(content === undefined ? {} : { content }),
      ...(feedback ? { feedback } : {})
    });
    setApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId));
    // 乐观更新已加载时间线中的审批卡片（广播到达后按 seq 幂等覆盖）
    setDetails((prev) => {
      const next = { ...prev };
      for (const [id, d] of Object.entries(prev)) {
        if (!d.items.some((it) => it.kind === "approval" && it.approval.approvalId === approvalId)) continue;
        next[id] = {
          ...d,
          items: d.items.map((it) =>
            it.kind === "approval" && it.approval.approvalId === approvalId
              ? { ...it, resolved: true, approved }
              : it
          )
        };
      }
      return next;
    });
  }, []);

  // ---------- 多项目注册 ----------

  const addProject = useCallback(async (path: string, name?: string) => {
    const info = await daemonRpc.request<ProjectInfo>("project.add", { path, name: name || undefined });
    setProjects((prev) => [...prev.filter((p) => p.path !== info.path), info]);
    return info;
  }, []);

  const removeProject = useCallback(async (path: string) => {
    await daemonRpc.request("project.remove", { path });
    setProjects((prev) => prev.filter((p) => p.path !== path));
  }, []);

  // ---------- 图片附件 ----------

  const uploadAttachment = useCallback(async (input: { name: string; mimeType: string; data: string }) => {
    return daemonRpc.request<AttachmentInfo>("attachment.upload", input);
  }, []);

  // ---------- 插件（专家技能包） ----------

  const installPlugin = useCallback(async (source: string) => {
    const info = await daemonRpc.request<PluginInfo>("plugin.install", { source });
    setPlugins((prev) => [...prev.filter((p) => p.id !== info.id), info]);
    void refreshExperts().catch(() => undefined);
    return info;
  }, [refreshExperts]);

  const uninstallPlugin = useCallback(async (pluginId: string) => {
    await daemonRpc.request("plugin.uninstall", { pluginId });
    setPlugins((prev) => prev.filter((p) => p.id !== pluginId));
    void refreshExperts().catch(() => undefined);
  }, [refreshExperts]);

  // ---------- 记忆管理 ----------

  const addMemory = useCallback(async (content: string, scope: ManagedMemory["scope"], projectPath?: string, botId?: string) => {
    const entry = await daemonRpc.request<ManagedMemory>("memory.add", { content, scope, projectPath, botId });
    ++memoryRead.current;
    setMemories(prev => [...prev.filter(item => item.id !== entry.id), entry]);
    void refreshMemories().catch(() => undefined);
    return entry;
  }, [refreshMemories]);

  const updateMemory = useCallback(async (id: string, patch: MemoryPatch) => {
    const result = await daemonRpc.request<{ updated: boolean }>("memory.update", { id, ...patch });
    if (result?.updated !== true) throw new Error(t("memory.unconfirmed"));
    ++memoryRead.current;
    // Only show the accepted update. Reconcile timestamps and source with the engine.
    setMemories(prev => prev.map(memory => memory.id === id ? { ...memory, ...patch } : memory));
    void refreshMemories().catch(() => undefined);
  }, [refreshMemories]);

  const deleteMemory = useCallback(async (id: string) => {
    await daemonRpc.request("memory.delete", { id });
    ++memoryRead.current;
    setMemories(prev => prev.filter(memory => memory.id !== id));
    void refreshMemories().catch(() => undefined);
  }, [refreshMemories]);

  const refreshComputerFrame = useCallback(async () => {
    const snap = await daemonRpc.request<ComputerFrameSnapshot>("computer.testScreenshot");
    setLatestComputerFrame(snap);
    return snap;
  }, []);

  const clearComputerActions = useCallback(() => {
    setComputerActions([]);
  }, []);

  return {
    connState,
    tasks,
    details,
    experts,
    saveExpert,
    deleteExpert,
    setExpertEnabled,
    duplicateExpert,
    resetBuiltinExpert,
    exportExperts,
    importExperts,
    models,
    taskModels,
    addPersonalModel,
    updatePersonalModel,
    loadRemoteModels,
    toggleModel,
    approvals,
    tasksReady,
    projects,
    plugins,
    skills,
    memories,
    memoriesReady,
    memoryError,
    computerActions,
    latestComputerFrame,
    refreshComputerFrame,
    clearComputerActions,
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
    installPlugin,
    uninstallPlugin,
    addMemory,
    updateMemory,
    deleteMemory,
    refreshTasks,
    refreshExperts,
    refreshModels,
    refreshProjects,
    refreshPlugins,
    refreshSkills,
    refreshMemories,
    reload: loadBasics
  };
}
