import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  RefreshCw,
  XCircle
} from "lucide-react";
import type { GitAction, GitOperationReceipt, TargetStatus } from "@myagent/protocol-sdk";
import {
  compactPathSuffix,
  executionStageSteps,
  opStateLabel,
  type ExecutionPhase
} from "./git-collab-model";

interface GitExecutionProgressProps {
  action: GitAction;
  phase: ExecutionPhase;
  receipt: GitOperationReceipt | null;
  targetLabels?: Record<string, string>;
  disconnected?: boolean;
  reconciling?: boolean;
  onReconcile?: () => void;
}

function statusIcon(status: TargetStatus) {
  switch (status) {
    case "done":
      return <CheckCircle2 size={13} className="shrink-0 text-green" aria-hidden />;
    case "failed":
      return <XCircle size={13} className="shrink-0 text-red" aria-hidden />;
    case "uncertain":
      return <AlertTriangle size={13} className="shrink-0 text-amber" aria-hidden />;
    case "skipped":
    case "not_run":
      return <Clock size={13} className="shrink-0 text-fg-faint" aria-hidden />;
  }
}

function statusText(status: TargetStatus): string {
  switch (status) {
    case "done":
      return "成功";
    case "failed":
      return "失败";
    case "uncertain":
      return "待核实";
    case "skipped":
      return "已跳过";
    case "not_run":
      return "排队中";
  }
}

export function GitExecutionProgress({
  action,
  phase,
  receipt,
  targetLabels,
  disconnected = false,
  reconciling = false,
  onReconcile
}: GitExecutionProgressProps) {
  const steps = executionStageSteps(action);
  const currentIdx = Math.max(0, steps.findIndex((s) => s.id === phase));
  const targets = receipt?.targets ?? [];
  const settled = targets.filter((t) => t.status === "done" || t.status === "failed" || t.status === "uncertain").length;
  const total = targets.length;
  const isUncertain = disconnected || phase === "uncertain" || receipt?.state === "uncertain";

  return (
    <section
      aria-live="polite"
      className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-3 text-xs text-fg"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          {isUncertain ? (
            <AlertTriangle size={14} className="shrink-0 text-amber" aria-hidden />
          ) : (
            <Loader2 size={14} className="shrink-0 text-[var(--oc-running)] motion-safe:animate-spin" aria-hidden />
          )}
          <span>
            {isUncertain
              ? "操作结果待核实（连接中断或远端未确认）"
              : total > 1
                ? `正在执行（${Math.min(settled + 1, total)} / ${total}）…`
                : `${opStateLabel(receipt?.state ?? "executing")}…`}
          </span>
        </div>
        {receipt?.operationId && (
          <span className="font-code text-[11px] text-fg-faint">#{receipt.operationId.slice(0, 14)}</span>
        )}
      </div>

      {/* 阶段步骤条 */}
      <ol className="m-0 flex flex-wrap items-center gap-1.5 pl-0 list-none text-[11px]">
        {steps.map((step, idx) => {
          const completed = !isUncertain && (phase === "done" || idx < currentIdx);
          const active = !isUncertain && idx === currentIdx;
          return (
            <li
              key={step.id}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 ${
                completed
                  ? "bg-green-bg text-green"
                  : active
                    ? "bg-[var(--oc-running-bg)] font-medium text-[var(--oc-running)]"
                    : "bg-subtle text-fg-faint"
              }`}
            >
              <span>{idx + 1}.</span>
              <span>{step.label}</span>
            </li>
          );
        })}
      </ol>

      {/* 批量进度条 */}
      {total > 1 && (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle" role="progressbar" aria-valuenow={settled} aria-valuemin={0} aria-valuemax={total}>
          <div
            className="h-full bg-accent transition-all"
            style={{ width: `${Math.round((settled / total) * 100)}%` }}
          />
        </div>
      )}

      {/* 断线 / 结果待核实四段式提示（AC-29：绝不自动重放） */}
      {isUncertain && (
        <div role="alert" className="rounded-lg border border-amber-border bg-amber-bg p-2.5 text-[11.5px] leading-5 text-amber">
          <div className="font-medium">上次操作结果未确认，系统未自动重复执行。</div>
          <div className="mt-1">
            {onReconcile ? "推送可能已完成。请先核对远端分支，再决定是否重新推送。" :
              "操作可能已经生效。请刷新并检查工作树、分支和最近提交，避免重复执行。"}
          </div>
          {onReconcile && (
            <div className="mt-2">
              <button
                type="button"
                className="oc-button oc-button--compact gap-1 px-2.5 text-xs"
                disabled={reconciling || disconnected}
                onClick={onReconcile}
              >
                <RefreshCw size={12} className={reconciling ? "motion-safe:animate-spin" : ""} aria-hidden />
                {reconciling ? "正在核对状态…" : "重连并核对状态"}
              </button>
            </div>
          )}
        </div>
      )}

      {/* 逐项目标进度列表 */}
      {targets.length > 0 && (
        <ul className="m-0 divide-y divide-line rounded-lg border border-line bg-sidebar/20 pl-0 list-none">
          {targets.map((target) => {
            const label =
              targetLabels?.[target.targetKey] ||
              target.branch ||
              (target.worktreePath ? compactPathSuffix(target.worktreePath) : target.targetKey);
            return (
              <li key={target.targetKey} className="flex items-center justify-between gap-2 px-2.5 py-2 text-[11.5px]">
                <div className="flex min-w-0 items-center gap-2">
                  {statusIcon(target.status)}
                  <span className="truncate font-code text-fg">{label}</span>
                </div>
                <span className="shrink-0 text-[11px] text-fg-muted">{statusText(target.status)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
