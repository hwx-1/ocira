import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Check,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  RefreshCw,
  RotateCcw,
  Upload,
  XCircle
} from "lucide-react";
import type { GitOperationReceipt, GitOperationTargetReceipt } from "@myagent/protocol-sdk";
import {
  compactPathSuffix,
  formatFourPartError,
  receiptSummary
} from "./git-collab-model";

interface GitResultReportProps {
  receipt: GitOperationReceipt;
  reconciling?: boolean;
  onRetryFailed?: (failedTargets: GitOperationTargetReceipt[]) => void;
  onReconcile?: () => void;
  messages?: Record<string, string>;
  onGoToMerge?: (branch: string) => void;
  onGoToPush?: (branches: string[]) => void;
  onGoToCreatePr?: (branch?: string) => void;
  onDone: () => void;
}

function targetBadge(status: GitOperationTargetReceipt["status"]) {
  switch (status) {
    case "done":
      return { label: "成功", className: "bg-green-bg text-green", icon: <CheckCircle2 size={12} aria-hidden /> };
    case "failed":
      return { label: "失败", className: "bg-red-bg text-red", icon: <XCircle size={12} aria-hidden /> };
    case "uncertain":
      return { label: "待核实", className: "bg-amber-bg text-amber", icon: <AlertTriangle size={12} aria-hidden /> };
    case "skipped":
      return { label: "已跳过", className: "bg-subtle text-fg-muted", icon: <Clock size={12} aria-hidden /> };
    case "not_run":
      return { label: "未执行", className: "bg-subtle text-fg-faint", icon: <Clock size={12} aria-hidden /> };
  }
}

function summaryHeadline(receipt: GitOperationReceipt): { text: string; tone: "ok" | "warn" | "err" } {
  const s = receiptSummary(receipt);
  if (s.canReconcile) {
    return {
      text: `结果待核实：${s.uncertain} 项待核对，${s.done} 成功，${s.failed} 失败`,
      tone: "warn"
    };
  }
  if (s.partialFailure) {
    return {
      text: `部分完成：${s.done} 成功，${s.failed} 失败（已保留成功结果，未回滚）`,
      tone: "warn"
    };
  }
  if (s.failed > 0 && s.done === 0) {
    return {
      text: `执行未完成：${s.failed} 项失败`,
      tone: "err"
    };
  }
  if (receipt.action === "commit") {
    return {
      text: `本地提交完成：${s.done} 项成功（远端未变更，尚未推送）`,
      tone: "ok"
    };
  }
  if (receipt.action === "merge") {
    const first = receipt.targets.find((t) => t.status === "done");
    return {
      text: `本地合并成功${first?.afterSha ? `：已生成合并提交 ${first.afterSha.slice(0, 7)}` : ""}（未自动推送）`,
      tone: "ok"
    };
  }
  if (receipt.action === "push") {
    return {
      text: `远程推送完成：${s.done} 个分支已推送`,
      tone: "ok"
    };
  }
  return {
    text: `操作完成：${s.done} 项成功`,
    tone: "ok"
  };
}

/** 逐项独立执行报告（满足规则 G4、部分失败重试与可选推送/PR 衔接，绝不自动链式执行） */
export function GitResultReport({
  receipt,
  reconciling = false,
  messages,
  onRetryFailed,
  onGoToMerge,
  onReconcile,
  onGoToPush,
  onGoToCreatePr,
  onDone
}: GitResultReportProps) {
  const summary = receiptSummary(receipt);
  const headline = summaryHeadline(receipt);
  const succeededBranches = receipt.targets
    .filter((t) => t.status === "done" && t.branch)
    .map((t) => t.branch!);

  const success = receipt.state === "done" && receipt.targets.length > 0 &&
    receipt.targets.every(t => t.status === "done" && !t.cleanupPending) && ["commit", "merge", "push"].includes(receipt.action);
  if (success) {
    const push = receipt.action === "push";
    const merge = receipt.action === "merge";
    const single = receipt.targets.length === 1 ? succeededBranches[0] : undefined;
    const title = push ? "推送完成" : merge ? "已合并到本地分支" :
      summary.done > 1 ? "已完成 " + summary.done + " 次本地提交" : "已提交到本地";
    return <section aria-live="polite" className="go-receipt">
      <div className="go-receipt-mark"><Check size={25} /></div>
      <h3>{title}</h3>
      <p>{push ? "已核实远程分支的提交。" : "远程分支没有变动，可以稍后再推送。"}
        {receipt.replayed && "这是已有记录，没有重复执行。"}</p>
      <ul>{receipt.targets.map(t => <li key={t.targetKey}>
        <GitCommitHorizontal size={18} />
        <div><code>{t.branch ?? t.targetKey}</code>
          <span>{messages?.[t.targetKey]?.split("\n")[0] || (push ?
            (t.pushedCommits ? "已推送 " + t.pushedCommits + " 个提交" : "已与远程同步") :
            merge ? "已完成本地合并" : t.files ? "已提交 " + t.files + " 个文件" : "已提交所选文件")}</span></div>
        <code title={t.afterSha}>{t.afterSha?.slice(0,7)}</code>
      </li>)}</ul>
      <footer>
        <button type="button" className="oc-button" data-plan-cancel onClick={onDone}>完成</button>
        {single && !merge && onGoToMerge && <button type="button" className="oc-button" onClick={() => onGoToMerge(single)}>
          <GitMerge size={15} />本地合并…</button>}
        {single && !push && onGoToPush && <button type="button" className="oc-button oc-button--primary" onClick={() => onGoToPush([single])}>
          <Upload size={15} />推送分支…</button>}
        {single && push && onGoToCreatePr && <button type="button" className="oc-button oc-button--primary" onClick={() => onGoToCreatePr(single)}>
          <GitPullRequest size={15} />创建拉取请求…</button>}
      </footer>
    </section>;
  }
  const bannerToneClass =
    headline.tone === "ok"
      ? "border-green/30 bg-green-bg text-green"
      : headline.tone === "warn"
        ? "border-amber-border bg-amber-bg text-amber"
        : "border-red/30 bg-red-bg text-red";

  return (
    <section
      aria-live="polite"
      className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-3 text-xs text-fg"
    >
      {/* 顶部汇总条 */}
      <div className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 font-medium ${bannerToneClass}`}>
        <span>{headline.text}</span>
        {receipt.replayed && (
          <span className="rounded bg-surface/80 px-1.5 py-0.5 text-[10.5px] font-normal text-fg-muted">
            幂等回执（未重放）
          </span>
        )}
      </div>

      {/* 逐项独立回执列表 */}
      <ul className="m-0 divide-y divide-line rounded-lg border border-line pl-0 list-none">
        {receipt.targets.map((target) => {
          const badge = targetBadge(target.status);
          const fourPart = target.error ? formatFourPartError(target.error) : null;
          return (
            <li key={target.targetKey} className="p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${badge.className}`}>
                    {badge.icon}
                    {badge.label}
                  </span>
                  <span className="truncate font-code text-xs font-medium text-fg">
                    {target.branch ?? (target.worktreePath ? compactPathSuffix(target.worktreePath) : target.targetKey)}
                  </span>
                </div>
                {target.afterSha && (
                  <span className="font-code text-[11px] text-fg-muted tabular-nums">
                    {target.beforeSha ? `${target.beforeSha.slice(0, 7)} → ` : ""}
                    {target.afterSha.slice(0, 7)}
                  </span>
                )}
              </div>

              {target.worktreePath && (
                <div className="mt-1 truncate font-code text-[11px] text-fg-faint" title={target.worktreePath}>
                  {compactPathSuffix(target.worktreePath, 3)}
                </div>
              )}

              {/* 成功事实说明 */}
              {target.status === "done" && (
                <p className="mt-1 text-[11.5px] leading-5 text-fg-muted">
                  {receipt.action === "commit" && (
                    <>
                      已提交 {target.files ?? 0} 个文件，未推送计数已更新，远端分支未变更。
                    </>
                  )}
                  {receipt.action === "merge" && (
                    <>
                      本地合并完成（{target.via === "temp_integration" ? "临时集成分支" : "目标工作树"}），目标分支未推送 +1，未自动推送。
                    </>
                  )}
                  {receipt.action === "push" && (
                    <>已推送 {target.pushedCommits ?? 0} 个提交至远端，未推送计数已更新。</>
                  )}
                  {receipt.action === "discard" && <>已丢弃选定文件的改动（不可恢复）。</>}
                </p>
              )}

              {target.cleanupPending && (
                <p className="mt-1 text-[11px] text-amber">
                  注意：临时集成目录尚有残留文件未清理，目标分支未受损坏，可在终端检查后手动清理。
                </p>
              )}

              {/* 失败/待核实四段式详情（默认展开，满足 UX §5 部分失败要求） */}
              {fourPart && (
                <div
                  role={target.status === "failed" ? "alert" : "status"}
                  className="mt-2 space-y-1 rounded-lg border border-line bg-subtle/50 p-2 text-[11.5px] leading-5"
                >
                  <div className="font-medium text-fg">{fourPart.what}</div>
                  <div className="text-fg-muted">影响范围：{fourPart.scope}</div>
                  <div className="text-fg-muted">副作用状态：{fourPart.sideEffect}</div>
                  <div className="text-fg-muted">下一步：{fourPart.nextStep}</div>
                  {target.error?.detail?.remoteOutput && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-[11px] text-fg-faint hover:text-fg">
                        查看脱敏输出摘要
                      </summary>
                      <pre className="mt-1 max-h-32 overflow-auto rounded bg-surface p-2 font-code text-[11px] text-fg-muted">
                        {target.error.detail.remoteOutput}
                      </pre>
                    </details>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {/* 后续动作区：均需重新确认，绝不自动链式执行 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {summary.canReconcile && onReconcile && (
            <button
              type="button"
              className="oc-button oc-button--primary oc-button--compact min-h-[28px] gap-1 px-2.5 text-xs"
              disabled={reconciling}
              onClick={onReconcile}
            >
              <RefreshCw size={12} className={reconciling ? "motion-safe:animate-spin" : ""} aria-hidden />
              {reconciling ? "核对中…" : "核对状态"}
            </button>
          )}

          {summary.retryableTargets.length > 0 && onRetryFailed && (
            <button
              type="button"
              className="oc-button oc-button--compact min-h-[28px] gap-1 px-2.5 text-xs"
              onClick={() => onRetryFailed(summary.retryableTargets)}
            >
              <RotateCcw size={12} aria-hidden />
              仅重试失败项 ({summary.retryableTargets.length})
            </button>
          )}

          {(receipt.action === "commit" || receipt.action === "merge") &&
            succeededBranches.length === 1 &&
            onGoToPush && (
              <button
                type="button"
                className="oc-button oc-button--compact min-h-[28px] gap-1 px-2.5 text-xs"
                onClick={() => onGoToPush(succeededBranches)}
              >
                <Upload size={12} aria-hidden />
                去推送已提交分支…
              </button>
            )}

          {receipt.action === "push" && succeededBranches.length > 0 && onGoToCreatePr && (
            <button
              type="button"
              className="oc-button oc-button--compact min-h-[28px] gap-1 px-2.5 text-xs"
              onClick={() => onGoToCreatePr(succeededBranches[0])}
            >
              <GitPullRequest size={12} aria-hidden />
              创建 Pull Request…
            </button>
          )}
        </div>

        <button
          type="button"
          className="oc-button oc-button--compact min-h-[28px] px-3 text-xs"
          onClick={onDone}
        >
          完成
        </button>
      </div>
    </section>
  );
}
