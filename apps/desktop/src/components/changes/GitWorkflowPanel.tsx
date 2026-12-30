import { ChoiceCheck } from "../Controls";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, GitCommitHorizontal, Loader2, Send, ShieldCheck, Sparkles, Upload } from "lucide-react";
import {
  GIT_COLLAB_RPC_METHODS,
  type GitCollabResponse,
  type GitOperationPlan,
  type GitOperationReceipt,
  type GitStatusResult,
  type PrStatusResult
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { buildPrFeedback } from "../../lib/pr-feedback";
import type { TaskSummary } from "../../lib/workspace-types";
import { isCommitTarget, isPushTarget, planFingerprintOf } from "../git/git-collab-model";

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
  /** After a push, return straight to the PR form without duplicating the worktree actions. */
  prOnly?: boolean;
}

/** 提交 / 推送 / PR 工作流；从原 GitPanel 抽出，供宽屏变更页作为底部抽屉使用。 */
export function GitWorkflowPanel(props: GitWorkflowPanelProps) {
  const { cwd, connected, status, tasks, selectedTaskId, onRefresh, onFollowUp, defaultOpen } = props;
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const [tab, setTab] = useState<"commit" | "pr">(props.prOnly ? "pr" : "commit");
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [pendingPlan, setPendingPlan] = useState<GitOperationPlan | null>(null);
  const [secondaryAck, setSecondaryAck] = useState(false);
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
    setPendingPlan(null);
    setSecondaryAck(false);
    setNotice(null);
    setError(null);
    setPr(null);
  }, [cwd]);

  const unwrapPlan = (raw: GitCollabResponse<GitOperationPlan> | GitOperationPlan): GitOperationPlan => {
    if ("ok" in raw) {
      if (raw.ok) return raw.result;
      throw new Error(raw.error.message);
    }
    return raw;
  };

  const requestCommitPlan = () =>
    void run("commitPlan", async () => {
      const raw = await daemonRpc.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
        GIT_COLLAB_RPC_METHODS.plan,
        {
          cwd,
          intent: {
            action: "commit",
            targets: [{ worktreePath: cwd, branch: status?.branch ?? undefined }],
            includeUntracked,
            message: message.trim()
          }
        }
      );
      setPendingPlan(unwrapPlan(raw));
      setSecondaryAck(false);
      return "已生成本地提交计划，请确认后执行（不合并、不推送）";
    });

  const requestPushPlan = () =>
    void run("pushPlan", async () => {
      const raw = await daemonRpc.request<GitCollabResponse<GitOperationPlan> | GitOperationPlan>(
        GIT_COLLAB_RPC_METHODS.pushPlan,
        { cwd, branch: status?.branch ?? undefined, setUpstream: true }
      );
      setPendingPlan(unwrapPlan(raw));
      setSecondaryAck(false);
      return "已生成远端推送计划，请核对提交列表后确认（禁用 --force）";
    });

  const executePendingPlan = () => {
    if (!pendingPlan) return;
    if (pendingPlan.action === "commit") {
      const target = pendingPlan.targets.find(isCommitTarget);
      if (!target) return;
      const paths = target.files
        .filter((f) => f.group !== "conflict" && (f.group === "untracked" ? includeUntracked : f.selected))
        .map((f) => f.path);
      void run("commit", async () => {
        const res = await daemonRpc.request<GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.commitExecute, {
          planId: pendingPlan.planId,
          planFingerprint: planFingerprintOf(pendingPlan),
          targets: [{ targetKey: target.targetKey, paths }],
          message: message.trim(),
          confirmToken: target.requiresSecondConfirm ? target.secondConfirmToken : undefined,
          origin: "desktop"
        });
        const item = res.targets[0];
        if (res.state !== "done" || item?.status !== "done") {
          throw new Error(item?.error?.message ?? "提交未完成");
        }
        setPendingPlan(null);
        setMessage("");
        return `已本地提交 ${item.afterSha?.slice(0, 7) ?? ""}（${item.files ?? paths.length} 个文件，未推送）`;
      });
      return;
    }
    if (pendingPlan.action === "push") {
      const target = pendingPlan.targets.find(isPushTarget);
      if (!target) return;
      void run("push", async () => {
        const res = await daemonRpc.request<GitOperationReceipt>(GIT_COLLAB_RPC_METHODS.pushExecute, {
          planId: pendingPlan.planId,
          planFingerprint: planFingerprintOf(pendingPlan),
          targetKey: target.targetKey,
          confirmToken: target.requiresSecondConfirm ? target.secondConfirmToken : undefined,
          origin: "desktop"
        });
        const item = res.targets[0];
        if (res.state === "uncertain") {
          setPendingPlan(null);
          return "推送结果待核实，请在 Git 协同面板刷新核对（系统未重复推送）";
        }
        if (res.state !== "done" || item?.status !== "done") {
          throw new Error(item?.error?.message ?? "推送被拒绝");
        }
        setPendingPlan(null);
        return `已推送 ${target.localBranch} → ${target.remote}/${target.remoteBranch}（${item.pushedCommits ?? target.commits.length} 个提交）`;
      });
    }
  };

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
    <section className="shrink-0 border-t border-line bg-sidebar/35">
      <div className="flex h-9 items-center gap-1 px-2">
        <button type="button" className="oc-button oc-button--compact h-7 gap-1 px-1.5 text-xs" onClick={() => setOpen((v) => !v)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {props.prOnly ? "拉取请求" : "Git 操作"}
        </button>
        {!props.prOnly && <div className="ml-1 flex items-center gap-0.5">
          <button
            type="button"
            className="oc-button oc-button--compact px-2 text-[11px]"
            aria-pressed={tab === "commit"}
            onClick={() => { setTab("commit"); setOpen(true); }}
          >提交 / 推送</button>
          <button
            type="button"
            className="oc-button oc-button--compact px-2 text-[11px]"
            aria-pressed={tab === "pr"}
            onClick={() => { setTab("pr"); setOpen(true); }}
          >Pull Request</button>
        </div>}
        <div className="min-w-0 flex-1" />
        {notice && <span className="max-w-[38%] truncate text-[11px] text-green" title={notice}>{notice}</span>}
        {error && <span className="max-w-[38%] truncate text-[11px] text-red" title={error}>{error}</span>}
      </div>

      {open && tab === "commit" && (
        <div className="px-3 py-2.5">
          <textarea
            className="oc-field h-[68px] w-full resize-y p-2 text-xs leading-5"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder="提交信息（可点「AI 生成」起草）"
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="oc-button oc-button--compact gap-1 px-2 text-[11.5px]"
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
            <label className="flex items-center gap-1 text-[11px] text-fg-faint" title="默认仅提交已跟踪改动，开启后才纳入未跟踪文件">
              <ChoiceCheck checked={includeUntracked} onChange={setIncludeUntracked} />
              包含未跟踪文件
            </label>
            <div className="flex-1" />
            <button
              type="button"
              className="oc-button oc-button--compact gap-1 px-2.5 text-[11.5px]"
              disabled={!connected || busy !== null}
              onClick={requestPushPlan}
              title="预览远程推送计划并单独确认（绝不 force push）"
            >
              {busy === "pushPlan" ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} 推送…
            </button>
            <button
              type="button"
              className="oc-button oc-button--primary gap-1 px-3 text-xs"
              disabled={!connected || busy !== null || !message.trim() || !status?.dirty}
              onClick={requestCommitPlan}
            >
              {busy === "commitPlan" ? <Loader2 size={12} className="animate-spin" /> : <GitCommitHorizontal size={13} />}
              生成提交确认卡…
            </button>
          </div>

          {pendingPlan && (
            <div className="mt-2.5 rounded-lg border border-line bg-surface p-2.5 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-fg">
                <ShieldCheck size={13} className="text-amber" aria-hidden />
                <span>
                  {pendingPlan.action === "commit"
                    ? "确认本地提交（不会合并、不会推送）"
                    : "确认远程推送（离开本机，已禁用 --force）"}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">
                仓库：{pendingPlan.repo.name} · 快照 <code className="font-code">{pendingPlan.planId.slice(0, 10)}</code>
                {pendingPlan.action === "commit" && (() => {
                  const t = pendingPlan.targets.find(isCommitTarget);
                  if (!t) return null;
                  const tracked = t.files.filter((f) => f.group !== "untracked").length;
                  const untracked = t.files.filter((f) => f.group === "untracked").length;
                  return ` · 分支 ${t.branch} · 已跟踪 ${tracked} 个，未跟踪 ${untracked} 个（${includeUntracked ? "已勾选纳入" : "默认不含"}）`;
                })()}
                {pendingPlan.action === "push" && (() => {
                  const t = pendingPlan.targets.find(isPushTarget);
                  if (!t) return null;
                  return ` · ${t.localBranch} → ${t.remote}/${t.remoteBranch} · ${t.commits.length} 个提交`;
                })()}
              </div>
              {pendingPlan.targets[0]?.blockReason && (
                <div role="alert" className="mt-1.5 rounded bg-red-bg px-2 py-1 text-[11px] text-red">
                  预检阻断：{pendingPlan.targets[0].blockReason.message}
                </div>
              )}
              {pendingPlan.requiresSecondConfirm && (
                <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-[11px] text-amber">
                  <ChoiceCheck checked={secondaryAck} onChange={setSecondaryAck} />
                  <span>我已知晓目标涉及受保护分支/新建远端分支/外部工作树，确认执行</span>
                </label>
              )}
              <div className="mt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  className="oc-button oc-button--compact px-2.5 text-[11.5px]"
                  disabled={busy !== null}
                  onClick={() => setPendingPlan(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="oc-button oc-button--primary oc-button--compact gap-1 px-2.5 text-[11.5px]"
                  disabled={
                    busy !== null ||
                    Boolean(pendingPlan.targets[0]?.blockReason) ||
                    (pendingPlan.requiresSecondConfirm && !secondaryAck)
                  }
                  onClick={executePendingPlan}
                >
                  {busy === "commit" || busy === "push" ? <Loader2 size={12} className="animate-spin" /> : null}
                  {pendingPlan.action === "commit" ? "确认提交（不推送）" : "确认推送至远端"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {open && tab === "pr" && (
        <div className="max-h-[280px] overflow-y-auto px-3 py-2.5">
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
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,.7fr)] gap-2">
            <input
              className="oc-field px-2.5 py-1.5 text-xs"
              value={prTitle}
              onChange={(event) => setPrTitle(event.target.value)}
              placeholder="PR 标题"
            />
            <input
              className="oc-field px-2.5 py-1.5 text-xs"
              value={prBase}
              onChange={(event) => setPrBase(event.target.value)}
              placeholder="基线分支（留空自动）"
            />
          </div>
          <textarea
            className="oc-field mt-2 h-20 w-full resize-y p-2.5 text-xs leading-5"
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
              className="oc-button oc-button--primary gap-1 px-3 text-xs"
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
            <div className="mt-3 rounded-lg bg-subtle/60 p-2.5">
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
