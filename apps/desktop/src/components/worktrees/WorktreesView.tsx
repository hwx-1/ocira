import React, { useEffect, useMemo, useState } from "react";
import { GitBranch, GitMerge, Loader2, Play, Square, Trash2, Eye, MessageSquare } from "lucide-react";
import type { ExpertConfig, TaskModelChoice, TaskModelOption } from "@myagent/protocol-sdk";
import { taskModelName } from "../../lib/task-models";
import type { ProjectInfo, TaskDetail, TaskSummary } from "../../lib/workspace-types";

export interface DispatchJob {
  prompt: string;
  workspace: string;
  expertId?: string;
  modelChoice?: TaskModelChoice;
}

interface WorktreesViewProps {
  tasks: TaskSummary[];
  details: Record<string, TaskDetail>;
  projects: ProjectInfo[];
  taskModels: TaskModelOption[] | null;
  experts: ExpertConfig[];
  connected: boolean;
  onDispatch: (jobs: DispatchJob[]) => Promise<{ started: number; failed: string[] }>;
  onOpenTask: (taskId: string, openChanges: boolean) => void;
  onApply: (taskId: string) => Promise<void>;
  onDiscard: (taskId: string) => Promise<void>;
  onCancel: (taskId: string) => Promise<void>;
  onEnsureDetail: (taskId: string) => void;
}

const STATUS_LABEL: Record<TaskSummary["status"], string> = {
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  waiting_input: "等待回答",
  interrupted: "已中断"
};

const STATUS_CLASS: Record<TaskSummary["status"], string> = {
  queued: "bg-subtle text-fg-muted",
  running: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  cancelled: "bg-subtle text-fg-faint",
  waiting_input: "bg-amber-bg text-amber",
  interrupted: "bg-subtle text-fg-faint"
};

const MAX_PARALLEL = 8;

/**
 * 并行工作树：一次派发多条指令（或同一需求多模型各跑一份），
 * 每条都在独立 worktree + 独立分支上执行，完成后逐个审阅 diff、应用或丢弃。
 */
export function WorktreesView({
  tasks,
  details,
  projects,
  taskModels,
  experts,
  connected,
  onDispatch,
  onOpenTask,
  onApply,
  onDiscard,
  onCancel,
  onEnsureDetail
}: WorktreesViewProps) {
  const [mode, setMode] = useState<"instructions" | "models">("instructions");
  const [text, setText] = useState("");
  const [modelIds, setModelIds] = useState<string[]>([]);
  const [expertId, setExpertId] = useState("");
  const [project, setProject] = useState("");
  const [filter, setFilter] = useState("all");
  const [dispatching, setDispatching] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<Record<string, string>>({});

  const worktreeTasks = useMemo(() => tasks.filter((task) => task.isolation === "worktree"), [tasks]);
  const visible = useMemo(
    () => (filter === "all" ? worktreeTasks : worktreeTasks.filter((task) => task.workspacePath === filter)),
    [worktreeTasks, filter]
  );

  // 默认项目：已注册项目的第一个，否则取任一工作树任务的目录
  useEffect(() => {
    if (project) return;
    const first = projects[0]?.path ?? worktreeTasks[0]?.workspacePath ?? "";
    if (first) setProject(first);
  }, [projects, worktreeTasks, project]);

  // 变更文件数来自任务详情：列表里出现的任务按需补拉
  useEffect(() => {
    for (const task of visible) {
      if (!details[task.id]?.loaded) onEnsureDetail(task.id);
    }
  }, [visible, details, onEnsureDetail]);

  const modelOptions = useMemo(() => (taskModels ?? []).filter((model) => model.enabled && model.available), [taskModels]);

  const jobs = useMemo<DispatchJob[]>(() => {
    if (!project) return [];
    const base = { workspace: project, expertId: expertId || undefined };
    const auto: TaskModelChoice | undefined = taskModels === null ? undefined : { mode: "auto" };
    if (mode === "instructions") {
      return text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, MAX_PARALLEL)
        .map((prompt) => ({ ...base, prompt, modelChoice: auto }));
    }
    const prompt = text.trim();
    if (!prompt || modelIds.length === 0) return [];
    return modelIds.slice(0, MAX_PARALLEL).map((modelId) => ({ ...base, prompt, modelChoice: { mode: "manual", modelId } as TaskModelChoice }));
  }, [mode, text, modelIds, project, expertId, taskModels]);

  const dispatch = async () => {
    if (jobs.length === 0 || dispatching) return;
    setDispatching(true);
    setError(null);
    setMessage(null);
    try {
      const result = await onDispatch(jobs);
      if (result.failed.length > 0) {
        setError(`部分派发失败：${result.failed.join("；")}`);
      }
      if (result.started > 0) {
        setMessage(`已并行派发 ${result.started} 个隔离任务，超出并发上限的会自动排队`);
        setText("");
        setModelIds([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDispatching(false);
    }
  };

  const runAction = async (taskId: string, action: "apply" | "discard" | "cancel", fn: (id: string) => Promise<void>) => {
    setActionBusy((prev) => ({ ...prev, [taskId]: action }));
    setError(null);
    try {
      await fn(taskId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  };

  const running = visible.filter((task) => task.status === "running").length;
  const queued = visible.filter((task) => task.status === "queued").length;

  return (
    <div className="flex h-full w-full min-h-0 flex-col bg-surface">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <GitBranch size={15} className="text-fg-muted" />
        <span className="text-sm font-medium text-fg">并行工作树</span>
        <select
          className="rounded border border-line bg-surface px-2 py-1 text-xs text-fg"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          title="按项目筛选"
        >
          <option value="all">全部项目</option>
          {projects.map((item) => (
            <option key={item.path} value={item.path}>
              {item.name}
            </option>
          ))}
        </select>
        <div className="flex-1" />
        <span className="text-xs text-fg-faint">
          {visible.length} 个工作树 · 执行中 {running} · 排队 {queued}
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
        <section className="py-1">
          <div className="mb-2 flex items-center gap-2">
            <button
              type="button"
              className={`rounded px-2 py-1 text-xs ${mode === "instructions" ? "bg-active text-fg" : "text-fg-muted hover:bg-hover"}`}
              onClick={() => setMode("instructions")}
            >
              多指令并行
            </button>
            <button
              type="button"
              className={`rounded px-2 py-1 text-xs ${mode === "models" ? "bg-active text-fg" : "text-fg-muted hover:bg-hover"}`}
              onClick={() => setMode("models")}
            >
              同需求多模型对比
            </button>
            <div className="flex-1" />
            <select
              className="rounded border border-line bg-surface px-2 py-1 text-xs text-fg"
              value={project}
              onChange={(e) => setProject(e.target.value)}
              title="工作树所在项目（必须是 Git 仓库）"
            >
              {projects.length === 0 && <option value="">未注册项目</option>}
              {projects.map((item) => (
                <option key={item.path} value={item.path}>
                  {item.name}
                </option>
              ))}
            </select>
            <select
              className="rounded border border-line bg-surface px-2 py-1 text-xs text-fg"
              value={expertId}
              onChange={(e) => setExpertId(e.target.value)}
              title="专家（留空由主控规划）"
            >
              <option value="">自动规划</option>
              {experts.map((expert) => (
                <option key={expert.id} value={expert.id}>
                  {expert.name}
                </option>
              ))}
            </select>
          </div>

          <textarea
            className="h-24 w-full resize-y rounded border border-line bg-surface p-2 text-xs text-fg outline-none focus:border-amber-border"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              mode === "instructions"
                ? "每行一条指令，每条都会在独立 worktree + 独立分支上并行执行（最多 8 条）"
                : "一条指令；勾选的每个模型各跑一份，diff 对比后择优应用"
            }
          />

          {mode === "models" && (
            <div className="mt-2 flex flex-wrap gap-1">
              {modelOptions.length === 0 ? (
                <span className="text-xs text-fg-faint">模型池暂无可用模型</span>
              ) : (
                modelOptions.map((model) => {
                  const on = modelIds.includes(model.id);
                  return (
                    <button
                      key={model.id}
                      type="button"
                      className={`rounded border px-2 py-1 text-xs ${on ? "border-amber-border bg-amber-bg text-amber" : "border-line text-fg-muted hover:bg-hover"}`}
                      onClick={() => setModelIds((prev) => (on ? prev.filter((id) => id !== model.id) : [...prev, model.id]))}
                      title={taskModelName(model)}
                    >
                      {taskModelName(model)}
                    </button>
                  );
                })
              )}
            </div>
          )}

          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              className="flex items-center gap-1 rounded bg-amber-bg px-3 py-1 text-xs text-amber disabled:opacity-50"
              onClick={() => void dispatch()}
              disabled={!connected || dispatching || jobs.length === 0}
            >
              {dispatching ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
              并行派发 {jobs.length} 个隔离任务
            </button>
            {message && <span className="text-xs text-green">{message}</span>}
            {error && <span className="text-xs text-red">{error}</span>}
          </div>
        </section>

        <section className="flex flex-col gap-2">
          {visible.length === 0 ? (
            <div className="py-8 text-center text-xs text-fg-muted">
              还没有隔离工作树。上面填指令后点「并行派发」，每个任务都会拿到独立分支。
            </div>
          ) : (
            visible.map((task) => {
              const worktree = details[task.id]?.worktree;
              const busy = actionBusy[task.id];
              const active = task.status === "running" || task.status === "queued";
              const state = task.worktreeState ?? worktree?.state ?? "active";
              return (
                <div key={task.id} className="border-b border-line py-3 last:border-b-0">
                  <div className="flex items-center gap-2">
                    <span className="font-code text-xs text-fg">{task.branchName ?? worktree?.branch ?? "（无分支）"}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[11px] ${STATUS_CLASS[task.status]}`}>
                      {STATUS_LABEL[task.status]}
                    </span>
                    {state !== "active" && (
                      <span className="rounded bg-subtle px-1.5 py-0.5 text-[11px] text-fg-muted">
                        {state === "applied" ? "已应用" : "已丢弃"}
                      </span>
                    )}
                    <div className="flex-1" />
                    <span className="text-[11px] text-fg-faint">
                      {worktree?.changedFiles !== undefined ? `${worktree.changedFiles} 个文件变更` : "变更统计待同步"}
                      {task.modelName ? ` · ${task.modelName}` : ""}
                    </span>
                  </div>
                  <div className="mt-1 line-clamp-2 text-xs text-fg-muted">{task.prompt}</div>
                  <div className="mt-2 flex items-center gap-1">
                    <button
                      type="button"
                      className="flex items-center gap-1 rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover"
                      onClick={() => onOpenTask(task.id, false)}
                    >
                      <MessageSquare size={12} />
                      打开任务
                    </button>
                    <button
                      type="button"
                      className="flex items-center gap-1 rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover"
                      onClick={() => onOpenTask(task.id, true)}
                    >
                      <Eye size={12} />
                      审阅变更
                    </button>
                    <div className="flex-1" />
                    {active ? (
                      <button
                        type="button"
                        className="flex items-center gap-1 rounded px-2 py-1 text-xs text-red hover:bg-hover disabled:opacity-50"
                        onClick={() => void runAction(task.id, "cancel", onCancel)}
                        disabled={Boolean(busy)}
                      >
                        {busy === "cancel" ? <Loader2 size={12} className="animate-spin" /> : <Square size={12} />}
                        停止
                      </button>
                    ) : (
                      state === "active" && (
                        <>
                          <button
                            type="button"
                            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-green hover:bg-hover disabled:opacity-50"
                            onClick={() => void runAction(task.id, "apply", onApply)}
                            disabled={Boolean(busy)}
                            title="把分支变更暂存到主工作区（不自动提交）"
                          >
                            {busy === "apply" ? <Loader2 size={12} className="animate-spin" /> : <GitMerge size={12} />}
                            应用到工作区
                          </button>
                          <button
                            type="button"
                            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-red hover:bg-hover disabled:opacity-50"
                            onClick={() => void runAction(task.id, "discard", onDiscard)}
                            disabled={Boolean(busy)}
                            title="删除工作树与任务分支（不可恢复）"
                          >
                            {busy === "discard" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                            丢弃
                          </button>
                        </>
                      )
                    )}
                  </div>
                </div>
              );
            })
          )}
        </section>
      </div>
    </div>
  );
}
