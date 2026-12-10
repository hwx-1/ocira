import React, { useCallback, useEffect, useMemo, useState } from "react";
import { GitBranch, GitCommitHorizontal, Loader2, RefreshCw, Send, Sparkles, Upload } from "lucide-react";
import type { GitStatusResult, PrStatusResult } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { buildPrFeedback } from "../../lib/pr-feedback";
import type { ProjectInfo, TaskSummary } from "../../lib/workspace-types";

interface GitPanelProps {
  connected: boolean;
  projects: ProjectInfo[];
  tasks: TaskSummary[];
  selectedTaskId: string | null;
  /** 把 PR 的失败检查与评审意见回灌给某个任务（同任务续跑） */
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
}

/** Git 集成：状态 / AI 提交信息 / 提交 / 推送 / AI 起草 PR / 创建 PR / 把失败检查与评审意见回灌给 Agent */
export function GitPanel({ connected, projects, tasks, selectedTaskId, onFollowUp }: GitPanelProps) {
  const options = useMemo(() => {
    const list: Array<{ path: string; label: string }> = projects.map((project) => ({ path: project.path, label: project.name }));
    for (const task of tasks) {
      if (task.isolation === "worktree" && task.worktreePath) {
        list.push({ path: task.worktreePath, label: `工作树 · ${task.branchName ?? task.id}` });
      }
    }
    return list;
  }, [projects, tasks]);

  const [path, setPath] = useState("");
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [pr, setPr] = useState<PrStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [message, setMessage] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);

  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState("");
  const [prDrafting, setPrDrafting] = useState(false);
  const [prCreating, setPrCreating] = useState(false);
  const [feedbackBusy, setFeedbackBusy] = useState(false);

  // 默认仓库：当前任务的工作树 / 工作区，否则第一个项目
  useEffect(() => {
    if (path || options.length === 0) return;
    const selected = tasks.find((task) => task.id === selectedTaskId);
    const preferred = selected?.worktreePath ?? selected?.workspacePath;
    setPath(preferred && options.some((option) => option.path === preferred) ? preferred : options[0].path);
  }, [options, tasks, selectedTaskId, path]);

  /** 回灌目标：路径对应的工作树任务优先，否则当前选中任务 */
  const feedbackTaskId = useMemo(() => {
    const byWorktree = tasks.find((task) => task.worktreePath === path);
    if (byWorktree) return byWorktree.id;
    return selectedTaskId;
  }, [tasks, path, selectedTaskId]);

  const refresh = useCallback(async () => {
    if (!path || !connected) return;
    setLoading(true);
    setError(null);
    try {
      const next = await daemonRpc.request<GitStatusResult>("git.status", { cwd: path });
      setStatus(next);
    } catch (err) {
      setStatus(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
    try {
      setPr(await daemonRpc.request<PrStatusResult>("git.prStatus", { cwd: path }));
    } catch {
      setPr(null);
    }
  }, [path, connected]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (fn: () => Promise<string>) => {
    setError(null);
    setNotice(null);
    try {
      setNotice(await fn());
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const draftMessage = () =>
    run(async () => {
      setDrafting(true);
      try {
        const res = await daemonRpc.request<{ message: string; model: string }>("git.commitMessage", { cwd: path });
        setMessage(res.message);
        return `已用 ${res.model} 生成提交信息`;
      } finally {
        setDrafting(false);
      }
    });

  const commit = () =>
    run(async () => {
      setCommitting(true);
      try {
        const res = await daemonRpc.request<{ sha: string; files: number; branch: string }>("git.commit", { cwd: path, message });
        setMessage("");
        return `已提交 ${res.sha}（${res.files} 个文件）到 ${res.branch}`;
      } finally {
        setCommitting(false);
      }
    });

  const push = () =>
    run(async () => {
      setPushing(true);
      try {
        const res = await daemonRpc.request<{ branch: string }>("git.push", { cwd: path });
        return `已推送 ${res.branch}`;
      } finally {
        setPushing(false);
      }
    });

  const draftPr = () =>
    run(async () => {
      setPrDrafting(true);
      try {
        const res = await daemonRpc.request<{ title: string; body: string; base: string; model: string }>("git.prDraft", {
          cwd: path,
          base: prBase || undefined
        });
        setPrTitle(res.title);
        setPrBody(res.body);
        setPrBase(res.base);
        return `已用 ${res.model} 起草 PR（基线 ${res.base}）`;
      } finally {
        setPrDrafting(false);
      }
    });

  const createPr = () =>
    run(async () => {
      setPrCreating(true);
      try {
        const res = await daemonRpc.request<{ url: string; number: number }>("git.prCreate", {
          cwd: path,
          title: prTitle,
          body: prBody,
          base: prBase || undefined
        });
        return `已创建 PR #${res.number}：${res.url}`;
      } finally {
        setPrCreating(false);
      }
    });

  const sendFeedback = () =>
    run(async () => {
      if (!pr || !feedbackTaskId) throw new Error("没有可回灌的任务");
      setFeedbackBusy(true);
      try {
        await onFollowUp(feedbackTaskId, buildPrFeedback(pr));
        return "已把失败检查与评审意见回灌给 Agent，任务正在续跑";
      } finally {
        setFeedbackBusy(false);
      }
    });

  const failedChecks = pr?.checks.filter((check) => check.failed) ?? [];

  return (
    <div className="flex h-full w-full min-h-0 flex-col bg-surface">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <GitBranch size={15} className="text-fg-muted" />
        <span className="text-sm font-medium text-fg">Git</span>
        <select
          className="rounded border border-line bg-surface px-2 py-1 text-xs text-fg"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          title="选择仓库或任务工作树"
        >
          {options.length === 0 && <option value="">未注册项目</option>}
          {options.map((option) => (
            <option key={option.path} value={option.path}>
              {option.label}
            </option>
          ))}
        </select>
        <div className="flex-1" />
        {notice && <span className="text-xs text-green">{notice}</span>}
        {error && <span className="max-w-[40%] truncate text-xs text-red" title={error}>{error}</span>}
        <button type="button" className="rounded p-1 hover:bg-hover" title="刷新状态" onClick={() => void refresh()} disabled={!connected || loading}>
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
        <section className="rounded border border-line p-3">
          <div className="flex items-center gap-2 text-xs text-fg">
            <span className="font-code">{status?.branch ?? "（未知分支）"}</span>
            <span className="text-fg-faint">
              {status ? (status.dirty ? `${status.files.length} 个文件有变更` : "工作区干净") : "读取中…"}
            </span>
            <div className="flex-1" />
            {status?.remoteUrl && <span className="max-w-[50%] truncate text-fg-faint" title={status.remoteUrl}>{status.remoteUrl}</span>}
          </div>
          {status && status.files.length > 0 && (
            <div className="mt-2 max-h-32 overflow-auto font-code text-[11px] text-fg-muted">
              {status.files.slice(0, 40).map((file) => (
                <div key={file.path}>
                  <span className="text-fg-faint">{file.status}</span> {file.path}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded border border-line p-3">
          <div className="mb-2 text-xs font-medium text-fg">提交</div>
          <textarea
            className="h-24 w-full resize-y rounded border border-line bg-surface p-2 text-xs text-fg outline-none focus:border-amber-border"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="提交信息（可点「AI 生成」起草）"
          />
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
              onClick={() => void draftMessage()}
              disabled={!connected || drafting || !status?.dirty}
            >
              {drafting ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
              AI 生成提交信息
            </button>
            <div className="flex-1" />
            <button
              type="button"
              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
              onClick={() => void push()}
              disabled={!connected || pushing}
              title="推送到 origin 当前分支（绝不 force push）"
            >
              {pushing ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
              推送
            </button>
            <button
              type="button"
              className="flex items-center gap-1 rounded bg-amber-bg px-3 py-1 text-xs text-amber disabled:opacity-50"
              onClick={() => void commit()}
              disabled={!connected || committing || !message.trim() || !status?.dirty}
            >
              {committing ? <Loader2 size={12} className="animate-spin" /> : <GitCommitHorizontal size={12} />}
              提交全部变更
            </button>
          </div>
        </section>

        <section className="rounded border border-line p-3">
          <div className="mb-2 flex items-center gap-2">
            <span className="text-xs font-medium text-fg">Pull Request</span>
            <div className="flex-1" />
            <button
              type="button"
              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
              onClick={() => void draftPr()}
              disabled={!connected || prDrafting}
            >
              {prDrafting ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
              AI 起草 PR
            </button>
          </div>

          <input
            className="mb-2 w-full rounded border border-line bg-surface px-2 py-1 text-xs text-fg outline-none focus:border-amber-border"
            value={prTitle}
            onChange={(e) => setPrTitle(e.target.value)}
            placeholder="PR 标题"
          />
          <textarea
            className="h-28 w-full resize-y rounded border border-line bg-surface p-2 text-xs text-fg outline-none focus:border-amber-border"
            value={prBody}
            onChange={(e) => setPrBody(e.target.value)}
            placeholder="PR 描述（Markdown）"
          />
          <div className="mt-2 flex items-center gap-2">
            <input
              className="w-40 rounded border border-line bg-surface px-2 py-1 text-xs text-fg outline-none focus:border-amber-border"
              value={prBase}
              onChange={(e) => setPrBase(e.target.value)}
              placeholder="基线分支（留空自动）"
            />
            <div className="flex-1" />
            <button
              type="button"
              className="flex items-center gap-1 rounded bg-amber-bg px-3 py-1 text-xs text-amber disabled:opacity-50"
              onClick={() => void createPr()}
              disabled={!connected || prCreating || !prTitle.trim()}
            >
              {prCreating ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
              创建 PR
            </button>
          </div>

          {pr && !pr.available && <div className="mt-2 text-xs text-fg-faint">{pr.reason}</div>}
          {pr?.available && !pr.pr && <div className="mt-2 text-xs text-fg-faint">{pr.reason ?? "当前分支没有关联的 PR"}</div>}
          {pr?.pr && (
            <div className="mt-3 border-t border-line pt-2">
              <div className="flex items-center gap-2 text-xs">
                <a className="text-blue underline" href={pr.pr.url} target="_blank" rel="noreferrer">
                  #{pr.pr.number} {pr.pr.title}
                </a>
                <span className="text-fg-faint">
                  {pr.pr.head} → {pr.pr.base} · {pr.pr.state}
                </span>
              </div>

              {pr.checks.length > 0 && (
                <div className="mt-2 flex flex-col gap-1 text-[11px]">
                  {pr.checks.map((check) => (
                    <div key={`${check.name}-${check.state}`} className={check.failed ? "text-red" : "text-fg-muted"}>
                      {check.failed ? "✗" : "✓"} {check.name}
                      {check.conclusion ? `（${check.conclusion}）` : ""}
                    </div>
                  ))}
                </div>
              )}

              {pr.reviewComments.length > 0 && (
                <div className="mt-2 flex flex-col gap-1 text-[11px] text-fg-muted">
                  {pr.reviewComments.slice(0, 20).map((comment, index) => (
                    <div key={`${comment.url ?? index}`}>
                      <span className="text-fg">{comment.author}</span>
                      {comment.path ? <span className="font-code text-fg-faint"> {comment.path}{comment.line ? `:${comment.line}` : ""}</span> : null}
                      <div className="whitespace-pre-wrap">{comment.body}</div>
                    </div>
                  ))}
                </div>
              )}

              <button
                type="button"
                className="mt-2 flex items-center gap-1 rounded px-2 py-1 text-xs text-amber hover:bg-hover disabled:opacity-50"
                onClick={() => void sendFeedback()}
                disabled={!connected || feedbackBusy || !feedbackTaskId || (failedChecks.length === 0 && pr.reviewComments.length === 0 && pr.comments.length === 0)}
                title={feedbackTaskId ? "把失败检查与评审意见汇总成指令回灌给 Agent" : "没有可回灌的任务"}
              >
                {feedbackBusy ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                把失败检查与评审意见回灌给 Agent
                {failedChecks.length > 0 ? `（${failedChecks.length} 项失败）` : ""}
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
