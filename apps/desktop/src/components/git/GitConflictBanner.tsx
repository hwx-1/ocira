import React, { useState } from "react";
import { AlertTriangle, FolderOpen, RefreshCw, RotateCcw } from "lucide-react";
import { compactPathSuffix } from "./git-collab-model";

interface GitConflictBannerProps {
  title: string;
  worktreePath: string;
  otherWorktreesCount?: number;
  conflictPaths: string[];
  onOpenFile?: (absolutePath: string) => void;
  onRecheck: () => void;
  onAbortMerge?: () => Promise<void> | void;
  busy?: boolean;
}

/** 四段式冲突处置横幅：发生了什么 → 影响范围 → 副作用状态 → 下一步可做操作（PRD §7.3 / UX §4.6） */
export function GitConflictBanner({
  title,
  worktreePath,
  otherWorktreesCount = 0,
  conflictPaths,
  onOpenFile,
  onRecheck,
  onAbortMerge,
  busy = false
}: GitConflictBannerProps) {
  const [confirmAbort, setConfirmAbort] = useState(false);

  const joinPath = (rel: string) => `${worktreePath.replace(/[\\/]+$/, "")}/${rel.replace(/^\/+/, "")}`;

  return (
    <section
      role="alert"
      className="rounded-lg border border-red/35 bg-red-bg/70 p-3 text-xs leading-5 text-fg"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={15} className="mt-0.5 shrink-0 text-red" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="font-semibold text-red">{title}</div>
          <div className="text-fg-muted">
            <span className="font-medium text-fg">影响范围：</span>
            仅影响工作树 <code className="font-code">{compactPathSuffix(worktreePath, 3)}</code>
            {otherWorktreesCount > 0 ? `（其余 ${otherWorktreesCount} 个工作树未受影响）` : ""}
          </div>
          <div className="text-fg-muted">
            <span className="font-medium text-fg">副作用状态：</span>
            合并已停止，未生成合并提交，未推送至远端，系统不会自动覆盖或解决冲突。
          </div>

          {conflictPaths.length > 0 && (
            <div className="pt-1">
              <div className="mb-1 text-[11.5px] font-medium text-fg">冲突文件（{conflictPaths.length}）：</div>
              <ul className="m-0 space-y-1 pl-0 list-none">
                {conflictPaths.map((rel) => (
                  <li
                    key={rel}
                    className="flex flex-wrap items-center justify-between gap-2 rounded bg-surface/80 px-2 py-1 font-code text-[11.5px]"
                  >
                    <span className="min-w-0 truncate text-fg" title={rel}>
                      {rel} <span className="text-red">(UU)</span>
                    </span>
                    {onOpenFile && (
                      <button
                        type="button"
                        className="oc-button oc-button--compact h-6 gap-1 px-2 font-sans text-[11px]"
                        onClick={() => onOpenFile(joinPath(rel))}
                      >
                        <FolderOpen size={11} aria-hidden />
                        在编辑器打开
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1.5">
            {onOpenFile && conflictPaths[0] && (
              <button
                type="button"
                className="oc-button oc-button--compact gap-1 px-2.5 text-[11.5px]"
                onClick={() => onOpenFile(joinPath(conflictPaths[0]))}
              >
                <FolderOpen size={12} aria-hidden />
                在编辑器中解决
              </button>
            )}
            <button
              type="button"
              className="oc-button oc-button--compact gap-1 px-2.5 text-[11.5px]"
              disabled={busy}
              onClick={onRecheck}
            >
              <RefreshCw size={12} aria-hidden />
              重新检测冲突
            </button>
            {onAbortMerge && !confirmAbort && (
              <button
                type="button"
                className="oc-button oc-button--danger oc-button--compact gap-1 px-2.5 text-[11.5px]"
                disabled={busy}
                onClick={() => setConfirmAbort(true)}
              >
                <RotateCcw size={12} aria-hidden />
                放弃本次合并并恢复原状
              </button>
            )}
            {onAbortMerge && confirmAbort && (
              <div className="flex flex-wrap items-center gap-1.5 rounded border border-red/35 bg-surface px-2 py-1">
                <span className="text-[11px] text-fg-muted">确认执行 git merge --abort 恢复到合并前？</span>
                <button
                  type="button"
                  className="oc-button oc-button--compact h-6 px-2 text-[11px]"
                  onClick={() => setConfirmAbort(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="oc-button oc-button--danger oc-button--compact h-6 px-2 text-[11px]"
                  disabled={busy}
                  onClick={() => {
                    setConfirmAbort(false);
                    void onAbortMerge();
                  }}
                >
                  确认放弃合并
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
