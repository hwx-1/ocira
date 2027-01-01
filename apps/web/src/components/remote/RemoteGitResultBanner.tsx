"use client";

import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Upload,
  XCircle
} from "lucide-react";
import type { GitOperationReceipt, GitOperationTargetReceipt } from "@myagent/protocol-sdk";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  compactPath,
  formatRemoteFourPartError,
  summarizeRemoteReceipt
} from "./remote-git-collab-model";

interface RemoteGitResultBannerProps {
  executing: boolean;
  receipt: GitOperationReceipt | null;
  peerOnline: boolean;
  reconciling: boolean;
  onReconcile?: () => void;
  onRetryFailed: (failed: GitOperationTargetReceipt[]) => void;
  onGoToPush?: (branch: string) => void;
  onDone: () => void;
}

/** 远程执行进度、断线待核实与逐项独立回执（UX §4.7 / §5）。 */
export function RemoteGitResultBanner({
  executing,
  receipt,
  peerOnline,
  reconciling,
  onReconcile,
  onRetryFailed,
  onGoToPush,
  onDone
}: RemoteGitResultBannerProps) {
  if (!receipt) return null;

  const summary = summarizeRemoteReceipt(receipt);
  const disconnectedDuringRun = executing && !peerOnline;
  const uncertainMode = disconnectedDuringRun || summary.canReconcile;
  const doneBranch = receipt.targets.find((t) => t.status === "done" && t.branch)?.branch;

  return (
    <Card aria-live="polite">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          {uncertainMode ? (
            <AlertTriangle className="h-4 w-4 text-[var(--warning-fg)]" aria-hidden="true" />
          ) : executing ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : summary.failed === 0 ? (
            <CheckCircle2 className="h-4 w-4 text-[var(--success-fg)]" aria-hidden="true" />
          ) : (
            <XCircle className="h-4 w-4 text-[var(--danger-fg)]" aria-hidden="true" />
          )}
          <span>
            {uncertainMode
              ? "操作结果待核实（未自动重复执行）"
              : executing
                ? "桌面端正在执行已确认计划…"
                : summary.partialFailure
                  ? `部分完成：${summary.done} 成功，${summary.failed} 失败`
                  : summary.failed > 0
                    ? `执行失败：${summary.failed} 项未完成`
                    : receipt.action === "commit"
                      ? `本地提交完成：${summary.done} 项成功（未推送）`
                      : receipt.action === "merge"
                        ? "本地合并完成（未自动推送）"
                        : `远程推送完成：${summary.done} 个分支`}
          </span>
        </CardTitle>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {uncertainMode && (
          <div role="alert" className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-[var(--warning-fg)]">
            <div className="font-semibold">连接中断或远端未返回终态，系统未重放本次写操作。</div>
            <div className="mt-1">
              {onReconcile
                ? "请等待桌面端在线后点击「核对状态」，确认真实远端引用后再决定是否发起新计划。"
                : "请等待桌面端在线后返回并刷新工作树与分支状态，确认操作是否已生效。"}
            </div>
          </div>
        )}

        <ul className="divide-y divide-border rounded-lg border border-border">
          {receipt.targets.map((target) => {
            const four = target.error ? formatRemoteFourPartError(target.error) : null;
            return (
              <li key={target.targetKey} className="p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono font-medium text-foreground">
                    {target.branch ?? (target.worktreePath ? compactPath(target.worktreePath) : target.targetKey)}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      target.status === "done"
                        ? "bg-[var(--success-bg)] text-[var(--success-fg)]"
                        : target.status === "failed"
                          ? "bg-[var(--danger-bg)] text-[var(--danger-fg)]"
                          : target.status === "uncertain"
                            ? "bg-[var(--warning-bg)] text-[var(--warning-fg)]"
                            : "bg-secondary text-muted-foreground"
                    }`}
                  >
                    {target.status === "done"
                      ? "成功"
                      : target.status === "failed"
                        ? "失败"
                        : target.status === "uncertain"
                          ? "待核实"
                          : "排队中"}
                  </span>
                </div>
                {target.afterSha && (
                  <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                    SHA：{target.afterSha.slice(0, 7)}
                    {target.files !== undefined ? ` · ${target.files} 个文件` : ""}
                    {target.pushedCommits !== undefined ? ` · ${target.pushedCommits} 个提交` : ""}
                  </div>
                )}
                {four && (
                  <div className="mt-1.5 rounded bg-surface p-2 text-[11px] leading-5 text-foreground-secondary">
                    <div className="font-medium text-foreground">{four.what}</div>
                    <div>副作用状态：{four.sideEffect}</div>
                    <div>下一步：{four.nextStep}</div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        <div className="flex flex-col gap-2 sm:flex-row">
          {uncertainMode && onReconcile && (
            <Button
              type="button"
              className="min-h-10 flex-1 gap-1"
              disabled={!peerOnline || reconciling}
              onClick={onReconcile}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${reconciling ? "animate-spin" : ""}`} aria-hidden="true" />
              {reconciling ? "核对中…" : "核对状态"}
            </Button>
          )}
          {uncertainMode && !onReconcile && (
            <Button type="button" variant="outline" className="min-h-10 flex-1" onClick={onDone}>
              返回并刷新状态
            </Button>
          )}
          {!executing && summary.retryable.length > 0 && (
            <Button
              type="button"
              variant="outline"
              className="min-h-10 flex-1 gap-1"
              onClick={() => onRetryFailed(summary.retryable)}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              仅重试失败项 ({summary.retryable.length})
            </Button>
          )}
          {!executing && (receipt.action === "commit" || receipt.action === "merge") && doneBranch && onGoToPush && (
            <Button
              type="button"
              variant="outline"
              className="min-h-10 flex-1 gap-1"
              onClick={() => onGoToPush(doneBranch)}
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              去推送已提交分支…
            </Button>
          )}
          {!executing && (
            <Button type="button" variant="secondary" className="min-h-10 flex-1" onClick={onDone}>
              完成并返回列表
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
