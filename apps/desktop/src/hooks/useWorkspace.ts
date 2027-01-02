import { useCallback, useEffect, useRef, useState } from "react";
import { gitTurnOutcome } from "@myagent/protocol-sdk";
import { simplifyTaskTitle, type AddPersonalModelInput, type ArtifactDeliveryMode, type CreateEndpointInput, type UpdatePersonalModelInput, type ExpertConfig, type LocalSkillView, type LogicalModel, type ModelPoolSnapshot, type TaskModelChoice, type TaskModelOption, type UnimportLocalAgentInput, type WorktreeDiffResult } from "@myagent/protocol-sdk";
import { t } from "../lib/i18n";
import type { MemoryCategory, MemoryPolicyView } from "@myagent/protocol-sdk";
import { clearManagedMemories, createManagedMemory, loadManagedMemories, previewManagedClear,
  removeManagedMemory, updateManagedMemory } from "../lib/memory-management-rpc";
import type { ManagedMemory, MemoryPatch } from "../lib/memory-manager";
import { daemonRpc, type ConnectionState } from "../lib/daemon-rpc";
import { isStandaloneGitApproval } from "../lib/decision-queue";
import {
  applyTaskEvent,
  emptyDetail,
  type ApprovalItem,
  type AttachmentInfo,
  type PluginInfo,
  type ProjectInfo,
  type TaskDetail,
  turnEndStatus,
  type TaskSummary
} from "../lib/workspace-types";

import { readTaskDetail, type TaskEventsResult } from "../lib/task-detail-replay";
import { createTaskStreamBatch } from "../lib/task-stream-batch";
import { patchExternalTask } from "../lib/group-task-open";

/**
 * 工作台数据源：任务列表 + 按任务聚合的时间线 + 专家 / 模型 / 待审批。
 * 实时事件与断线回放（task.events 按 seq 续传）共用同一 reducer。
 */
export function useWorkspace(enabled: boolean) {
  const [connState, setConnState] = useState<ConnectionState>(daemonRpc.getState());
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  /** 群聊 / 归档等不展示在左侧项目栏、但用户在主区域打开查看的任务摘要 */
  const [externalTasks, setExternalTasks] = useState<Record<string, TaskSummary>>({});
  const [tasksReady, setTasksReady] = useState(false);
  const [details, setDetails] = useState<Record<string, TaskDetail>>({});
  const [experts, setExperts] = useState<ExpertConfig[]>([]);
  const expertRead = useRef(0);
  const [models, setModels] = useState<LogicalModel[]>([]);
  const [taskModels, setTaskModels] = useState<TaskModelOption[] | null>(null);
  const [modelSnapshot, setModelSnapshot] = useState<ModelPoolSnapshot | null>(null);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [approvalsReady, setApprovalsReady] = useState(false);
  const approvalRead = useRef(0);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [skills, setSkills] = useState<LocalSkillView[]>([]);
  const [memories, setMemories] = useState<ManagedMemory[]>([]);
  const [memoriesReady, setMemoriesReady] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const memoryRead = useRef(0);
  const memoryBoundary = useRef(0);
  const [memoryPolicy, setMemoryPolicy] = useState<MemoryPolicyView>();
  const [memoryScopeVersion, setMemoryScopeVersion] = useState(0);
  const resetMemories = useCallback(() => {
    ++memoryRead.current;
    setMemoryScopeVersion(++memoryBoundary.current);
    setMemories([]);
    setMemoriesReady(false);
    setMemoryPolicy(undefined);
    setMemoryError(null);
  }, []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const externalTasksRef = useRef(externalTasks);
  externalTasksRef.current = externalTasks;
  /** 正在回放加载的任务：期间到达的实时事件先入缓冲，回放完成后按 seq 归并 */
  const loadingTasksRef = useRef(new Map<string, Record<string, unknown>[]>());

  const patchTaskById = useCallback((taskId: string, updater: (task: TaskSummary) => TaskSummary) => {
    setTasks((prev) => (prev.some((t) => t.id === taskId) ? prev.map((t) => (t.id === taskId ? updater(t) : t)) : prev));
    setExternalTasks((prev) => patchExternalTask(prev, taskId, updater));
  }, []);

  const fetchTaskSummary = useCallback(async (taskId: string): Promise<TaskSummary | null> => {
    try {
      const single = await daemonRpc.request<TaskSummary | null>("task.get", { taskId, includeBotReview: true });
      if (single) return single;
    } catch {
      // 兼容尚未重启的旧引擎（未提供 task.get）：回退用 includeGroupTasks 拉取定位
    }
    try {
      const list = await daemonRpc.request<TaskSummary[]>("task.list", {
        limit: 200,
        includeGroupTasks: true,
        includeBotReview: true
      });
      return list.find((t) => t.id === taskId) ?? null;
    } catch {
      return null;
    }
  }, []);

  const refreshTasks = useCallback(async () => {
    const list = await daemonRpc.request<TaskSummary[]>("task.list", { limit: 100, includeBotReview: true });
    const mainTasks = list.filter((t) => !t.groupId);
    setTasks(mainTasks);
    setTasksReady(true);
    const externalIds = Object.keys(externalTasksRef.current);
    if (externalIds.length > 0) {
      const mainIds = new Set(mainTasks.map((t) => t.id));
      void Promise.all(
        externalIds.map(async (id) => {
          if (mainIds.has(id)) return [id, null] as const;
          return [id, await fetchTaskSummary(id)] as const;
        })
      ).then((entries) => {
        setExternalTasks((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [id, task] of entries) {
            if (task) {
              next[id] = task;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      });
    }
  }, [fetchTaskSummary]);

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
    setModelSnapshot(snap);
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

  const addModelEndpoint = useCallback(async (input: CreateEndpointInput) => {
    applyModelSnapshot(await daemonRpc.request<ModelPoolSnapshot>("models.addEndpoint", input));
  }, [applyModelSnapshot]);

  const deleteModelEndpoint = useCallback(async (endpointId: string) => {
    applyModelSnapshot(await daemonRpc.request<ModelPoolSnapshot>("models.deleteEndpoint", { endpointId }));
  }, [applyModelSnapshot]);

  const probeModelEndpoint = useCallback(async (endpointId: string) => {
    const res = await daemonRpc.request<{ ok: boolean; latencyMs: number; message: string }>("models.probeEndpoint", { endpointId });
    void refreshModels().catch(() => undefined);
    return res;
  }, [refreshModels]);

  const unimportLocalModel = useCallback(async (input: UnimportLocalAgentInput) => {
    applyModelSnapshot(await daemonRpc.request<ModelPoolSnapshot>("local.unimportAgent", input));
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
    const version = ++approvalRead.current;
    const list = await daemonRpc.request<ApprovalItem[]>("approval.list");
    if (version !== approvalRead.current) return;
    setApprovals(list);
    setApprovalsReady(true);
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
      const { list, policy } = await loadManagedMemories();
      if (version !== memoryRead.current || !enabledRef.current) return;
      setMemoryPolicy(policy);
      setMemories(list);
      setMemoriesReady(true);
      setMemoryError(null);
    } catch (err) {
      if (version === memoryRead.current) {
        resetMemories();
        setMemoryError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  }, [resetMemories]);

  const loadBasics = useCallback(async () => {
    if (!enabledRef.current) return;
    setLoading(true);
    setError(null);
    // 重连后旧详情失效，选中时按 seq 全量回放重建
    loadingTasksRef.current.clear();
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
    if (!force && ((existing?.loaded && !existing.syncError) || loadingTasksRef.current.has(taskId))) return;
    const buffer: Record<string, unknown>[] = [];
    loadingTasksRef.current.set(taskId, buffer);
    const current = () => loadingTasksRef.current.get(taskId) === buffer;
    try {
      const detail = await readTaskDetail(taskId,
        (sinceSeq, limit) => daemonRpc.request<TaskEventsResult>("task.events", { taskId, sinceSeq, limit }),
        current, buffer, retrying => {
          // Keep showing live replies even if every history request fails. A successful
          // replay replaces the provisional timeline and deduplicates the same buffer.
          const base = detailsRef.current[taskId] ?? emptyDetail(false);
          const partial = buffer.reduce<TaskDetail>(applyTaskEvent, base);
          const next = { ...partial, loaded: true, syncError: retrying
            ? "历史同步失败，正在重试。当前记录可能不完整。" : "历史同步失败，当前记录可能不完整。" };
          detailsRef.current = { ...detailsRef.current, [taskId]: next };
          setDetails(prev => ({ ...prev, [taskId]: next }));
        });
      if (!detail || !current()) return;
      detailsRef.current = { ...detailsRef.current, [taskId]: detail };
      setDetails((prev) => ({ ...prev, [taskId]: detail }));
    } finally {
      if (current()) loadingTasksRef.current.delete(taskId);
    }
  }, []);

  /** 按需拉取任意任务摘要（用于从群聊协作 / 任务板 / 变更页跳转打开群聊任务线程，不污染侧栏列表） */
  const ensureTask = useCallback(async (taskId: string, seed?: TaskSummary): Promise<TaskSummary | null> => {
    const existingMain = tasksRef.current.find((t) => t.id === taskId);
    if (existingMain) return existingMain;
    if (seed && !externalTasksRef.current[taskId]) {
      setExternalTasks((prev) => (prev[taskId] ? prev : { ...prev, [taskId]: seed }));
    }
    const fetched = await fetchTaskSummary(taskId);
    if (fetched) {
      if (fetched.groupId || !tasksRef.current.some((t) => t.id === taskId)) {
        setExternalTasks((prev) => ({ ...prev, [taskId]: fetched }));
      }
      return fetched;
    }
    return externalTasksRef.current[taskId] ?? seed ?? null;
  }, [fetchTaskSummary]);

  useEffect(() => {
    if (!enabled) return resetMemories();

    const taskStream = createTaskStreamBatch(setDetails);
    const unsubState = daemonRpc.onState((state) => {
      taskStream.flush();
      setConnState(state);
      if (state === "open") void loadBasics();
      else {
        ++expertRead.current;
        resetMemories();
        ++approvalRead.current;
        setApprovalsReady(false);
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
      if (type === "pluginV2.changed" && ev.phase === "scan-progress") return;
      if (type === "plugin.installed" || type === "plugin.uninstalled" || type === "pluginV2.changed") {
        void refreshPlugins().catch(() => undefined);
        void refreshExperts().catch(() => undefined);
        void refreshSkills().catch(() => undefined);
        return;
      }
      if (type === "cloud.changed" || type === "memory.updated" || type === "settings.updated") {
        if (type === "cloud.changed") resetMemories();
        void refreshMemories().catch(() => undefined);
        return;
      }
      if (type === "approval.required") {
        const item: ApprovalItem = {
          approvalId: String(ev.approvalId),
          ...(ev.canAlwaysAllow === true && { canAlwaysAllow: true }),
          ...(ev.canResumeWithFullAccess === true && { canResumeWithFullAccess: true }),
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
      }
      if (type === "approval.resolved" || type === "plan.review_resolved" ||
          type === "approval.expired" || type === "plan.review_expired") {
        setApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId));
      }

      const taskId = typeof ev.taskId === "string" ? ev.taskId : null;
      if (!taskId) return;

      if ((type === "bot.run.updated" && ev.status === "completed") ||
          (type === "task.follow_ups_changed" && ev.reason === "failed")) {
        void refreshTasks().catch(() => undefined);
      }
      if (type === "task.turn_edited" || type === "task.round_recalled") {
        taskStream.flush();
        // 某一轮被覆盖：旧时间线已从事件流删除，必须从头回放，避免残留旧轮次。
        if (type === "task.round_recalled") {
          const reset = emptyDetail(false);
          detailsRef.current = { ...detailsRef.current, [taskId]: reset };
          setDetails(prev => ({ ...prev, [taskId]: reset }));
          if (ev.round === 1) patchTaskById(taskId, t => ({ ...t, prompt: "", title: null, attachmentIds: [] }));
        }
        void ensureDetail(taskId, true);
        void refreshTasks().catch(() => undefined);
        return;
      }

      if (type === "task.queued") {
        patchTaskById(taskId, (t) => ({ ...t, status: "queued", gitOutcome: undefined }));
      }
      if (type === "task.started" || type === "task.follow_up") {
        patchTaskById(taskId, (t) => ({
          ...t,
          ...(type === "task.follow_up" && !t.prompt && !t.title && typeof ev.prompt === "string"
            ? { title: simplifyTaskTitle(ev.prompt) || null } : {}),
          returnAttemptId: undefined,
          gitOutcome: undefined,
          status: "running",
          updatedAt: Date.now(),
          round: type === "task.follow_up" ? Number(ev.round ?? t.round) : t.round
        }));
      }
      if (type === "task.finished") {
        const status = turnEndStatus(ev.status);
        setApprovals((prev) =>
          prev.filter((a) => a.taskId !== taskId || isStandaloneGitApproval(a))
        );
        patchTaskById(taskId, (t) => ({ ...t, status, gitOutcome: gitTurnOutcome(ev.gitOutcome), updatedAt: Date.now() }));
      }
      if (type === "task.model_selected") {
        patchTaskById(taskId, (t) => ({
          ...t,
          modelName: String(ev.modelName),
          modelSource: ev.modelSource as TaskSummary["modelSource"]
        }));
      }
      if (type === "task.renamed") {
        const nextTitle = typeof ev.title === "string" ? ev.title.trim() || null : null;
        patchTaskById(taskId, (t) => ({ ...t, title: nextTitle }));
      }
      if (type === "worktree.applied" || type === "worktree.discarded") {
        const worktreeState = type === "worktree.applied" ? "applied" : "discarded";
        patchTaskById(taskId, (t) => ({ ...t, worktreeState }));
      }
      // 其他端（Web / CLI / 手机）派发的新任务：补拉列表
      if (type === "dag.plan_created" && !tasksRef.current.some((t) => t.id === taskId)) {
        void refreshTasks().catch(() => undefined);
      }

      const detail = detailsRef.current[taskId];
      if (type === "computer.action" && !detail?.loaded && !taskId.startsWith("remote_")) {
        // 主聊天、群聊的后台任务也会收到动作；按任务复用同一条带 seq 的回放流。
        void ensureDetail(taskId);
      }
      loadingTasksRef.current.get(taskId)?.push(ev);
      if (detail?.loaded) taskStream.push(taskId, ev);
    });

    const currentState = daemonRpc.getState();
    setConnState(currentState);
    if (currentState === "open") void loadBasics();
    const modelsTimer = window.setInterval(() => {
      if (daemonRpc.getState() === "open") void refreshModels().catch(() => undefined);
    }, 30_000);
    return () => {
      unsubState();
      unsubEvent();
      taskStream.flush();
      window.clearInterval(modelsTimer);
      loadingTasksRef.current.clear();
    };
  }, [enabled, loadBasics, refreshTasks, refreshModels, refreshProjects, refreshPlugins, refreshSkills, refreshExperts, refreshMemories, resetMemories, ensureDetail, patchTaskById]);

  const startTask = useCallback(
    async (params: {
      prompt: string;
      workspace: string;
      /** 附加根：与主目录共同访问的其它本机文件夹（各自独立 Git 仓库，直接访问原目录） */
      extraRoots?: string[];
      allowLocalExtraRoots?: boolean;
      expertId?: string;
      botId?: string;
      skillIds?: string[];
      preferredModelId?: string;
      modelChoice?: TaskModelChoice;
      isolation?: "local" | "worktree";
      artifactDeliveryMode?: ArtifactDeliveryMode;
      attachmentIds?: string[];
    }) => {
      const res = await daemonRpc.request<Pick<TaskSummary, "modelChoice" | "modelName" | "modelSource" | "isolation" | "extraRoots"> & {
        taskId: string; title?: string; status: string; workspacePath?: string; branch?: string
      }>(
        "task.start",
        {
          autoWorkflow: true,
          prompt: params.prompt,
          workspace: params.workspace,
          extraRoots: params.extraRoots && params.extraRoots.length > 0 ? params.extraRoots : undefined,
          expertId: params.expertId || undefined,
          botId: params.botId || undefined,
          skillIds: params.skillIds && params.skillIds.length > 0 ? params.skillIds : undefined,
          preferredModelId: params.preferredModelId || undefined,
          modelChoice: params.modelChoice,
          isolation: params.isolation,
          artifactDeliveryMode: params.artifactDeliveryMode,
          allowLocalExtraRoots: params.allowLocalExtraRoots || undefined,
          attachmentIds: params.attachmentIds && params.attachmentIds.length > 0 ? params.attachmentIds : undefined
        }
      );
      const now = Date.now();
      const summary: TaskSummary = {
        id: res.taskId,
        prompt: params.prompt,
        title: res.title ?? (simplifyTaskTitle(params.prompt) || null),
        workspacePath: res.workspacePath ?? params.workspace,
        extraRoots: res.extraRoots ?? params.extraRoots,
        status: res.status === "queued" ? "queued" : "running",
        createdAt: now,
        updatedAt: now,
        isolation: res.isolation ?? params.isolation,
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
      options: {
        expertId?: string;
        botId?: string;
        skillIds?: string[];
        preferredModelId?: string;
        modelChoice?: TaskModelChoice;
        artifactDeliveryMode?: ArtifactDeliveryMode;
        attachmentIds: string[];
      }
    ): Promise<{ queued: boolean; round?: number; position?: number; steered?: boolean }> => {
      const task = tasksRef.current.find(t => t.id === taskId) ?? externalTasksRef.current[taskId];
      const returnAttemptId = task?.status === "completed" ? task.returnAttemptId : undefined;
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
        autoWorkflow: true,
        prompt,
        ...(returnAttemptId && { returnAttemptId }),
        expertId: options.expertId || undefined,
        botId: options.botId || undefined,
        skillIds: options.skillIds && options.skillIds.length > 0 ? options.skillIds : undefined,
        preferredModelId: options.preferredModelId || undefined,
        modelChoice: options.modelChoice,
        artifactDeliveryMode: options.artifactDeliveryMode,
        attachmentIds: options.attachmentIds
      });
      if (res.queued || res.forwarded) {
        if (res.forwarded && task && task.status !== "running" && task.status !== "queued") {
          patchTaskById(taskId, (t) => ({ ...t, status: "running", updatedAt: Date.now() }));
        }
        return { queued: true, position: res.position ?? 1, steered: res.steered };
      }
      patchTaskById(taskId, (t) => ({
        ...t,
        status: res.status === "queued" ? "queued" : "running",
        round: res.round ?? t.round,
        updatedAt: Date.now(),
        modelChoice: res.modelChoice,
        modelName: res.modelName,
        modelSource: res.modelSource
      }));
      return { queued: false, round: res.round };
    },
    [patchTaskById]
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
      patchTaskById(taskId, (t) => ({ ...t, worktreeState: "applied" }));
    }
    return res;
  }, [patchTaskById]);

  const discardWorktree = useCallback(async (taskId: string) => {
    const res = await daemonRpc.request<{ discarded: boolean }>("worktree.discard", { taskId });
    patchTaskById(taskId, (t) => ({ ...t, worktreeState: "discarded" }));
    return res;
  }, [patchTaskById]);

  /** content：逐块接受时把合并后的最终内容交给引擎（仅 fs.writeFile 审批使用）；feedback：拒绝时附带的行级批注 */
  const resolveApproval = useCallback(async (
    approvalId: string,
    approved: boolean,
    content?: string,
    feedback?: string,
    scope?: "conversation" | "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool"
  ) => {
    const result = await daemonRpc.request<{
      resolved: boolean;
      scope?: "conversation" | "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool";
    }>("approval.resolve", {
      approvalId,
      approved,
      ...(scope && { scope }),
      ...(content === undefined ? {} : { content }),
      ...(feedback ? { feedback } : {})
    });
    if (typeof result?.resolved === "boolean") setApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId));
    if (result?.resolved !== true) throw new Error("审批已失效或已由其他窗口处理，请刷新任务状态。");
    if (scope && result.scope !== scope) throw new Error("未能确认持久授权范围，请检查当前审批状态。");
    // 乐观更新已加载时间线中的审批卡片（广播到达后按 seq 幂等覆盖）
    setDetails((prev) => {
      const next = { ...prev };
      for (const [id, d] of Object.entries(prev)) {
        if (!d.items.some((it) => it.kind === "approval" && it.approval.approvalId === approvalId)) continue;
        next[id] = {
          ...d,
          items: d.items.map((it) =>
            it.kind === "approval" && !it.expired && it.approval.approvalId === approvalId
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

  const writeMemory = useCallback(async (operation: () => Promise<void>) => {
    if (!enabledRef.current || !memoriesReady || daemonRpc.getState() !== "open"
        || memoryBoundary.current !== memoryScopeVersion) throw new Error(t("memory.unconfirmed"));
    try {
      await operation();
    } finally {
      // A reply acknowledges a mutation, not the current contents of the list.
      // Read back the effective state, including conflicts and the new revision.
      if (memoryScopeVersion === memoryBoundary.current) await refreshMemories().catch(() => undefined);
    }
  }, [memoryScopeVersion, memoriesReady, refreshMemories]);

  const addMemory = useCallback((content: string, scope: ManagedMemory["scope"], projectPath?: string, botId?: string,
    options?: { confirmedGlobal?: boolean; validUntil?: number | null; category?: MemoryCategory; importance?: number }) =>
    writeMemory(() => createManagedMemory(memoryPolicy, content, scope, projectPath, botId, options)), [memoryPolicy, writeMemory]);

  const updateMemory = useCallback((id: string, patch: MemoryPatch, expectedRevision: number) =>
    writeMemory(() => updateManagedMemory(memoryPolicy, id, patch, expectedRevision)), [memoryPolicy, writeMemory]);

  const deleteMemory = useCallback((id: string, expectedRevision: number) =>
    writeMemory(() => removeManagedMemory(memoryPolicy, id, expectedRevision)), [memoryPolicy, writeMemory]);

  const previewClearMemories = memoryPolicy && ((projectPath?: string) => previewManagedClear(memoryPolicy, projectPath));
  const clearMemories = memoryPolicy && ((revision: string, projectPath?: string) =>
    writeMemory(() => clearManagedMemories(memoryPolicy, revision, projectPath)));

  return {
    connState,
    tasks,
    externalTasks,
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
    modelSnapshot,
    addPersonalModel,
    updatePersonalModel,
    addModelEndpoint,
    deleteModelEndpoint,
    probeModelEndpoint,
    unimportLocalModel,
    loadRemoteModels,
    toggleModel,
    approvals,
    approvalsReady,
    refreshApprovals,
    tasksReady,
    projects,
    plugins,
    skills,
    memories,
    memoriesReady,
    memoryPolicy,
    memoryScopeVersion,
    previewClearMemories,
    clearMemories,
    memoryError,
    loading,
    error,
    ensureDetail,
    ensureTask,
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
