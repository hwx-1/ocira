"use client";

import { Check, Loader2, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { DiffViewer } from "@/components/DiffViewer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { TimelineItem } from "@/lib/timeline";

type ApprovalTimelineItem = Extract<TimelineItem, { kind: "approval" }>;

interface ApprovalCardProps {
  item: ApprovalTimelineItem;
  pending: boolean;
  busy?: "approve" | "reject";
  onResolve: (approvalId: string, approved: boolean) => void;
}

/** 高危操作审批卡片：命令 / 文件 Diff + 允许 / 拒绝（线程与变更面板共用） */
export function ApprovalCard({ item, pending, busy, onResolve }: ApprovalCardProps) {
  const { approval, resolved, approved } = item;
  const isResolved = resolved || !pending;
  const actionLabel = approval.actionType === "fs.writeFile" ? "写入文件" : "执行命令";

  return (
    <div
      className={`rounded-lg border p-3 ${
        isResolved ? "border-border bg-surface" : "border-amber-200 bg-amber-50/50"
      }`}
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        {isResolved ? (
          <ShieldCheck className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ShieldAlert className="h-4 w-4 text-amber-600" />
        )}
        <span>{isResolved ? `${actionLabel} · 已处理` : `${actionLabel} · 等待人工审批`}</span>
        {isResolved && (
          <Badge variant={approved ? "success" : "destructive"}>{approved ? "已允许" : "已拒绝"}</Badge>
        )}
      </div>
      <p className="mt-1.5 text-caption leading-relaxed text-muted-foreground">{approval.summary}</p>
      {approval.payload.command && (
        <pre className="mt-2 overflow-x-auto rounded-lg bg-[var(--gray-12)] p-2 text-caption text-[var(--gray-4)]">
          $ {approval.payload.command}
        </pre>
      )}
      {approval.payload.unifiedDiff && (
        <DiffViewer diffText={approval.payload.unifiedDiff} />
      )}
      {!isResolved && (
        <div className="mt-3 flex gap-2">
          <Button
            size="sm"
            variant="success"
            disabled={Boolean(busy)}
            onClick={() => onResolve(approval.approvalId, true)}
            className="gap-1.5"
          >
            {busy === "approve" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            允许执行
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={Boolean(busy)}
            onClick={() => onResolve(approval.approvalId, false)}
            className="gap-1.5"
          >
            {busy === "reject" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
            拒绝
          </Button>
        </div>
      )}
    </div>
  );
}
