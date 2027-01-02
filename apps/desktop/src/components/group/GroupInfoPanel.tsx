import React, { useEffect, useId, useRef, useState } from "react";
import {
  BookText,
  ChevronRight,
  CircleDashed,
  Cpu,
  FileDiff,
  FileText,
  FolderGit2,
  GitBranch,
  Kanban,
  Monitor,
  Pencil,
  UserPlus,
  X
} from "lucide-react";
import { useDialogFocus } from "../../lib/dialog-focus";
import { botVisualStateFromRuntime } from "../../lib/bot-avatar-state";
import { summarizeTeam, type deriveTeamProgress } from "../../lib/group-team-progress";
import { baseName, type BotInfo, type GroupBoardTaskView, type GroupInfo } from "../../lib/workspace-types";
import { BotAvatar } from "../BotAvatar";
import { GroupAvatar } from "./GroupAvatar";
import { useGroupModelName } from "./GroupModelNames";

type TeamRows = ReturnType<typeof deriveTeamProgress<BotInfo>>;

export interface GroupInfoPanelProps {
  open: boolean;
  group: GroupInfo;
  members: readonly BotInfo[];
  teamRows: TeamRows;
  coordinatorId?: string | null;
  projectPaths: readonly string[];
  tasks: readonly GroupBoardTaskView[];
  plan: readonly GroupBoardTaskView[];
  reviewBlocked?: boolean;
  decisionNeeded?: boolean;
  decisionLabel?: string;
  changeCount: number;
  workerCount: number;
  activeWorkerCount: number;
  disabled?: boolean;
  isolationBusy?: boolean;
  initialRenaming?: boolean;
  onClose: (restoreFocus?: boolean) => void;
  onRenameGroup: (name: string) => Promise<void>;
  onManageMembers: () => void;
  onInspectMember: (botId: string, workerId?: string) => void;
  onOpenBoard: () => void;
  onOpenChanges: () => void;
  onOpenDecision?: () => void;
  onOpenSoul: () => void;
  onOpenHandoff: () => void;
  onOpenProjects: () => void;
  onSwitchIsolation: (next: "local" | "worktree") => Promise<void> | void;
  onOpenWorkers?: () => void;
}

export function GroupInfoPanel({
  open,
  group,
  members,
  teamRows,
  coordinatorId,
  projectPaths,
  tasks,
  plan,
  reviewBlocked,
  decisionNeeded,
  decisionLabel,
  changeCount,
  workerCount,
  activeWorkerCount,
  disabled = false,
  isolationBusy = false,
  initialRenaming = false,
  onClose,
  onRenameGroup,
  onManageMembers,
  onInspectMember,
  onOpenBoard,
  onOpenChanges,
  onOpenDecision,
  onOpenSoul,
  onOpenHandoff,
  onOpenProjects,
  onSwitchIsolation,
  onOpenWorkers
}: GroupInfoPanelProps) {
  const titleId = useId();
  const errorId = useId();
  const modelName = useGroupModelName();
  const [renaming, setRenaming] = useState(initialRenaming);
  const [draft, setDraft] = useState(group.name);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);
  const composingRef = useRef(false);
  const cancelRef = useRef(false);

  const panelRef = useDialogFocus({
    enabled: open,
    onClose: () => onClose(true)
  });

  useEffect(() => {
    if (!open) return;
    setDraft(group.name);
    setRenameError(null);
    setRenaming(initialRenaming);
  }, [open, group.id, group.name, initialRenaming]);

  if (!open) return null;

  const current = plan.length ? plan : tasks;
  const done = current.filter((t) => t.status === "completed").length;
  const counts = summarizeTeam(teamRows);
  const projectSummary =
    projectPaths.length > 1
      ? `${baseName(projectPaths[0]!)} +${projectPaths.length - 1}`
      : baseName(group.projectPath);

  const commitRename = async () => {
    if (cancelRef.current) {
      cancelRef.current = false;
      return;
    }
    if (savingName) return;
    const trimmed = draft.trim();
    if (!trimmed) {
      setRenameError("群名称不能为空");
      return;
    }
    if (trimmed.length > 60) {
      setRenameError("名称不能超过 60 个字符");
      return;
    }
    if (trimmed === group.name) {
      setRenaming(false);
      setRenameError(null);
      return;
    }
    setSavingName(true);
    setRenameError(null);
    try {
      await onRenameGroup(trimmed);
      setRenaming(false);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingName(false);
    }
  };

  return (
    <div
      className="gc-drawer-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose(true);
      }}
    >
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-group-info-drawer
        className="gc-drawer"
      >
        <header className="gc-drawer-header">
          <h2 id={titleId} className="m-0 text-[15px] font-semibold text-fg">
            群信息
          </h2>
          <button
            type="button"
            className="gc-touch-btn"
            aria-label="关闭群信息"
            title="关闭"
            onClick={() => onClose(true)}
          >
            <X size={17} aria-hidden />
          </button>
        </header>

        <div className="gc-drawer-body">
          {/* 群身份与群名称 */}
          <section className="gc-drawer-section">
            <div className="flex items-center gap-3">
              <GroupAvatar groupName={group.name} members={members} size={44} decorative />
              <div className="min-w-0 flex-1">
                {renaming ? (
                  <div>
                    <input
                      aria-label="重命名群聊"
                      aria-invalid={Boolean(renameError)}
                      aria-describedby={renameError ? errorId : undefined}
                      className="oc-field w-full rounded-lg px-2.5 py-1.5 text-sm text-fg"
                      autoFocus
                      disabled={savingName || disabled}
                      value={draft}
                      onChange={(e) => {
                        setDraft(e.target.value);
                        if (renameError) setRenameError(null);
                      }}
                      onCompositionStart={() => { composingRef.current = true; }}
                      onCompositionEnd={() => { composingRef.current = false; }}
                      onBlur={() => void commitRename()}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelRef.current = true;
                          setRenaming(false);
                          setDraft(group.name);
                          setRenameError(null);
                          return;
                        }
                        if (e.key === "Enter" && !composingRef.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                          e.preventDefault();
                          void commitRename();
                        }
                      }}
                    />
                    {renameError && (
                      <p id={errorId} role="alert" className="mt-1 text-xs text-red">
                        {renameError}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[15px] font-semibold text-fg" title={group.name}>
                      {group.name}
                    </span>
                    <button
                      type="button"
                      disabled={disabled}
                      className="gc-icon shrink-0"
                      aria-label="重命名群聊"
                      title="重命名群聊"
                      onClick={() => {
                        setDraft(group.name);
                        setRenameError(null);
                        setRenaming(true);
                      }}
                    >
                      <Pencil size={13} aria-hidden />
                    </button>
                  </div>
                )}
                <div className="mt-0.5 text-xs text-fg-faint">{members.length} 名成员</div>
              </div>
            </div>
          </section>

          {/* 群成员 */}
          <section className="gc-drawer-section">
            <div className="gc-section-heading">
              <span>
                群成员 <small>{members.length}</small>
              </span>
              <button
                type="button"
                disabled={disabled}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-accent hover:bg-hover disabled:opacity-45"
                onClick={() => {
                  onClose(false);
                  onManageMembers();
                }}
              >
                <UserPlus size={13} aria-hidden />
                管理成员
              </button>
            </div>
            {members.length === 0 ? (
              <div className="flex items-center justify-between rounded-xl bg-subtle/60 px-3 py-2.5 text-xs text-fg-muted">
                <span>暂无成员</span>
                <button
                  type="button"
                  disabled={disabled}
                  className="font-medium text-accent hover:underline disabled:opacity-45"
                  onClick={() => {
                    onClose();
                    onManageMembers();
                  }}
                >
                  添加成员
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {teamRows.map(({ bot, worker, active, status, replying, label, phase, steps, done: doneSteps }) => {
                  const task = current.find(
                    (t) => (t.claimedByBotId ?? t.assigneeBotId) === bot.id && t.taskId && t.taskId === worker?.taskId
                  );
                  const detail =
                    phase ||
                    task?.title ||
                    bot.persona ||
                    (bot.preferredModelId && modelName(bot.preferredModelId)) ||
                    "查看工作区";
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      className="gc-member"
                      title={`${bot.name} · ${detail}`}
                      onClick={() => {
                        onClose(false);
                        onInspectMember(bot.id, worker?.id);
                      }}
                    >
                      <BotAvatar
                        avatar={bot.avatar}
                        size="sm"
                        state={botVisualStateFromRuntime(replying && !active ? "running" : status)}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {bot.name}
                          {bot.id === coordinatorId && bot.name.trim() !== "总控" && <small>总控</small>}
                        </span>
                        <span className="mt-0.5 block truncate text-[11.5px] text-fg-faint">
                          {active && steps > 0 ? `${doneSteps}/${steps} · ` : ""}
                          {detail}
                        </span>
                      </span>
                      <small data-status={replying && !active ? "running" : status}>{label}</small>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 团队进度与协作入口 */}
          <section className="gc-drawer-section">
            <div className="gc-section-heading">
              <span>团队进度</span>
            </div>
            <div className="rounded-xl bg-subtle/55 p-3">
              {reviewBlocked ? (
                <div className="text-xs font-medium text-amber">
                  {decisionNeeded ? "待决定" : "验收未通过"}
                </div>
              ) : current.length > 0 ? (
                <>
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-fg-muted">{plan.length ? "当前计划" : "全部任务"}</span>
                    <span className="font-medium text-accent tabular-nums">
                      {done} / {current.length} 已完成
                    </span>
                  </div>
                  <div
                    className="gc-meter"
                    role="progressbar"
                    aria-label="任务完成进度"
                    aria-valuemin={0}
                    aria-valuemax={current.length}
                    aria-valuenow={done}
                  >
                    <span style={{ width: `${(done * 100) / current.length}%` }} />
                  </div>
                </>
              ) : (
                <div className="text-xs text-fg-muted">
                  {counts.running ? `${counts.running} 位成员工作中` : "暂无任务"}
                  {counts.attention > 0 ? ` · ${counts.attention} 位等待处理` : ""}
                </div>
              )}
              {onOpenDecision && (
                <button
                  type="button"
                  className="gc-attention"
                  onClick={() => {
                    onClose(false);
                    onOpenDecision();
                  }}
                >
                  <CircleDashed size={15} aria-hidden />
                  <span className="line-clamp-2 flex-1">{decisionLabel ?? "查看待选方案"}</span>
                  <ChevronRight size={14} aria-hidden />
                </button>
              )}
            </div>
            <div className="mt-2 flex flex-col gap-1">
              <button
                type="button"
                className="gc-drawer-row"
                onClick={() => {
                  onClose(false);
                  onOpenBoard();
                }}
              >
                <Kanban size={15} aria-hidden />
                <span className="flex-1 text-left">任务板</span>
                {current.length > 0 && <span className="text-xs text-fg-faint tabular-nums">{current.length}</span>}
                <ChevronRight size={14} className="text-fg-faint" aria-hidden />
              </button>
              <button
                type="button"
                className="gc-drawer-row"
                onClick={() => {
                  onClose(false);
                  onOpenChanges();
                }}
              >
                <FileDiff size={15} aria-hidden />
                <span className="flex-1 text-left">产物与变更</span>
                {changeCount > 0 && <span className="text-xs text-fg-faint tabular-nums">{changeCount}</span>}
                <ChevronRight size={14} className="text-fg-faint" aria-hidden />
              </button>
              {onOpenWorkers && (
                <button
                  type="button"
                  className="gc-drawer-row"
                  disabled={workerCount === 0}
                  onClick={() => {
                    onClose(false);
                    onOpenWorkers();
                  }}
                >
                  <Cpu size={15} aria-hidden />
                  <span className="flex-1 text-left">
                    {group.isolation === "worktree" ? "成员工作树" : "执行记录"}
                  </span>
                  <span className="text-xs text-fg-faint tabular-nums">
                    {workerCount > 0
                      ? activeWorkerCount > 0
                        ? `${activeWorkerCount} 活跃 / ${workerCount}`
                        : `${workerCount}`
                      : "暂无"}
                  </span>
                  <ChevronRight size={14} className="text-fg-faint" aria-hidden />
                </button>
              )}
            </div>
          </section>

          {/* 群级设置 */}
          <section className="gc-drawer-section">
            <div className="gc-section-heading">
              <span>群级设置</span>
            </div>
            <div className="flex flex-col gap-1">
              <button
                type="button"
                disabled={disabled}
                className="gc-drawer-row"
                onClick={() => {
                  onClose(false);
                  onOpenSoul();
                }}
              >
                <BookText size={15} aria-hidden />
                <span className="flex-1 text-left">群规范与总控</span>
                <ChevronRight size={14} className="text-fg-faint" aria-hidden />
              </button>
              <button
                type="button"
                disabled={disabled}
                className="gc-drawer-row"
                onClick={() => {
                  onClose(false);
                  onOpenHandoff();
                }}
              >
                <FileText size={15} aria-hidden />
                <span className="flex-1 text-left">群交接文档</span>
                <ChevronRight size={14} className="text-fg-faint" aria-hidden />
              </button>
              <button
                type="button"
                disabled={disabled}
                className="gc-drawer-row"
                onClick={() => {
                  onClose(false);
                  onOpenProjects();
                }}
              >
                <FolderGit2 size={15} aria-hidden />
                <span className="flex-1 text-left">关联项目</span>
                <span className="max-w-[140px] truncate text-xs text-fg-faint">{projectSummary}</span>
                <ChevronRight size={14} className="text-fg-faint" aria-hidden />
              </button>
              <button
                type="button"
                disabled={disabled || isolationBusy}
                className="gc-drawer-row"
                onClick={() => void onSwitchIsolation(group.isolation === "worktree" ? "local" : "worktree")}
              >
                {group.isolation === "worktree" ? <GitBranch size={15} aria-hidden /> : <Monitor size={15} aria-hidden />}
                <span className="flex-1 text-left">执行位置</span>
                <span className="inline-flex items-center gap-1.5 text-xs text-fg-faint">
                  <span
                    aria-hidden
                    className={`h-1.5 w-1.5 rounded-full ${group.isolation === "worktree" ? "bg-amber" : "bg-green"}`}
                  />
                  {group.isolation === "worktree" ? "工作树隔离" : "直连本地"}
                </span>
                <ChevronRight size={14} className="text-fg-faint" aria-hidden />
              </button>
            </div>
          </section>
        </div>
      </aside>
    </div>
  );
}
