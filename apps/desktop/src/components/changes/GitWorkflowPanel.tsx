import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, GitCommitHorizontal, Loader2, Send, Sparkles, Upload } from "lucide-react";
import type { GitStatusResult, PrStatusResult } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { buildPrFeedback } from "../../lib/pr-feedback";
import type { TaskSummary } from "../../lib/workspace-types";

interface GitWorkflowPanelProps {
  cwd: string;
  connected: boolean;
  status: GitStatusResult | null;
  tasks: TaskSummary[];
  selectedTaskId: string | null;
  onRefresh: () => Promise<void> | void;
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
  /** 默认折叠；Git 页可让用户从工具栏打开 */
  defaultOpen?: boolean;
}

/** 提交 / 推送 / PR 工作流；从原 GitPanel 抽出，供宽屏变更页作为底部抽屉使用。 */
export function GitWorkflowPanel(props: GitWorkflowPanelProps) {
  const { cwd, connected, status, tasks, selectedTaskId, onRefresh, onFollowUp, defaultOpen } = props;
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const [tab, setTab] = useState<"commit" | "pr">("commit");
  const [message, setMessage] = useState("");
  const [commitAll, setCommitAll] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pr, setPr] = useState<PrStatusResult | null>(null);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState("");
  const [feedbackBusy, setFeedbackBusy] = useState(false);

  const feedbackTaskId = useMemo(() => {
    const byWorktree = tasks.find((task) => task.worktreePath === cwd);
    return byWorktree?.id ?? selectedTaskId;
  }, [tasks, cwd, selectedTaskId]);

  const loadPr = useCallback(async () => {
    if (!cwd || !connected) return;
    try {
      setPr(await daemonRpc.request<PrStatusResult>("git.prStatus", { cwd }));
    } catch {
      setPr(null);
    }
  }, [cwd, connected]);

  useEffect(() => {
    if (open && tab === "pr") void loadPr();
  }, [open, tab, loadPr]);

  useEffect(() => {
    setMessage("");
    setNotice(null);
    setError(null);
    setPr(null);
  }, [cwd]);

  const run = async (kind: string, fn: () => Promise<string>) => {
    setError(null);
    setNotice(null);
    setBusy(kind);
    try {
      const text = await fn();
      setNotice(text);
      await onRefresh();
      if (kind === "createPr" || kind === "push") await loadPr();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const failedChecks = pr?.checks.filter((check) => check.failed) ?? [];
  const hasFeedback = Boolean(pr && (failedChecks.length > 0 || pr.reviewComments.length > 0 || pr.comments.length > 0));

  return (
    <section className="shrink-0 border-t border-line bg-sidebar/60">
      <div className="flex h-9 items-center gap-1 px-2">
        <button type="button" className="flex h-7 items-center gap-1 rounded px-1.5 text-[12px] font-medium text-fg hover:bg-hover" onClick={() => setOpen((v) => !v)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          Git 操作
        </button>
        <div className="ml-1 flex items-center gap-0.5 rounded-lg bg-active/70 p-0.5">
          <button
            type="button"
            className={`rounded-md px-2 py-0.5 text-[11px] ${tab === "commit" ? "bg-surface text-fg shadow-sm" : "text-fg-muted"}`}
            onClick={() => { setTab("commit"); setOpen(true); }}
          >提交 / 推送</button>
          <button
            type="button"
            className={`rounded-md px-2 py-0.5 text-[11px] ${tab === "pr" ? "bg-surface text-fg shadow-sm" : "text-fg-muted"}`}
            onClick={() => { setTab("pr"); setOpen(true); }}
          >Pull Request</button>
        </div>
        <div className="min-w-0 flex-1" />
        {notice && <span className="max-w-[38%] truncate text-[11px] text-green" title={notice}>{notice}</span>}
        {error && <span className="max-w-[38%] truncate text-[11px] text-red" title={error}>{error}</span>}
      </div>

      {open && tab === "commit" && (
        <div className="border-t border-line px-3 py-2.5">
          <textarea
            className="h-[68px] w-full resize-y rounded-lg border border-line bg-surface p-2 text-xs leading-5 text-fg outline-none focus:border-amber-border"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder="提交信息（可点「AI 生成」起草）"
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] text-fg-muted hover:bg-hover disabled:opacity-45"
              disabled={!connected || busy !== null || !status?.dirty}
              onClick={() => void run("message", async () => {
                const res = await daemonRpc.request<{ message: string; model: string }>("git.commitMessage", { cwd });
                setMessage(res.message);
                return `已用 ${res.model} 生成提交信息`;
              })}
            >
              {busy === "message" ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
              AI 生成提交信息
            </button>
            <label className="flex items-center gap-1 text-[11px] text-fg-faint" title="关闭后只提交已暂存内容">
              <input type="checkbox" checked={commitAll} onChange={(event) => setCommitAll(event.target.checked)} />
              提交全部变更
            </label>
            <div className="flex-1" />
            <button
              type="button"
              className="flex items-center gap-1 rounded-md px-2.5 py-1 text-[11.5px] text-fg-muted hover:bg-hover disabled:opacity-45"
              disabled={!connected || busy !== null}
              onClick={() => void run("push", async () => {
                const res = await daemonRpc.request<{ branch: string }>("git.push", { cwd });
                return `已推送 ${res.branch}`;
              })}
              title="推送到 origin 当前分支（绝不 force push）"
            >
              {busy === "push" ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} 推送
            </button>
            <button
              type="button"
              className="flex items-center gap-1 rounded-full bg-amber-bg px-3 py-1.5 text-[12px] font-medium text-amber hover:opacity-90 disabled:opacity-45"
              disabled={!connected || busy !== null || !message.trim() || !status?.dirty}
              onClick={() => void run("commit", async () => {
                const res = await daemonRpc.request<{ sha: string; files: number; branch: string }>("git.commit", { cwd, message, all: commitAll });
                setMessage("");
                return `已提交 ${res.sha}（${res.files} 个文件）到 ${res.branch}`;
              })}
            >
              {busy === "commit" ? <Loader2 size={12} className="animate-spin" /> : <GitCommitHorizontal size={13} />}
              {commitAll ? "提交全部变更" : "提交已暂存"}
            </button>
          </div>
        </div>
      )}

      {open && tab === "pr" && (
        <div className="max-h-[280px] overflow-y-auto border-t border-line px-3 py-2.5">
          <div className="mb-2 flex items-center gap-2">
            <span className="text-xs font-medium text-fg">Pull Request</span>
            <div className="flex-1" />
            <button
              type="button"
              className="flex items-center gap-1 rounded px-2 py-1 text-[11.5px] text-fg-muted hover:bg-hover disabled:opacity-45"
              disabled={!connected || busy !== null}
              onClick={() => void run("draftPr", async () => {
                const res = await daemonRpc.request<{ title: string; body: string; base: string; model: string }>("git.prDraft", { cwd, base: prBase || undefined });
                setPrTitle(res.title);
                setPrBody(res.body);
                setPrBase(res.base);
                return `已用 ${res.model} 起草 PR（基线 ${res.base}）`;
              })}
            >
              {busy === "draftPr" ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} AI 起草 PR
            </button>
          </div>
          <div className="grid grid-cols-[1fr_180px] gap-2">
            <input
              className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-fg outline-none focus:border-amber-border"
              value={prTitle}
              onChange={(event) => setPrTitle(event.target.value)}
              placeholder="PR 标题"
            />
            <input
              className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-fg outline-none focus:border-amber-border"
              value={prBase}
              onChange={(event) => setPrBase(event.target.value)}
              placeholder="基线分支（留空自动）"
            />
          </div>
          <textarea
            className="mt-2 h-20 w-full resize-y rounded-lg border border-line bg-surface p-2.5 text-xs leading-5 text-fg outline-none focus:border-amber-border"
            value={prBody}
            onChange={(event) => setPrBody(event.target.value)}
            placeholder="PR 描述（Markdown）"
          />
          <div className="mt-2 flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[11px] text-fg-faint">
              {!pr?.available ? pr?.reason ?? "读取 gh CLI 状态…" : !pr.pr ? pr.reason ?? "当前分支没有关联 PR" : `${pr.pr.head} → ${pr.pr.base} · ${pr.pr.state}`}
            </span>
            <button
              type="button"
              className="flex items-center gap-1 rounded-full bg-amber-bg px-3 py-1.5 text-[12px] text-amber disabled:opacity-45"
              disabled={!connected || busy !== null || !prTitle.trim()}
              onClick={() => void run("createPr", async () => {
                const res = await daemonRpc.request<{ url: string; number: number }>("git.prCreate", { cwd, title: prTitle, body: prBody, base: prBase || undefined });
                return `已创建 PR #${res.number}：${res.url}`;
              })}
            >
              {busy === "createPr" ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} 创建 PR
            </button>
          </div>

          {pr?.pr && (
            <div className="mt-3 rounded-lg border border-line p-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <a className="text-blue underline" href={pr.pr.url} target="_blank" rel="noreferrer">#{pr.pr.number} {pr.pr.title}</a>
                {pr.checks.map((check) => (
                  <span key={`${check.name}-${check.state}`} className={check.failed ? "text-red" : "text-green"}>
                    {check.failed ? "✗" : "✓"} {check.name}
                  </span>
                ))}
              </div>
              {pr.reviewComments.length > 0 && (
                <div className="mt-2 flex max-h-28 flex-col gap-1 overflow-y-auto text-[11px] text-fg-muted">
                  {pr.reviewComments.slice(0, 20).map((comment, index) => (
                    <div key={comment.url ?? index}>
                      <span className="text-fg">{comment.author}</span>
                      {comment.path ? <span className="font-code text-fg-faint"> {comment.path}{comment.line ? `:${comment.line}` : ""}</span> : null}
                      <div className="whitespace-pre-wrap">{comment.body}</div>
                    </div>
                  ))}
                </div>
              )}
              <button
                type="button"
                className="mt-2 flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] text-amber hover:bg-hover disabled:opacity-45"
                disabled={feedbackBusy || !feedbackTaskId || !hasFeedback}
                title={feedbackTaskId ? "把失败检查与评审意见汇总成指令回灌给 Agent" : "请先选择一个任务作为回灌目标"}
                onClick={async () => {
                  if (!pr || !feedbackTaskId) return;
                  setFeedbackBusy(true);
                  setError(null);
                  try {
                    await onFollowUp(feedbackTaskId, buildPrFeedback(pr));
                    setNotice("已把失败检查与评审意见回灌给 Agent");
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setFeedbackBusy(false);
                  }
                }}
              >
                {feedbackBusy ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                回灌失败检查与评审意见{failedChecks.length > 0 ? `（${failedChecks.length} 项失败）` : ""}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
