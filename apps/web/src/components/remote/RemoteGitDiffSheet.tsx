"use client";

import React, { useMemo, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, FileDiff, Loader2 } from "lucide-react";
import type { GitFileChange } from "@myagent/protocol-sdk";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { compactPath } from "./remote-git-collab-model";

interface RemoteGitDiffSheetProps {
  worktreePath: string;
  branch: string | null;
  files: GitFileChange[];
  loadingFiles: boolean;
  selectedPath: string | null;
  diffText: string;
  loadingDiff: boolean;
  onSelectPath: (path: string) => void;
  onBack: () => void;
}

const MAX_COLLAPSED_LINES = 500;

function fileGroup(file: GitFileChange): "conflict" | "staged" | "modified" | "untracked" {
  const s = (file.status ?? "").toUpperCase();
  if (s === "U" || s === "UU" || s === "AA" || s === "DD") return "conflict";
  if (file.untracked || s === "?") return "untracked";
  if (file.staged) return "staged";
  return "modified";
}

const GROUP_LABELS: ReadonlyArray<{ id: ReturnType<typeof fileGroup>; label: string; note?: string }> = [
  { id: "conflict", label: "冲突文件" },
  { id: "staged", label: "已暂存" },
  { id: "modified", label: "已修改未暂存" },
  { id: "untracked", label: "未跟踪文件", note: "默认不纳入提交" }
];

/**
 * 移动端页内全屏钻取轻量化 Unified Diff 查看视图（UX §4.3 / §6.2）。
 * 超过 500 行的差异默认折叠，点击「展开全部差异」再完整展开，避免手机端卡顿。
 */
export function RemoteGitDiffSheet({
  worktreePath,
  branch,
  files,
  loadingFiles,
  selectedPath,
  diffText,
  loadingDiff,
  onSelectPath,
  onBack
}: RemoteGitDiffSheetProps) {
  const [expandedLongDiff, setExpandedLongDiff] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  const grouped = useMemo(() => {
    const map: Record<string, GitFileChange[]> = {
      conflict: [],
      staged: [],
      modified: [],
      untracked: []
    };
    for (const file of files) {
      map[fileGroup(file)].push(file);
    }
    return map;
  }, [files]);

  const diffLines = useMemo(() => (diffText ? diffText.split("\n") : []), [diffText]);
  const isLong = diffLines.length > MAX_COLLAPSED_LINES;
  const visibleLines = isLong && !expandedLongDiff ? diffLines.slice(0, MAX_COLLAPSED_LINES) : diffLines;

  return (
    <section className="flex min-h-[70dvh] flex-col gap-3" aria-label="文件差异详情">
      {/* 顶部返回栏（与 RemoteTaskThread 一致的返回模式） */}
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-background/95 py-2 backdrop-blur">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-10 gap-1.5 px-2.5"
          onClick={onBack}
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          返回 Git 协同
        </Button>
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-xs font-medium text-foreground">
            {branch ?? "分离 HEAD"}
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground" title={worktreePath}>
            {compactPath(worktreePath, 3)}
          </div>
        </div>
        <Badge variant="secondary" className="shrink-0 tabular-nums">
          {files.length} 文件
        </Badge>
      </div>

      {/* 文件分组列表 */}
      <div className="rounded-xl border border-border bg-card">
        {loadingFiles ? (
          <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            正在读取变更文件列表…
          </div>
        ) : files.length === 0 ? (
          <div className="p-4 text-center text-xs text-muted-foreground">当前工作树没有未提交文件差异。</div>
        ) : (
          <div className="divide-y divide-border">
            {GROUP_LABELS.map((grp) => {
              const items = grouped[grp.id];
              if (!items || items.length === 0) return null;
              const isCollapsed = collapsedGroups.has(grp.id);
              return (
                <div key={grp.id}>
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    className="flex min-h-10 w-full items-center gap-1.5 bg-surface px-3 py-2 text-left text-xs font-medium text-foreground-secondary"
                    onClick={() =>
                      setCollapsedGroups((prev) => {
                        const next = new Set(prev);
                        if (next.has(grp.id)) next.delete(grp.id);
                        else next.add(grp.id);
                        return next;
                      })
                    }
                  >
                    {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    <span>
                      {grp.label} ({items.length})
                    </span>
                    {grp.note && <span className="font-normal text-muted-foreground">· {grp.note}</span>}
                  </button>

                  {!isCollapsed && (
                    <ul className="divide-y divide-border">
                      {items.map((file) => {
                        const active = selectedPath === file.path;
                        return (
                          <li key={file.path}>
                            <button
                              type="button"
                              aria-current={active ? "true" : undefined}
                              className={`flex min-h-10 w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs ${
                                active ? "bg-secondary font-medium text-foreground" : "hover:bg-surface"
                              }`}
                              onClick={() => {
                                setExpandedLongDiff(false);
                                onSelectPath(file.path);
                              }}
                            >
                              <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
                              <span className="shrink-0 font-mono text-[11px] tabular-nums">
                                <span className="text-[var(--success-fg)]">+{file.additions ?? 0}</span>{" "}
                                <span className="text-[var(--danger-fg)]">-{file.deletions ?? 0}</span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 轻量 Unified Diff 渲染区 */}
      <div className="rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-foreground">
            <FileDiff className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{selectedPath ?? "请选择文件查看差异"}</span>
          </div>
          {diffLines.length > 0 && (
            <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">{diffLines.length} 行</span>
          )}
        </div>

        {loadingDiff ? (
          <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            正在加载文件差异…
          </div>
        ) : !selectedPath ? (
          <div className="p-4 text-center text-xs text-muted-foreground">点击上方任意文件查看 Unified Diff。</div>
        ) : diffLines.length === 0 ? (
          <div className="p-4 text-center text-xs text-muted-foreground">暂无文本差异（可能为二进制或空文件）。</div>
        ) : (
          <div className="overflow-x-auto p-2 font-mono text-[11px] leading-5">
            {visibleLines.map((line, idx) => {
              const cls = line.startsWith("+") && !line.startsWith("+++")
                ? "bg-[var(--success-bg)] text-[var(--success-fg)]"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "bg-[var(--danger-bg)] text-[var(--danger-fg)]"
                  : line.startsWith("@@")
                    ? "bg-muted text-muted-foreground"
                    : "text-foreground-secondary";
              return (
                <div key={idx} className={`whitespace-pre px-1.5 ${cls}`}>
                  {line || " "}
                </div>
              );
            })}
            {isLong && !expandedLongDiff && (
              <div className="mt-2 flex justify-center border-t border-border pt-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-10"
                  onClick={() => setExpandedLongDiff(true)}
                >
                  展开全部差异（共 {diffLines.length} 行）
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
