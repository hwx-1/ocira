import React, { useCallback, useEffect, useRef, useState } from "react";
import { GitPullRequest, Loader2, RefreshCw, Send, Sparkles, X } from "lucide-react";
import type { PrCreateResult, PrStatusResult } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { buildPrFeedback } from "../../lib/pr-feedback";
import { SettingsConfirmDialog } from "../settings/SettingsConfirmDialog";

interface PullRequestProps {
  cwd: string;
  branch: string;
  active: boolean;
  taskId?: string | null;
  onClose: () => void;
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
}

/** Commit, merge and push have a single path through the worktree plan UI.
 * Ask for PR data only after the user explicitly opens this panel. */
export function PullRequestPanel({ cwd, branch, active, taskId, onClose, onFollowUp }: PullRequestProps) {
  const [pr, setPr] = useState<PrStatusResult>();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [base, setBase] = useState("");
  const [busy, setBusy] = useState<"draft" | "create" | "send">();
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [created, setCreated] = useState(false);
  const pending = useRef(false);
  const sequence = useRef(0);
  const edit = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const next = await daemonRpc.request<PrStatusResult>("git.prStatus", { cwd });
      if (ticket !== sequence.current) return;
      if (next.preview && next.preview.branch !== branch) throw Error("分支已切换，请刷新工作树后重新打开。");
      setPr(next);
    } catch (err) {
      if (ticket === sequence.current) { setError(err instanceof Error ? err.message : String(err)); setPr(undefined); }
    } finally { if (ticket === sequence.current) setLoading(false); }
  }, [cwd, branch]);
  useEffect(() => {
    if (active) void load();
    else setConfirm(false);
    return () => { sequence.current++; };
  }, [active, load]);

  const info = pr?.pr;
  const open = info?.state === "OPEN";
  const preview = pr?.preview;
  const canCreate = !!(active && !loading && pr?.available && preview?.head && title.trim() &&
    branch && branch !== "HEAD" && base.trim() !== branch && !open && !created);
  const hasFeedback = !!pr && (pr.failing + pr.reviewComments.length + pr.comments.length > 0);
  const run = async (kind: NonNullable<typeof busy>) => {
    if (!active || pending.current || (kind === "create" && (!confirm || !canCreate))) return;
    pending.current = true;
    setBusy(kind); setNotice(""); setError("");
    const version = edit.current;
    try {
      if (kind === "draft") {
        const next = await daemonRpc.request<{ title: string; body: string; base: string }>("git.prDraft", { cwd, base: base.trim() || undefined });
        if (version !== edit.current) { setNotice("已保留起草期间的手动编辑。"); return; }
        setTitle(next.title); setBody(next.body); setBase(next.base);
      } else if (kind === "create") {
        const result = await daemonRpc.request<PrCreateResult>("git.prCreate",
          { cwd, title: title.trim(), body, base: base.trim() || undefined, expectedVersion: preview?.version });
        setCreated(true);
        setNotice("已创建 PR" + (result.number ? " #" + result.number : "") +
          (result.autoMerge ? "，已开启自动合并" : result.autoMerge === false ? "，自动合并未开启" : ""));
        await load();
      } else if (pr && taskId && hasFeedback) {
        await onFollowUp(taskId, buildPrFeedback(pr));
        setNotice("已发送给关联任务。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setBusy(undefined); setConfirm(false);
    }
  };
  return <section className="rv-pr" aria-label="拉取请求">
    <header><GitPullRequest size={15}/><strong>拉取请求</strong>
      <span className="truncate">{branch}</span>
      <button type="button" aria-label="刷新拉取请求" className="rv-icon ml-auto" disabled={loading || !!busy} onClick={() => void load()}>
        <RefreshCw size={14} className={loading ? "animate-spin" : ""}/>
      </button>
      <button type="button" aria-label="关闭拉取请求" className="rv-icon" onClick={onClose} disabled={!!busy}><X size={15}/></button>
    </header>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {pr?.reason && <p>{pr.reason}</p>}
    {info && pr && <div className="rv-pr-review">
      <a href={info.url} target="_blank" rel="noreferrer">#{info.number} {info.title}</a>
      <p>{info.head} → {info.base} · {info.state}</p>
      {pr.checks.map((item, i) => <span key={i} className={item.failed ? "text-red" : "text-fg-muted"}>
        {item.name} · {item.conclusion ?? item.state}
      </span>)}
      {hasFeedback && <details>
        <summary>检查和评审意见</summary>
        {[...pr.reviewComments, ...pr.comments].map((comment, i) => <p key={i}>
          <strong>{comment.author}</strong> {comment.path}{comment.line ? " · " + comment.line : ""}<br/>{comment.body}
        </p>)}
        {taskId && <button className="oc-button" type="button" disabled={!!busy} onClick={() => void run("send")}>
          <Send size={14}/>发送给关联任务
        </button>}
      </details>}
    </div>}
    {pr?.available && !open && !created && <>
      <div className="rv-pr-inputs" onChangeCapture={() => { edit.current++; }}>
        <input className="oc-field" value={title} disabled={busy === "create"} onChange={e => setTitle(e.target.value)}
          aria-label="PR 标题" placeholder="PR 标题"/>
        <input className="oc-field" value={base} disabled={busy === "create"} onChange={e => setBase(e.target.value)}
          aria-label="基线分支" placeholder="默认基线分支"/>
        <textarea className="oc-field" aria-label="PR 描述" placeholder="描述改动与测试结果" value={body}
          disabled={busy === "create"} onChange={e => setBody(e.target.value)}/>
      </div>
      {!preview && <p>请更新本机引擎后创建拉取请求。</p>}
      <footer>
        <button type="button" className="oc-button" disabled={!!busy || loading} onClick={() => void run("draft")}>
          {busy === "draft" ? <Loader2 size={14} className="animate-spin"/> : <Sparkles size={14}/>} AI 起草
        </button>
        <button type="button" className="oc-button oc-button--primary" disabled={!!busy || !canCreate} onClick={() => setConfirm(true)}>创建 PR…</button>
      </footer>
    </>}
    {confirm && active && preview && <SettingsConfirmDialog open title="创建拉取请求？"
      description={branch + " → " + (base.trim() || "默认基线分支") + "。将发布标题和描述，使用已推送的分支。"}
      confirmLabel="创建 PR" confirmDisabled={!canCreate} busy={busy === "create"} onCancel={() => setConfirm(false)}
      onConfirm={() => void run("create")}>
      <strong className="break-words">{title.trim()}</strong>
      {preview.autoMerge && <p className="mt-2 text-amber">当前设置会在创建后请求自动合并。</p>}
    </SettingsConfirmDialog>}
  </section>;
}
