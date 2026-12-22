import { PromptTextarea } from "./PromptTextarea";
import { groupPrediction } from "../lib/prompt-prediction";
import { DecisionCard } from "./visual/DecisionCard";
import { ComputerApproval, ComputerUseMiniWindow, ComputerUseRecap, formatActionLabel } from "./visual/ComputerUseMiniWindow";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  BookText,
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  FileDiff,
  FileText,
  LayoutGrid,
  ListChecks,
  Loader2,
  MessageSquare,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  Reply,
  Send,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  X,
  Zap
} from "lucide-react";
import type { GroupPlanOption, LocalSkillView } from "@myagent/protocol-sdk";
import type { CollabApi, GroupChatStreamItem } from "../hooks/useCollab";
import { clearDraft, loadDraft, saveDraft } from "../lib/draft-store";
import { usePrefs } from "../hooks/usePrefs";
import { shouldSendPrompt } from "../lib/shortcuts";
import { detectSummonTrigger, rankSummonSkills, resolveInlineSummons, stripSummonTrigger } from "../lib/summon-invocation";
import { buildBatchItems, cleanGroupSummary, type GroupBatchDispatch } from "../lib/group-batch";
import { buildDiscussionGroups } from "../lib/group-discussion";
import {
  hideDispatchBlocks,
  pruneDispatchTargets,
  resolveDispatchTargetIds,
  toggleAllDispatchTargets,
  toggleDispatchTarget,
  type GroupDispatchCandidate
} from "../lib/group-dispatch";
import { useDaemonSettings } from "../hooks/useDaemonSettings";
import { isUnconfirmedGroupSendError } from "../lib/group-recovery";
import { chatColumnMax, chatScrollColumn } from "../lib/layout-column";
import { useScrollAnchor } from "../lib/scroll-anchor";
import { SummonMenu, TurnSkillBadges } from "./SummonMenu";
import { JumpToLatestButton } from "./thread/JumpToLatestButton";
import { useJumpToLatest } from "../hooks/useJumpToLatest";
import { Markdown } from "./thread/Markdown";
import { GeneratedAssetCards } from "./thread/GeneratedAssetCards";
import { parseGeneratedAssets } from "../lib/generated-assets";
import { ReplyProgressRow } from "./thread/ReplyProgressRow";
import { GroupBotPrivateChat } from "./group/GroupBotPrivateChat";
import { GroupChangesPanel } from "./group/GroupChangesPanel";
import { GroupCollabMessageCard } from "./group/GroupCollabMessageCard";
import { GroupGateCard } from "./group/GroupGateCard";
import { useGroupChanges } from "../hooks/useGroupChanges";
import { GroupHandoffDialog } from "./group/GroupHandoffDialog";
import { GroupSoulDialog } from "./group/GroupSoulDialog";
import { GroupTeamOverview } from "./group/GroupTeamOverview";
import { deriveTeamProgress } from "../lib/group-team-progress";
import { ExecutionPermissions, type ConversationPermissions } from "./ExecutionPermissions";
import { GroupBatchSplit } from "./group/GroupBatchSplit";
import { GroupDiscussionSplit } from "./group/GroupDiscussionSplit";
import { GroupDispatchTargetBar } from "./group/GroupDispatchTargetBar";
import { GroupPlanOptionsCard } from "./group/GroupPlanOptionsCard";
import { buildPlanOptionPrompt, buildReplyDispatchPrompt, findLatestPendingPlanOptions } from "../lib/group-plan-options";
import { BotSandboxDrawer } from "./BotSandboxDrawer";
import { WorkerDrawer } from "./WorkerDrawer";
import { RunsPanel } from "./RunsPanel";
import { GroupVisualBoard } from "./visual/GroupVisualBoard";
import { GroupBoardPanel } from "./GroupBoardPanel";
import { GroupCreateDialog, GroupMembersDialog } from "./GroupDialogs";
import { BotAvatar } from "./BotAvatar";
import { botVisualStateFromRuntime } from "../lib/bot-avatar-state";
import {
  baseName,
  relativeTime,
  type ApprovalItem,
  type BotInfo,
  type GroupMemberState,
  type GroupMessageView,
  type ProjectInfo,
  type WorkerState
} from "../lib/workspace-types";

const STATE_LABEL: Record<GroupMemberState, string> = {
  idle: "空闲",
  queued: "排队中",
  running: "工作中",
  awaiting_approval: "待审批",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  waiting_input: "等待回答",
  interrupted: "已中断"
};

const STATE_DOT: Record<GroupMemberState, string> = {
  idle: "bg-fg-faint",
  queued: "bg-fg-muted",
  running: "bg-green",
  awaiting_approval: "bg-amber",
  completed: "bg-green",
  failed: "bg-red",
  cancelled: "bg-fg-faint",
  waiting_input: "bg-amber",
  interrupted: "bg-fg-faint"
};

const STATE_CHIP: Record<GroupMemberState, string> = {
  idle: "bg-active text-fg-muted",
  queued: "bg-active text-fg-muted",
  running: "bg-green-bg text-green",
  awaiting_approval: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  cancelled: "bg-active text-fg-muted",
  waiting_input: "bg-amber-bg text-amber",
  interrupted: "bg-active text-fg-muted"
};

/** worker 状态在群成员状态机之上多一个 released */
const WORKER_STATE_LABEL: Record<WorkerState, string> = { ...STATE_LABEL, released: "已释放" };
const WORKER_STATE_DOT: Record<WorkerState, string> = { ...STATE_DOT, released: "bg-fg-faint" };

const INPUT =
  "oc-field w-full rounded-lg px-2.5 py-1.5 text-xs text-fg";
const ICON_BTN =
  "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const AVATAR = "inline-flex h-5 w-5 flex-none items-center justify-center rounded-md bg-active text-xs";
const PRIMARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const SECONDARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-[12.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";

/** 群聊列表折叠状态：手动选择持久化；窗口变窄时自动收起，保证右侧分屏有足够宽度 */
const GROUP_LIST_COLLAPSED_KEY = "myagent.desktop.groupListCollapsed";
const GROUP_LIST_AUTO_COLLAPSE_PX = 1120;

/** 用户气泡最大宽度：与单聊一致，超过后换行，不再撑满整栏 */
const GROUP_USER_BUBBLE_MAX = "max-w-[85%]";
/** 气泡本体不设百分比宽度：百分比相对收窄后的外层才生效（见下方 wrapper） */
const GROUP_USER_BUBBLE = "max-w-full";

function loadGroupListCollapsed(): boolean | null {
  try {
    const raw = localStorage.getItem(GROUP_LIST_COLLAPSED_KEY);
    return raw === null ? null : raw === "1";
  } catch {
    return null;
  }
}

function saveGroupListCollapsed(collapsed: boolean) {
  try {
    localStorage.setItem(GROUP_LIST_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* noop */
  }
}

interface GroupChatViewProps {
  collab: CollabApi;
  skills?: LocalSkillView[];
  onRefreshSkills?: () => void;
  creation: { botId?: string } | null;
  setCreation: (options: { botId?: string } | null) => void;
  projects: ProjectInfo[];
  approvals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onOpenTask: (taskId: string) => void;
  disabled: boolean;
  /** 右侧工具/变更面板展开时收窄，与对话、任务详情保持同一栏宽 */
  dockOpen?: boolean;
  toolbar?: React.ReactNode;
  onProjectPathChange?: (path: string | null) => void;
  permissions?: ConversationPermissions;
}

/** 叠放群成员头像组（仿 Orca BotGroupFaces） */
function GroupFaces({ memberIds, botOf }: { memberIds: string[]; botOf: Map<string, BotInfo> }) {
  const faces = memberIds.slice(0, 3).map((id) => botOf.get(id)?.avatar ?? "bot");
  if (faces.length === 0) {
    return (
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-active text-fg-faint">
        <Users size={13} />
      </span>
    );
  }
  return (
    <span className="flex shrink-0 -space-x-1.5">
      {faces.map((avatar, idx) => (
        <BotAvatar key={idx} avatar={avatar} size="sm" className="rounded-full ring-1 ring-surface" />
      ))}
    </span>
  );
}

/** 高亮正文中的 @BotName / @all */
function renderMentionText(text: string): React.ReactNode {
  const parts = text.split(/(@(?:all|全体成员|全体|[^\s@，。！？,.:;!?]+))/gu);
  return parts.map((part, idx) =>
    part.startsWith("@") && part.length > 1 ? (
      <span key={idx} className="rounded bg-accent/12 px-1 py-px font-medium text-accent">
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

interface MentionOption {
  id: string;
  label: string;
  insert: string;
  avatar: string;
  desc: string;
}

function GroupStreamingMessageCard({
  item,
  bot,
  onInspectBot
}: {
  item: GroupChatStreamItem;
  bot?: BotInfo;
  onInspectBot?: () => void;
}) {
  const shown = hideDispatchBlocks(item.content);
  return (
    <div className="group flex w-full items-start gap-2.5">
      <button
        type="button"
        className="mt-0.5 shrink-0 rounded-lg transition-transform hover:scale-105"
        title="点击查看该 Bot 的处理过程与独立沙箱"
        onClick={onInspectBot}
      >
        <BotAvatar avatar={bot?.avatar} size="md" state="working" />
      </button>
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="text-xs font-semibold text-fg hover:text-accent hover:underline"
            title="点击查看该 Bot 的处理过程与独立沙箱"
            onClick={onInspectBot}
          >
            {bot?.name ?? "机器人"}
          </button>
          {item.modelId && (
            <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
              {item.modelId}
            </span>
          )}
        </div>
        <ReplyProgressRow streaming hasReply={!!shown.trim()} reasoning={!!item.thinking}
          compacting={item.compacting} retry={item.retry} startedAt={item.startedAt} durationMs={item.thinkingDurationMs} />
        {shown && (
          <div className="pt-0.5">
            <Markdown
              text={shown}
              className="text-[14px] leading-[1.78] text-fg"
              trailing={<span className="inline-block h-[14px] w-[2px] animate-pulse bg-fg/70 align-middle" />}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/** Orca Bot Group 式群聊：支持「轻量多 Bot 并发讨论」与「独立 worktree 并行派活」双模式 */
export function GroupChatView({ collab, skills = [], onRefreshSkills, creation, setCreation, projects, approvals, approvalBusy, onResolve, onOpenTask, disabled, dockOpen, toolbar, onProjectPathChange, permissions: permissionsFor }: GroupChatViewProps) {
  const { prefs } = usePrefs();
  const daemonSettings = useDaemonSettings(!disabled);
  const autoDispatchEnabled = daemonSettings.settings?.execution.groupChatAutoDispatch ?? true;
  const toggleAutoDispatch = () => {
    const next = !autoDispatchEnabled;
    void daemonSettings.update({ execution: { groupChatAutoDispatch: next } }).catch((err) => {
      setSendError(err instanceof Error ? err.message : String(err));
    });
  };
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mode, setMode] = useState<"chat" | "runs">("chat");
  const [groupView, setGroupView] = useState<"messages" | "visual" | "board" | "changes">("messages");
  // 统一输入区：默认讨论，讨论结论由 daemon 自动派活；「立即开工」开关可跳过讨论直接并行派活。
  const [sendMode, setSendMode] = useState<"chat" | "task">("chat");
  /** 一次性多选的成员（讨论与开工都生效）；空 = 沿用 @ 或默认路由 */
  const [dispatchTargets, setDispatchTargets] = useState<string[]>([]);
  const [targetsOpen, setTargetsOpen] = useState(false);
  const [dismissedPlanMsgId, setDismissedPlanMsgId] = useState<number | null>(null);
  const [showProgress, setShowProgress] = useState(true);
  const [progressExpanded, setProgressExpanded] = useState(true);
  const [workersOpen, setWorkersOpen] = useState(false);
  const [inspectedBot, setInspectedBot] = useState<{ botId: string; workerId?: string | null; messageId?: number | null } | null>(null);
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<"work" | "chat">("work");
  const [openedPrivateBots, setOpenedPrivateBots] = useState<string[]>([]);
  const workspaceCloseRef = useRef<HTMLButtonElement>(null);
  const workspaceReturnFocus = useRef<HTMLElement | null>(null);
  const [handoff, setHandoff] = useState<{ groupId: string; initial?: GroupMessageView }>();
  const [soulDialogOpen, setSoulDialogOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [replyTo, setReplyTo] = useState<{ id: number; author: string; snippet: string } | null>(null);
  const [listCollapsed, setListCollapsed] = useState<boolean>(() => {
    const saved = loadGroupListCollapsed();
    if (typeof window !== "undefined" && window.innerWidth < GROUP_LIST_AUTO_COLLAPSE_PX) return true;
    return saved ?? false;
  });

  const groupDraftKey = activeId ? `group:${activeId}` : "group:none";
  const shownGroupRef = useRef(activeId);
  shownGroupRef.current = activeId;
  const [text, setTextState] = useState(() => loadDraft("group:none"));
  const setText = React.useCallback(
    (next: React.SetStateAction<string>) => {
      setTextState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        saveDraft(groupDraftKey, value);
        return value;
      });
    },
    [groupDraftKey]
  );
  useEffect(() => {
    setTextState(loadDraft(groupDraftKey));
  }, [groupDraftKey]);
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [skillIdx, setSkillIdx] = useState(0);
  const [turnSkillIds, setTurnSkillIds] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const pendingGroupSends = useRef(new Map<string, { key: string; requestId: string }>());
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendNotice, setSendNotice] = useState<string | null>(null);

  // 主栏被 CSS hidden 收起后重新可见时，按离开前的锚点恢复滚动位置
  const { ref: scrollRef } = useScrollAnchor<HTMLDivElement>({ key: "group-chat-view" });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const workersMenuRef = useRef<HTMLDivElement>(null);

  const active = collab.groups.find((g) => g.id === activeId) ?? null;
  useEffect(() => { onProjectPathChange?.(active?.projectPath ?? null); }, [active?.projectPath, onProjectPathChange]);
  const messages = activeId ? collab.messages[activeId] ?? [] : [];
  const streamingList = activeId ? collab.streamingMessages[activeId] ?? [] : [];
  const statuses = activeId ? collab.statuses[activeId] ?? [] : [];
  const boardTasks = activeId ? collab.boardTasks[activeId] ?? [] : [];
  const groupWorkers = useMemo(
    () => (activeId ? collab.workers.filter((w) => w.groupId === activeId) : []),
    [collab.workers, activeId]
  );
  const permissions = permissionsFor?.(active ? { kind: "group", id: active.id } : null, [
    ...statuses.flatMap(row => row.taskId ? [row.taskId] : []),
    ...groupWorkers.flatMap(worker => worker.taskId ? [worker.taskId] : []),
    ...messages.flatMap(message => message.kind === "approval" && message.taskId ? [message.taskId] : [])
  ]);
  const groupWorkersById = useMemo(() => new Map(groupWorkers.map((worker) => [worker.id, worker])), [groupWorkers]);
  const botOf = useMemo(() => new Map(collab.bots.map((b) => [b.id, b])), [collab.bots]);
  const groupChanges = useGroupChanges({
    groupId: active?.id ?? null,
    workers: groupWorkers,
    bots: botOf,
    enabled: !disabled && mode === "chat"
  });
  const pendingApprovalIds = useMemo(() => new Set(approvals.map((a) => a.approvalId)), [approvals]);
  const pendingApprovalTaskIds = useMemo(() => new Set(approvals.map((a) => a.taskId)), [approvals]);

  const activeBots = useMemo(
    () => (active ? active.memberIds.map((id) => botOf.get(id)).filter((b): b is BotInfo => Boolean(b)) : []),
    [active, botOf]
  );
  const dispatchMembers = useMemo<GroupDispatchCandidate[]>(
    () => activeBots.map((bot) => ({ id: bot.id, name: bot.name, enabled: bot.enabled })),
    [activeBots]
  );
  // 换群或成员停用后清掉无效选择（保持原有选择顺序，避免无意义的重渲染）。
  useEffect(() => {
    setDispatchTargets((prev) => {
      const next = pruneDispatchTargets(prev, dispatchMembers);
      return next.length === prev.length && next.every((id, idx) => id === prev[idx]) ? prev : next;
    });
  }, [dispatchMembers]);

  const teamRows = useMemo(
    () => deriveTeamProgress(activeBots, statuses, groupWorkers, streamingList, collab.groupTaskStreams),
    [activeBots, statuses, groupWorkers, streamingList, collab.groupTaskStreams]
  );
  const focusedBot = activeBots.find((bot) => bot.id === inspectedBot?.botId);
  const workspaceVisible = Boolean(focusedBot && active && mode === "chat");
  const selectedStatus = teamRows.find((row) => row.bot.id === focusedBot?.id);

  /** 并发讨论按「用户消息 → 各 Bot 回复」聚成多栏；少于两位 Bot 的轮次保持原消息流 */
  const discussion = useMemo(
    () =>
      buildDiscussionGroups({
        messages,
        streams: streamingList,
        bots: botOf,
        memberIds: active?.memberIds ?? []
      }),
    [messages, streamingList, botOf, active]
  );

  const runningBots = useMemo(
    () =>
      statuses
        .filter((s) => {
          if (s.status !== "running" && s.status !== "queued") return false;
          if (s.taskId) {
            const worker = groupWorkers.find((w) => w.taskId === s.taskId);
            if (worker && (worker.state === "completed" || worker.state === "failed" || worker.state === "cancelled" || worker.state === "released")) {
              return false;
            }
          }
          return true;
        })
        .map((s) => botOf.get(s.botId))
        .filter((b): b is BotInfo => Boolean(b)),
    [statuses, groupWorkers, botOf]
  );

  const activeWorkers = useMemo(
    () => groupWorkers.filter((w) => w.state === "running" || w.state === "queued" || w.state === "awaiting_approval"),
    [groupWorkers]
  );

  useEffect(() => {
    if (!workersOpen) return;
    const onDown = (e: MouseEvent) => {
      if (workersMenuRef.current && !workersMenuRef.current.contains(e.target as Node)) {
        setWorkersOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [workersOpen]);

  // 跨过断点时自动收起/展开一次；用户在同一宽度区间内仍可手动覆盖
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(`(max-width: ${GROUP_LIST_AUTO_COLLAPSE_PX - 1}px)`);
    const onChange = (event: MediaQueryListEvent) => setListCollapsed(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  // 解析光标前的 @xxx 触发 Bot 自动补全，以及 /xxx 触发本机 Skill 召唤
  const mentionQuery = useMemo(() => {
    const before = text.slice(0, cursorPos);
    const m = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (!m) return null;
    return { query: m[1], start: before.length - m[1].length - 1, end: cursorPos };
  }, [text, cursorPos]);

  const skillTrigger = useMemo(() => {
    if (mentionQuery) return null;
    const match = detectSummonTrigger(text, cursorPos);
    return match?.trigger === "/" ? match : null;
  }, [text, cursorPos, mentionQuery]);

  const skillCandidates = useMemo(
    () => (skillTrigger ? rankSummonSkills(skills, skillTrigger.query) : []),
    [skillTrigger, skills]
  );

  const turnSkills = useMemo(
    () => turnSkillIds.map((id) => skills.find((s) => s.id === id)).filter((s): s is LocalSkillView => Boolean(s)),
    [turnSkillIds, skills]
  );

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!mentionQuery || !active) return [];
    const q = mentionQuery.query.trim().toLowerCase();
    const all: MentionOption[] = [
      { id: "__all__", label: "all（全体成员）", insert: "all", avatar: "__all__", desc: "唤醒群内所有已启用的 Bot" },
      ...activeBots.map((b) => ({
        id: b.id,
        label: b.name,
        insert: b.name,
        avatar: b.avatar,
        desc: b.persona || "在 SOUL.md 中定义职责"
      }))
    ];
    if (!q) return all;
    return all.filter((opt) => `${opt.label} ${opt.insert} ${opt.desc}`.toLowerCase().includes(q));
  }, [mentionQuery, active, activeBots]);

  useEffect(() => {
    setMentionIdx(0);
  }, [mentionQuery?.query]);

  useEffect(() => {
    setSkillIdx(0);
  }, [skillTrigger?.query]);

  useEffect(() => {
    if (!activeId && collab.groups.length > 0) setActiveId(collab.groups[0].id);
  }, [collab.groups, activeId]);

  useEffect(() => {
    setHandoff(undefined);
    setSoulDialogOpen(false);
    setReplyTo(null);
    setRenaming(false);
    setSendError(null);
    setSendNotice(null);
    setInspectedBot(null);
    setWorkspaceExpanded(false);
    setWorkspaceTab("work");
    setOpenedPrivateBots([]);
    setTargetsOpen(false);
    setDismissedPlanMsgId(null);
    collab.closeWorker();
    if (activeId) {
      void collab.openGroup(activeId).catch(() => undefined);
      void collab.refreshWorkers().catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const inspectBot = (botId: string, opts?: { workerId?: string | null; messageId?: number | null }) => {
    if (!activeBots.some((bot) => bot.id === botId)) return;
    if (!workspaceVisible) workspaceReturnFocus.current = document.activeElement as HTMLElement | null;
    if (botId !== inspectedBot?.botId) collab.closeWorker();
    setWorkspaceTab("work");
    setInspectedBot({ botId, workerId: opts?.workerId ?? null, messageId: opts?.messageId ?? null });
  };

  const closeBotWorkspace = () => {
    setInspectedBot(null);
    setWorkspaceExpanded(false);
    collab.closeWorker();
    requestAnimationFrame(() => workspaceReturnFocus.current?.focus?.({ preventScroll: true }));
  };

  useEffect(() => {
    if (workspaceVisible) workspaceCloseRef.current?.focus({ preventScroll: true });
  }, [workspaceVisible, focusedBot?.id]);

  /**
   * 贴底跟随 + 「N 条新消息 / 回到最新消息」悬浮按钮（Codex 风格）：
   * 贴底时新消息自动跟随，上滑看历史后不再拽回，改为累计未读并浮出按钮。
   */
  const jump = useJumpToLatest({
    ref: scrollRef,
    count: messages.length + streamingList.length,
    streaming: streamingList.length > 0,
    followKey: `${runningBots.length}:${groupView}`,
    resetKey: activeId ?? "none",
    // 只有群聊消息流才滚动：可视化板 / 任务板视图不参与
    enabled: groupView === "messages" && Boolean(activeId)
  });

  const applySkill = (skill: LocalSkillView) => {
    if (!skillTrigger) return;
    const stripped = stripSummonTrigger(text, skillTrigger);
    setText(stripped.text);
    setCursorPos(stripped.caret);
    setTurnSkillIds((prev) => (prev.includes(skill.id) ? prev : [...prev, skill.id]));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(stripped.caret, stripped.caret);
      }
    });
  };

  const applyMention = (opt: MentionOption) => {
    if (!mentionQuery) return;
    const next = `${text.slice(0, mentionQuery.start)}@${opt.insert} ${text.slice(mentionQuery.end)}`;
    const nextPos = mentionQuery.start + opt.insert.length + 2;
    setText(next);
    setCursorPos(nextPos);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  const appendMention = (botName: string) => {
    setText((v) => `${v}${v && !v.endsWith(" ") ? " " : ""}@${botName} `);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const toggleGroupList = () => {
    setListCollapsed((prev) => {
      const next = !prev;
      saveGroupListCollapsed(next);
      return next;
    });
  };

  const commitRename = async () => {
    if (!active) return;
    const next = renameDraft.trim();
    setRenaming(false);
    if (!next || next === active.name) return;
    try {
      await collab.renameGroup(active.id, next);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    }
  };

  const pendingPlanOptions = useMemo(
    () => (streamingList.length > 0 ? null : findLatestPendingPlanOptions(messages)),
    [messages, streamingList.length]
  );

  const sendSelectedPlanOption = async (
    option: GroupPlanOption,
    mode: "task" | "chat",
    note: string,
    targetBotIds?: string[]
  ) => {
    if (!activeId || !pendingPlanOptions || sendingRef.current || disabled) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    setSendNotice(null);
    try {
      const prompt = buildPlanOptionPrompt(option, note, mode, pendingPlanOptions.messageId);
      const result = await collab.sendGroupMessage(activeId, prompt, {
        mode,
        replyToId: pendingPlanOptions.messageId,
        ...(targetBotIds && targetBotIds.length > 0 ? { targetBotIds } : {})
      });
      if (mode === "task") void collab.refreshWorkers().catch(() => undefined);
      if (shownGroupRef.current !== activeId) return;
      setDismissedPlanMsgId(pendingPlanOptions.messageId);
      if (result.dispatchUnknown) {
        setSendNotice("方案选择已保存，但派发结果未确认。请核对群聊记录和工作区；系统未重复派发。");
      } else if (result.dispatches.some(({ status }) => status === "failed")) {
        setSendNotice("部分或全部 Bot 未能启动，请查看群内的派发结果。");
      }
      jump.jumpToLatest("auto");
    } catch (err) {
      if (shownGroupRef.current === activeId) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const dispatchFromReply = async (params: { botId: string; botName: string; messageId?: number; content: string }) => {
    if (!activeId || sendingRef.current || disabled) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    setSendNotice(null);
    try {
      const selected = pruneDispatchTargets(dispatchTargets, dispatchMembers);
      const targetBotIds = selected.length > 0 ? selected : [params.botId];
      const prompt = buildReplyDispatchPrompt(params.content, params.messageId);
      const result = await collab.sendGroupMessage(activeId, prompt, {
        mode: "task",
        replyToId: params.messageId,
        targetBotIds
      });
      void collab.refreshWorkers().catch(() => undefined);
      if (shownGroupRef.current !== activeId) return;
      if (result.dispatchUnknown) {
        setSendNotice("派活指令已保存，但派发结果未确认。请核对群聊记录和工作区；系统未重复派发。");
      } else if (result.dispatches.some(({ status }) => status === "failed")) {
        setSendNotice("部分或全部 Bot 未能启动，请查看群内的派发结果。");
      }
      jump.jumpToLatest("auto");
    } catch (err) {
      if (shownGroupRef.current === activeId) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const submit = async () => {
    if (!activeId || !text.trim() || sendingRef.current || disabled) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    setSendNotice(null);
    const draftAtSend = text;
    try {
      const inline = resolveInlineSummons(draftAtSend.trim(), { skills });
      const skillIds = [...new Set([...turnSkillIds, ...inline.skills.map((s) => s.id)])];
      const content = inline.skills.length > 0 ? inline.cleanedText : draftAtSend.trim();
      const targetBotIds = resolveDispatchTargetIds(sendMode, dispatchTargets, dispatchMembers);
      const key = JSON.stringify([content, sendMode, replyTo?.id, skillIds, targetBotIds]);
      const pending = pendingGroupSends.current.get(activeId);
      const requestId = pending?.key === key ? pending.requestId : globalThis.crypto.randomUUID();
      pendingGroupSends.current.set(activeId, { key, requestId });
      const result = await collab.sendGroupMessage(activeId, content, {
        mode: sendMode, replyToId: replyTo?.id, skillIds, requestId,
        ...(targetBotIds.length > 0 ? { targetBotIds } : {})
      });
      pendingGroupSends.current.delete(activeId);
      // A receipt can arrive after switching rooms. Never clear another room or a newer draft.
      const sameDraft = loadDraft(groupDraftKey) === draftAtSend;
      if (sameDraft) clearDraft(groupDraftKey);
      if (sendMode !== "chat") void collab.refreshWorkers().catch(() => undefined);
      if (shownGroupRef.current !== activeId) return;
      if (sameDraft) {
        setTextState("");
        setTurnSkillIds([]);
        setReplyTo(null);
      }
      if (result.dispatchUnknown) {
        setSendNotice("消息已保存，但派发结果未确认。请核对群聊记录和工作区；系统未重复派发。");
      } else if (result.dispatches.some(({ status }) => status === "failed")) {
        setSendNotice("部分或全部 Bot 未能启动，请查看群内的派发结果。");
      }
      jump.jumpToLatest("auto");
    } catch (err) {
      if (shownGroupRef.current === activeId) {
        const message = err instanceof Error ? err.message : String(err);
        if (isUnconfirmedGroupSendError(message)) {
          setSendNotice("尚未收到发送回执。请检查群聊记录；重试同一条消息会沿用原请求，不会重复派发。");
          void collab.openGroup(activeId).catch(() => undefined);
        } else {
          pendingGroupSends.current.delete(activeId);
          setSendError(message);
        }
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const { batchedTaskIds, taskMessagesMap, latestDispatches } = useMemo(() => {
    const taskIds = new Set<string>();
    const map = new Map<string, GroupMessageView[]>();
    let latestDispatches: GroupBatchDispatch[] = [];
    for (const m of messages) {
      if (m.meta?.taskSessionBatch === true && Array.isArray(m.meta.dispatches)) {
        const dispatches = m.meta.dispatches as GroupBatchDispatch[];
        for (const d of dispatches) {
          if (d?.taskId) taskIds.add(d.taskId);
        }
        latestDispatches = dispatches;
      }
      if (m.taskId && (m.kind === "progress" || m.kind === "result")) {
        const list = map.get(m.taskId) ?? [];
        list.push(m);
        map.set(m.taskId, list);
      }
    }
    return { batchedTaskIds: taskIds, taskMessagesMap: map, latestDispatches };
  }, [messages]);

  const hasActiveBatch = useMemo(() => buildBatchItems({
    dispatches: latestDispatches, taskMessages: taskMessagesMap, streams: collab.groupTaskStreams,
    pendingApprovalTaskIds, workers: groupWorkersById
  }).some(({ status }) => status === "running" || status === "queued"),
    [latestDispatches, taskMessagesMap, collab.groupTaskStreams, pendingApprovalTaskIds, groupWorkersById]);

  const visibleMessages = useMemo(
    () =>
      messages.filter((m) => {
        if (discussion.hiddenMessageIds.has(m.id)) return false;
        if (m.taskId && batchedTaskIds.has(m.taskId) && (m.kind === "progress" || m.kind === "result")) {
          return false;
        }
        if (!showProgress && m.kind === "progress") return false;
        return true;
      }),
    [messages, showProgress, batchedTaskIds, discussion]
  );

  const renderMessage = (m: GroupMessageView) => {
    const bot = m.botId ? botOf.get(m.botId) : undefined;
    const authorName = m.sender === "user" ? "我" : bot?.name ?? "系统";
    const metaReply = m.meta?.replyTo as { id?: number; author?: string; snippet?: string } | undefined;

    if (m.kind === "collab") {
      const fromBot = m.meta?.fromBotId ? botOf.get(m.meta.fromBotId) : bot;
      const toBot = m.meta?.toBotId ? botOf.get(m.meta.toBotId) : undefined;
      return (
        <GroupCollabMessageCard
          key={m.id}
          message={m}
          fromBot={fromBot}
          toBot={toBot}
          onInspectBot={(botId) => inspectBot(botId)}
        />
      );
    }

    if (m.kind === "gate" && typeof m.meta?.gateId === "string") {
      const gateId = m.meta.gateId;
      const groupGates = active ? collab.gates[active.id] ?? [] : [];
      const liveGate = groupGates.find((g) => g.id === gateId);
      const isReceiptDuplicate =
        m.sender === "system" &&
        messages.some((other) => other.id < m.id && other.kind === "gate" && other.meta?.gateId === gateId);
      if (isReceiptDuplicate) return null;
      return (
        <GroupGateCard
          key={m.id}
          gateId={gateId}
          question={m.meta.gateQuestion || m.content.replace(/^【决策门】/, "")}
          options={Array.isArray(m.meta.gateOptions) ? m.meta.gateOptions : []}
          liveGate={liveGate}
          fallbackStatus={m.meta.gateStatus}
          fallbackSelected={m.meta.selectedOption}
          fallbackNote={m.meta.gateNote}
          authorName={bot?.name}
          disabled={disabled}
          onResolve={async (input) => {
            if (!active) return;
            await collab.resolveGroupGate({ groupId: active.id, ...input });
          }}
        />
      );
    }

    if (m.kind === "text" && m.sender === "user") {
      const msgMode = m.meta?.mode === "chat" ? "chat" : m.meta?.mode === "task" ? "task" : m.meta?.mode === "board" ? "board" : null;
      const msgSkills = Array.isArray(m.meta?.skills)
        ? (m.meta.skills as Array<{ id?: string; name?: string }>).filter((s) => typeof s?.name === "string")
        : [];
      const discussionThread = msgMode === "chat" ? discussion.threads.get(m.id) : undefined;
      return (
        <React.Fragment key={m.id}>
          <div className="group flex w-full flex-col items-end gap-1">
            {metaReply?.snippet && (
              <div className="max-w-[80%] rounded-lg border-l-2 border-accent/60 bg-subtle/70 px-2.5 py-1 text-[11px] text-fg-muted">
                <span className="font-medium text-fg">{metaReply.author ?? "引用"}：</span>
                <span className="line-clamp-1">{metaReply.snippet}</span>
              </div>
            )}
            {/* 回复按钮浮在气泡左侧：不占位，气泡右边缘才能与整栏对齐 */}
            <div className={`relative flex items-end ${GROUP_USER_BUBBLE_MAX}`}>
              <button
                type="button"
                className="absolute -left-7 bottom-1 rounded p-1 text-fg-faint opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover hover:text-fg"
                title="引用回复"
                onClick={() => setReplyTo({ id: m.id, author: authorName, snippet: m.content.slice(0, 120) })}
              >
                <Reply size={12} />
              </button>
              <div className={`rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap ${GROUP_USER_BUBBLE}`}>
                {renderMentionText(m.content)}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5 pr-1 text-[10.5px] text-fg-faint">
              {msgSkills.map((skill, idx) => (
                <span key={`${skill.id ?? skill.name}_${idx}`} className="rounded-full bg-active px-1.5 py-px font-code text-[10px] text-fg-muted">
                  /{skill.name}
                </span>
              ))}
              {msgMode && (
                <span className="rounded-full bg-subtle px-1.5 py-px text-[10px]">
                  {msgMode === "chat" ? "讨论" : msgMode === "board" ? "认领" : "派活"}
                </span>
              )}
              <button type="button" className={ICON_BTN + " opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}
                title="提炼为群交接" aria-label="提炼为群交接" onClick={() => setHandoff({ groupId: m.groupId, initial: m })}><FileText size={12} /></button>
              <span>{relativeTime(m.createdAt)}</span>
            </div>
          </div>
          {discussionThread && (
            <GroupDiscussionSplit
              thread={discussionThread}
              bots={botOf}
              projectPath={active?.projectPath}
              onReply={(author, snippet, messageId) => setReplyTo({ id: messageId, author, snippet })}
              onAppendMention={appendMention}
              onDispatchFromReply={(params) => void dispatchFromReply(params)}
            />
          )}
        </React.Fragment>
      );
    }

    if (m.kind === "text" && m.sender === "bot") {
      const modelId = typeof m.meta?.modelId === "string" ? m.meta.modelId : "";
      const thinkingText = typeof m.meta?.thinking === "string" ? m.meta.thinking : "";
      const thinkingDurationMs = typeof m.meta?.thinkingDurationMs === "number" ? m.meta.thinkingDurationMs : undefined;
      const openThisBot = () => bot && inspectBot(bot.id, { messageId: m.id });
      // 群聊发言里「已生成素材」清单同样渲染成可打开 / 可预览的卡片（素材落在群项目目录）
      const summary = cleanGroupSummary(m.content) || m.content;
      const { body: bodyText, assets: assetViews } = parseGeneratedAssets(summary);
      return (
        <div className="group flex w-full items-start gap-2.5" key={m.id}>
          <button
            type="button"
            className="mt-0.5 shrink-0 rounded-lg transition-transform hover:scale-105"
            title="点击查看该 Bot 的独立沙箱与处理过程"
            onClick={openThisBot}
          >
            <BotAvatar avatar={bot?.avatar} size="md" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="text-xs font-semibold text-fg hover:text-accent hover:underline"
                title="点击查看该 Bot 的独立沙箱与处理过程"
                onClick={openThisBot}
              >
                {bot?.name ?? "机器人"}
              </button>
              {modelId && (
                <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
                  {modelId}
                </span>
              )}
              <span className="text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
              <div className="ml-auto flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                {bot && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
                    onClick={openThisBot}
                  >
                    <Terminal size={11} /> 过程
                  </button>
                )}
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
                  onClick={() => setReplyTo({ id: m.id, author: bot?.name ?? "机器人", snippet: m.content.slice(0, 120) })}
                >
                  <Reply size={11} /> 回复
                </button>
                {bot && m.meta?.mode === "chat" && m.content.trim() && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-accent hover:bg-accent/10"
                    title="无需切模式或 @，直接按此方案派活开工"
                    onClick={() => void dispatchFromReply({
                      botId: bot.id,
                      botName: bot.name,
                      messageId: m.id,
                      content: m.content
                    })}
                  >
                    <Zap size={11} /> 派活
                  </button>
                )}
                {bot && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
                    onClick={() => appendMention(bot.name)}
                  >
                    <AtSign size={11} /> 追问
                  </button>
                )}
              </div>
            </div>
            {(thinkingText || thinkingDurationMs !== undefined) && (
              <ReplyProgressRow streaming={false} hasReply reasoning durationMs={thinkingDurationMs} />
            )}
            <div className="pt-0.5">
              <Markdown text={bodyText} className="text-[14px] leading-[1.78] text-fg" />
              {assetViews.length > 0 && (
                <div className="mt-2">
                  <GeneratedAssetCards assets={assetViews} projectPath={active?.projectPath} />
                </div>
              )}
            </div>
          </div>
        </div>
      );
    }

    if (m.kind === "text" && m.sender === "system" && m.meta?.taskSessionBatch === true && Array.isArray(m.meta.dispatches)) {
      return (
        <GroupBatchSplit
          key={m.id}
          batchId={m.id}
          prompt={typeof m.meta.prompt === "string" ? m.meta.prompt : ""}
          createdAt={m.createdAt}
          dispatches={m.meta.dispatches as GroupBatchDispatch[]}
          bots={botOf}
          projectPath={active?.projectPath}
          streams={collab.groupTaskStreams}
          taskMessages={taskMessagesMap}
          workers={groupWorkersById}
          pendingApprovalTaskIds={pendingApprovalTaskIds}
          onInspectSandbox={(botId, workerId) => inspectBot(botId, { workerId })}
          onReply={(author, snippet, messageId) => setReplyTo({ id: messageId, author, snippet })}
          onOpenTask={onOpenTask}
        />
      );
    }

    if (m.kind === "text" && m.sender === "system") {
      return (
        <div className="mx-auto my-1 max-w-[80%] rounded-full bg-active px-3 py-1 text-center text-[11.5px] text-fg-faint" key={m.id}>
          {m.content}
        </div>
      );
    }

    if (m.kind === "progress") {
      return (
        <div className="flex w-full items-center gap-1.5 rounded-lg bg-subtle/70 px-2.5 py-1 text-xs text-fg-muted" key={m.id}>
          <BotAvatar avatar={bot?.avatar} size="sm" title={bot?.name} />
          <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
          <span className="min-w-0 flex-1 truncate">{m.content}</span>
          <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
      );
    }

    if (m.kind === "board") {
      const action = m.meta?.boardAction;
      const boardTitle = typeof m.meta?.boardTitle === "string" ? m.meta.boardTitle : "";
      const percent = typeof m.meta?.percent === "number" ? `${m.meta.percent}%` : "";
      const output = typeof m.meta?.result === "string" ? m.meta.result : "";
      // 任务板交付摘要里如果带「已生成素材」清单，同样渲染成可打开 / 可预览的卡片
      const { body: outputBody, assets: outputAssets } = parseGeneratedAssets(cleanGroupSummary(output) || output);
      const tone = action === "failed" || action === "cancelled" ? "text-red" : action === "completed" ? "text-green" : "text-fg-muted";
      return (
        <div className="flex w-full items-start gap-1.5 rounded-xl bg-subtle/60 px-3 py-2 text-xs" key={m.id}>
          <BotAvatar avatar={bot?.avatar} size="sm" title={bot?.name} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="flex-none font-semibold text-fg">
                {m.sender === "system" ? "任务板" : bot?.name ?? "机器人"}
              </span>
              {boardTitle && <span className={`min-w-0 truncate ${tone}`}>{boardTitle}</span>}
              {percent && <span className="shrink-0 text-[10.5px] text-fg-faint">{percent}</span>}
              <span className="ml-auto shrink-0 text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
            </div>
            <div className="mt-1">
              <Markdown text={m.content} className="text-[12.5px] leading-6 text-fg-muted" />
            </div>
            {output && (
              <div className="mt-1.5 max-h-48 overflow-y-auto rounded-lg bg-surface/80 px-2.5 py-1.5">
                {outputBody.trim() && (
                  <Markdown text={outputBody} className="text-[12.5px] leading-6 text-fg" />
                )}
                {outputAssets.length > 0 && (
                  <div className={outputBody.trim() ? "mt-2" : ""}>
                    <GeneratedAssetCards assets={outputAssets} projectPath={active?.projectPath} variant="compact" />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      );
    }

    if (m.kind === "result") {
      const status = (m.meta?.status as GroupMemberState) ?? "completed";
      const result = typeof m.meta?.result === "string" ? m.meta.result : undefined;
      // 任务结果里落盘的素材同样变成可打开 / 可预览的卡片（落在群项目目录）
      const { body: resultBody, assets: resultAssets } = parseGeneratedAssets(
        cleanGroupSummary(result ?? "") || result || ""
      );
      return (
        <div className="group my-1.5 w-full rounded-xl bg-subtle/70 px-3.5 py-2.5 text-[12.5px]" key={m.id}>
          <div className="flex items-center gap-1.5">
            <BotAvatar avatar={bot?.avatar} size="sm" title={bot?.name} state={botVisualStateFromRuntime(status)} />
            <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
            <span className={`${CHIP} ${STATE_CHIP[status] ?? STATE_CHIP.completed}`}>{STATE_LABEL[status] ?? status}</span>
            {!result && <span className="min-w-0 flex-1 truncate text-fg-muted">{m.content}</span>}
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                className="inline-flex items-center gap-0.5 rounded-full bg-surface px-2 py-0.5 text-[11px] text-fg-muted opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover"
                onClick={() =>
                  setReplyTo({
                    id: m.id,
                    author: bot?.name ?? "机器人",
                    snippet: (result || m.content).slice(0, 120)
                  })
                }
              >
                <Reply size={11} /> 引用接力
              </button>
              {m.taskId && (
                <button
                  type="button"
                  className="flex shrink-0 items-center gap-1 rounded-full bg-surface px-2.5 py-0.5 text-xs text-fg-muted hover:bg-hover"
                  onClick={() => onOpenTask(m.taskId!)}
                >
                  查看任务
                </button>
              )}
            </div>
          </div>
          {m.taskId && <ComputerUseRecap task={{ id: m.taskId, status }} />}
          {result && (
            <div className="mt-2 max-h-72 overflow-y-auto rounded-lg bg-surface/80 px-3 py-2">
              {resultBody.trim() && (
                <Markdown text={resultBody} className="text-[13px] leading-6 text-fg" />
              )}
              {resultAssets.length > 0 && (
                <div className={resultBody.trim() ? "mt-2" : ""}>
                  <GeneratedAssetCards assets={resultAssets} projectPath={active?.projectPath} variant="compact" />
                </div>
              )}
            </div>
          )}
        </div>
      );
    }

    // approval 块
    const approvalId = String(m.meta?.approvalId ?? "");
    const pending = pendingApprovalIds.has(approvalId);
    const busy = approvalBusy[approvalId];
    const approval = approvals.find(a => a.approvalId === approvalId && a.taskId === m.taskId);
    const actionType = approval?.actionType ?? String(m.meta?.actionType ?? "");
    if (actionType.startsWith("computer.")) return (
      <div key={m.id} className="my-1.5 w-full rounded-xl bg-subtle/50 p-3 text-xs text-fg-muted">
        <span className="font-medium">{bot?.name ?? "机器人"} · </span>
        {approval ? <ComputerApproval key={approvalId} item={approval} /> : formatActionLabel(actionType) + " · 无待处理请求"}
      </div>
    );
    if (!pending) {
      const compactSummary = m.content.replace(/\s+/g, " ").trim();
      const commandPreview = typeof m.meta?.command === "string" ? m.meta.command.replace(/\s+/g, " ").trim() : "";
      return (
        <div
          className="my-0.5 flex w-full items-center gap-2 rounded-lg border border-line/55 bg-subtle/30 px-3 py-1.5 text-[11.5px] text-fg-muted"
          key={m.id}
          title={commandPreview ? `${compactSummary}\n$ ${commandPreview}` : compactSummary}
        >
          <BotAvatar avatar={bot?.avatar} size="xs" />
          <span className="shrink-0 font-medium text-fg">{bot?.name ?? "机器人"}</span>
          <span className="min-w-0 flex-1 truncate text-fg-muted">
            {compactSummary || commandPreview}
          </span>
          <span className="shrink-0 rounded-full border border-line/60 bg-surface px-1.5 py-px text-[10px] text-fg-faint">
            已处理
          </span>
          <span className="shrink-0 text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
      );
    }
    return (
      <div
        className="my-1.5 w-full rounded-xl border border-amber/35 bg-amber-bg/45 p-3.5"
        key={m.id}
      >
        <div className="mb-1.5 flex items-center gap-1.5">
          <BotAvatar avatar={bot?.avatar} size="sm" />
          <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
          <span className={`${CHIP} border border-amber/30 bg-surface text-amber`}>
            等待人工审批
          </span>
          <div className="flex-1" />
          <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
        <div className="text-xs leading-[1.6] whitespace-pre-wrap text-fg-muted">{m.content}</div>
        {m.meta?.command && <code className="mt-1.5 block rounded-lg border border-line/60 bg-surface/90 px-2.5 py-1.5 font-code text-[11.5px] text-fg-muted">$ {m.meta.command}</code>}
        <div className="mt-2.5 flex gap-1.5">
          <button type="button" className={PRIMARY_BTN} disabled={Boolean(busy)} onClick={() => onResolve(approvalId, true)}>
            {busy === "approve" ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            允许执行
          </button>
          <button type="button" className={SECONDARY_BTN} disabled={Boolean(busy)} onClick={() => onResolve(approvalId, false)}>
            {busy === "reject" ? <Loader2 size={13} className="animate-spin" /> : <X size={13} />}
            拒绝
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-surface">
      {/* 左侧群聊列表：可折叠，收起后保留一条 28px 的把手 */}
      <div
        id="group-list-panel"
        aria-hidden={listCollapsed}
        inert={listCollapsed}
        className={`shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${
          listCollapsed ? "w-0" : "w-[clamp(196px,16vw,232px)] border-r border-line/60"
        }`}
      >
        <div className="flex h-full w-[clamp(196px,16vw,232px)] flex-col bg-sidebar">
        <div className="mt-2.5 flex gap-1 px-2.5">
          <button
            type="button"
            className={`flex-1 rounded-full px-2 py-1 text-[12px] ${
              mode === "chat" ? "bg-active font-semibold text-fg" : "text-fg-muted hover:bg-hover"
            }`}
            onClick={() => setMode("chat")}
          >
            群聊
          </button>
          <button
            type="button"
            className={`flex-1 rounded-full px-2 py-1 text-[12px] ${
              mode === "runs" ? "bg-active font-semibold text-fg" : "text-fg-muted hover:bg-hover"
            }`}
            onClick={() => {
              setMode("runs");
              void collab.refreshRuns().catch(() => undefined);
            }}
          >
            运行
          </button>
        </div>
        {mode === "chat" && (
          <button type="button" className={`${PRIMARY_BTN} mx-2.5 mt-2.5`} onClick={() => setCreation({})}>
            <Plus size={14} />
            新建群聊
          </button>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-2.5">
          {collab.groups.length === 0 && (
            <div className="px-2 py-3 text-xs leading-[1.7] text-fg-faint">
              还没有群聊。点击「新建群聊」拉入多位 Bot，支持轻量讨论或独立工作树并行开工。
            </div>
          )}
          {collab.groups.map((g) => {
            const gs = collab.statuses[g.id] ?? [];
            const working = gs.some((s) => s.status === "running" || s.status === "queued");
            const waiting = gs.some((s) => s.status === "awaiting_approval");
            return (
              <button
                type="button"
                key={g.id}
                className={`mb-1 flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                  g.id === activeId ? "bg-active font-semibold text-fg" : "text-fg hover:bg-hover"
                }`}
                onClick={() => setActiveId(g.id)}
              >
                <GroupFaces memberIds={g.memberIds} botOf={botOf} />
                <div className="min-w-0 flex-1">
                  <div className="truncate" title={g.name}>{g.name}</div>
                  <div className="truncate text-[10.5px] font-normal text-fg-faint">
                    {baseName(g.projectPath)} · {g.memberIds.length} 位 Bot
                  </div>
                </div>
                {waiting ? (
                  <span className="h-2 w-2 shrink-0 rounded-full bg-amber" title="有待审批" />
                ) : working ? (
                  <Loader2 size={12} className="shrink-0 animate-spin text-green" />
                ) : null}
              </button>
            );
          })}
        </div>
        </div>
      </div>

      <div className="@container relative flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={workspaceVisible && workspaceExpanded}>
        {/* 折叠/展开群聊列表把手 */}
        <button
          type="button"
          className={`absolute top-1/2 z-30 flex h-7 w-5 -translate-y-1/2 items-center justify-center rounded-full border border-line/75 bg-surface text-fg-muted shadow-xs transition-colors hover:border-line-strong hover:bg-hover hover:text-fg ${
            listCollapsed ? "left-1.5" : "-left-2.5"
          }`}
          title={listCollapsed ? "展开群聊列表" : "收起群聊列表"}
          aria-label={listCollapsed ? "展开群聊列表" : "收起群聊列表"}
          aria-expanded={!listCollapsed}
          aria-controls="group-list-panel"
          onClick={toggleGroupList}
        >
          {listCollapsed ? <ChevronRight size={12} aria-hidden /> : <ChevronLeft size={12} aria-hidden />}
        </button>

        {mode === "runs" || !active ? toolbar && <div className="absolute top-2 right-3 z-20">{toolbar}</div> : null}
        {mode === "runs" ? (
          <RunsPanel collab={collab} projects={projects} />
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {active ? (
            <>
              {/* 顶部 Header */}
              <div className="flex flex-wrap items-center gap-2 border-b border-line/60 bg-surface px-4 py-2">
                <GroupFaces memberIds={active.memberIds} botOf={botOf} />
                {renaming ? (
                  <input
                    aria-label="重命名群聊"
                    className={`${INPUT} max-w-[200px]`}
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={() => void commitRename()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void commitRename();
                      if (e.key === "Escape") setRenaming(false);
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="group inline-flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-left hover:bg-hover"
                    title="点击重命名群聊"
                    onClick={() => {
                      setRenameDraft(active.name);
                      setRenaming(true);
                    }}
                  >
                    <span className="truncate text-[13.5px] font-semibold text-fg">{active.name}</span>
                    <Pencil size={11} className="shrink-0 text-fg-faint opacity-0 group-hover:opacity-100" />
                  </button>
                )}
                <span className="hidden shrink-0 truncate text-xs text-fg-faint xl:inline">{baseName(active.projectPath)}</span>
                <div className="flex-1" />
                <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-line/60 bg-subtle/60 p-0.5 text-[11.5px] whitespace-nowrap">
                  <button
                    type="button"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-0.5 whitespace-nowrap transition-colors ${
                      groupView === "messages" ? "bg-surface font-medium text-fg shadow-2xs" : "text-fg-muted hover:text-fg"
                    }`}
                    aria-label="消息"
                    aria-pressed={groupView === "messages"}
                    title="消息"
                    onClick={() => setGroupView("messages")}
                  >
                    <MessageSquare size={11} />
                    <span>消息</span>
                  </button>
                  <button
                    type="button"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-0.5 whitespace-nowrap transition-colors ${
                      groupView === "visual" ? "bg-surface font-medium text-fg shadow-2xs" : "text-fg-muted hover:text-fg"
                    }`}
                    aria-label="协作"
                    aria-pressed={groupView === "visual"}
                    title="协作"
                    onClick={() => setGroupView("visual")}
                  >
                    <LayoutGrid size={11} />
                    <span>协作</span>
                  </button>
                  <button
                    type="button"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-0.5 whitespace-nowrap transition-colors ${
                      groupView === "board" ? "bg-surface font-medium text-fg shadow-2xs" : "text-fg-muted hover:text-fg"
                    }`}
                    aria-label="任务板"
                    aria-pressed={groupView === "board"}
                    title="任务板"
                    onClick={() => setGroupView("board")}
                  >
                    <ListChecks size={11} />
                    <span>任务板</span>
                    {boardTasks.some((t) => t.status === "open") && (
                      <span className="rounded-full bg-active px-1.5 text-[10px] font-medium text-fg">
                        {boardTasks.filter((t) => t.status === "open").length}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-0.5 whitespace-nowrap transition-colors ${
                      groupView === "changes" ? "bg-surface font-medium text-fg shadow-2xs" : "text-fg-muted hover:text-fg"
                    }`}
                    aria-label="变更文件"
                    aria-pressed={groupView === "changes"}
                    title={
                      groupChanges.activeSummary.totalFiles > 0
                        ? `集中查看本群 ${groupChanges.activeSummary.totalFiles} 个待应用修改文件（+${groupChanges.activeSummary.totalAdditions} -${groupChanges.activeSummary.totalDeletions}）`
                        : "集中查看本群各 Bot 沙箱的修改文件与 Diff"
                    }
                    onClick={() => {
                      setGroupView("changes");
                      void groupChanges.refresh();
                    }}
                  >
                    <FileDiff size={11} />
                    <span>变更</span>
                    {groupChanges.activeSummary.totalFiles > 0 && (
                      <span className="rounded-full bg-green-bg px-1.5 text-[10px] font-medium text-green">
                        {groupChanges.activeSummary.totalFiles}
                      </span>
                    )}
                  </button>
                </div>

                <button
                  type="button"
                  className={`${ICON_BTN} relative`}
                  aria-label="群规范 (GROUP_SOUL.md)"
                  title="编辑群级共享规范（GROUP_SOUL.md），对群内全部 Bot 生效"
                  disabled={disabled}
                  onClick={() => setSoulDialogOpen(true)}
                >
                  <BookText size={15} />
                  {Boolean(active.groupSoul?.trim()) && (
                    <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
                  )}
                </button>
                {soulDialogOpen && (
                  <GroupSoulDialog
                    key={active.id}
                    groupId={active.id}
                    groupName={active.name}
                    initialContent={active.groupSoul ?? ""}
                    onSave={collab.saveGroupSoul}
                    onClose={() => setSoulDialogOpen(false)}
                  />
                )}

                <button type="button" className={ICON_BTN} aria-label="群交接" title="群交接" disabled={disabled}
                  onClick={() => setHandoff({ groupId: active.id })}><FileText size={15} /></button>
                {handoff?.groupId === active.id && <GroupHandoffDialog key={active.id} groupId={active.id} bots={botOf}
                  messages={messages} initial={handoff.initial} onClose={() => setHandoff(undefined)} />}

                {groupWorkers.length > 0 && (
                  <div className="relative shrink-0" ref={workersMenuRef}>
                    <button
                      type="button"
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line/65 bg-surface px-2.5 text-[11.5px] whitespace-nowrap text-fg-muted transition-colors hover:border-line-strong hover:bg-hover/60 hover:text-fg"
                      onClick={() => setWorkersOpen((v) => !v)}
                      title="查看各 Bot 的独立沙箱运行过程与代码变更"
                    >
                      {activeWorkers.length > 0 ? (
                        <span className="h-1.5 w-1.5 rounded-full bg-blue" aria-hidden />
                      ) : (
                        <Cpu size={12} />
                      )}
                      <span>{activeWorkers.length > 0 ? `沙箱 ${activeWorkers.length}` : `沙箱 ${groupWorkers.length}`}</span>
                      <ChevronDown size={11} className="text-fg-faint" />
                    </button>
                    {workersOpen && (
                      <div className="absolute top-full right-0 z-30 mt-1.5 w-[280px] oc-popover rounded-2xl p-1.5">
                        <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-medium text-fg-faint">
                          <span>Bot 独立沙箱（点击查看过程与变更）</span>
                          <span>{groupWorkers.length} 个</span>
                        </div>
                        <div className="max-h-[240px] overflow-y-auto">
                          {groupWorkers.map((w) => {
                            const bot = w.botId ? botOf.get(w.botId) : undefined;
                            const selected =
                              (inspectedBot?.workerId ? inspectedBot.workerId === w.id : false) ||
                              w.id === collab.openWorkerId;
                            return (
                              <button
                                type="button"
                                key={w.id}
                                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                                  selected ? "bg-amber-bg text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                                }`}
                                onClick={() => {
                                  setWorkersOpen(false);
                                  if (w.botId && bot) {
                                    inspectBot(w.botId, { workerId: w.id });
                                  } else {
                                    setInspectedBot(null);
                                    void collab.openWorker(w.id);
                                  }
                                }}
                              >
                                <BotAvatar avatar={bot?.avatar} size="sm" state={botVisualStateFromRuntime(w.state)} />
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-medium text-fg">{bot?.name ?? w.id}</div>
                                  <div className="truncate text-[10px] text-fg-faint">
                                    第 {w.round} 轮 · {w.branchName || w.id}
                                  </div>
                                </div>
                                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${WORKER_STATE_DOT[w.state]}`} />
                                <span className="shrink-0 text-[10.5px] text-fg-faint">{WORKER_STATE_LABEL[w.state]}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-line/65 bg-surface px-2 text-[11.5px] font-medium whitespace-nowrap text-fg-muted transition-colors hover:border-line-strong hover:bg-hover/60 hover:text-fg"
                  onClick={() => setMembersOpen(true)}
                  title="管理群成员"
                >
                  <UserPlus size={12} />
                  <span>{active.memberIds.length}</span>
                </button>
                <button
                  type="button"
                  className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-red"
                  title="删除群聊（不删除机器人与任务）"
                  onClick={() => {
                    if (!window.confirm(`确定删除群聊「${active.name}」吗？群消息、群交接和群内单聊会删除，Bot 与历史任务会保留。`)) return;
                    const deletingId = active.id;
                    void collab.deleteGroup(deletingId)
                      .then(() => setActiveId((current) => current === deletingId ? null : current))
                      .catch((error) => setSendError(error instanceof Error ? error.message : String(error)));
                  }}
                >
                  <Trash2 size={13} />
                </button>
                {toolbar}
              </div>

              {groupView === "messages" && (
                <>
                  <GroupTeamOverview key={active.id} rows={teamRows} selectedBotId={focusedBot?.id}
                    onOpen={(botId, workerId) => inspectBot(botId, { workerId })} />
                  {groupChanges.activeSummary.totalFiles > 0 && (
                    <div className="flex items-center gap-2 border-b border-line/50 bg-subtle/35 px-4 py-1.5 text-[11.5px]">
                      <FileDiff size={13} className="shrink-0 text-green" />
                      <span className="font-medium text-fg">
                        本群待应用变更：{groupChanges.activeSummary.totalFiles} 个文件
                      </span>
                      <span className="font-code text-[11px]">
                        <span className="text-green">+{groupChanges.activeSummary.totalAdditions}</span>{" "}
                        <span className="text-red">-{groupChanges.activeSummary.totalDeletions}</span>
                      </span>
                      <span className="hidden truncate text-fg-faint sm:inline">
                        · {groupChanges.activeSummary.files.slice(0, 3).map((f) => f.path.split("/").pop()).join("、")}
                        {groupChanges.activeSummary.files.length > 3 ? ` 等 ${groupChanges.activeSummary.files.length} 项` : ""}
                      </span>
                      {groupChanges.activeSummary.conflictFileCount > 0 && (
                        <span className="rounded-full bg-amber-bg px-1.5 py-px text-[10.5px] font-medium text-amber">
                          {groupChanges.activeSummary.conflictFileCount} 处同文件冲突
                        </span>
                      )}
                      <button
                        type="button"
                        className="ml-auto shrink-0 rounded-full bg-surface px-2.5 py-0.5 text-[11px] font-medium text-fg ring-1 ring-line transition-colors hover:bg-hover hover:ring-line-strong"
                        onClick={() => {
                          setGroupView("changes");
                          void groupChanges.refresh();
                        }}
                      >
                        集中审阅 Diff →
                      </button>
                    </div>
                  )}
                </>
              )}

              {/* 消息流 / 协作可视化视图 / 任务板 / 集中变更文件 */}
              {groupView === "changes" ? (
                <GroupChangesPanel
                  snapshots={groupChanges.snapshots}
                  loading={groupChanges.loading}
                  bots={botOf}
                  disabled={disabled}
                  onRefresh={groupChanges.refresh}
                  onInspectSandbox={(botId, workerId) => inspectBot(botId, { workerId })}
                  onOpenTask={onOpenTask}
                  onRefreshWorkers={() => collab.refreshWorkers(active.id)}
                />
              ) : groupView === "visual" ? (
                <GroupVisualBoard
                  group={active}
                  bots={collab.bots}
                  statuses={statuses}
                  workers={collab.workers}
                  messages={messages}
                  openWorkerId={collab.openWorkerId}
                  onOpenWorker={(workerId) => {
                    const worker = groupWorkers.find((item) => item.id === workerId);
                    if (worker?.botId) inspectBot(worker.botId, { workerId });
                    else void collab.openWorker(workerId);
                  }}
                  onOpenTask={onOpenTask}
                />
              ) : groupView === "board" ? (
                <GroupBoardPanel
                  key={active.id}
                  tasks={boardTasks}
                  bots={activeBots}
                  disabled={disabled}
                  onCreate={async (tasks) => {
                    await collab.createBoardTasks(active.id, tasks);
                  }}
                  onCancel={async (boardTaskId) => {
                    await collab.cancelBoardTask(active.id, boardTaskId);
                  }}
                  onDelete={async (boardTaskId) => {
                    await collab.deleteBoardTask(active.id, boardTaskId);
                  }}
                  onReview={async (boardTaskId, decision, note) => {
                    await collab.reviewBoardTask(active.id, boardTaskId, decision, note);
                  }}
                  dockOpen={dockOpen}
                  onDispatch={async () => {
                    const content = "请从群任务板认领一条与你职责最匹配的任务，执行并在群里汇报进展。";
                    const key = JSON.stringify([content, "board"]);
                    const pending = pendingGroupSends.current.get(active.id);
                    const requestId = pending?.key === key ? pending.requestId : globalThis.crypto.randomUUID();
                    pendingGroupSends.current.set(active.id, { key, requestId });
                    setSendNotice(null);
                    setSendError(null);
                    try {
                      const result = await collab.sendGroupMessage(active.id, content, { mode: "board", requestId });
                      pendingGroupSends.current.delete(active.id);
                      if (shownGroupRef.current === active.id && result.dispatchUnknown) {
                        setSendNotice("消息已保存，但认领派发结果未确认。请核对任务板；系统未重复派发。");
                      }
                      void collab.refreshWorkers().catch(() => undefined);
                    } catch (err) {
                      const message = err instanceof Error ? err.message : String(err);
                      if (!isUnconfirmedGroupSendError(message)) {
                        pendingGroupSends.current.delete(active.id);
                        throw err;
                      }
                      if (shownGroupRef.current === active.id) {
                        setSendNotice("尚未收到认领回执。请核对任务板；再次点击会沿用同一次派发请求。");
                      }
                      void collab.openGroup(active.id).catch(() => undefined);
                    }
                  }}
                  onOpenTask={onOpenTask}
                />
              ) : (
                <div className="relative flex min-h-0 flex-1 flex-col">
                <div className={`${chatScrollColumn(dockOpen)} flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-5 pb-3`} ref={scrollRef}>
                  {visibleMessages.length === 0 && (
                    <div className="m-auto flex flex-col items-center gap-2.5 text-center text-fg-faint">
                      <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-active text-fg-muted">
                        <Bot size={24} />
                      </span>
                      <h3 className="m-0 text-base font-semibold text-fg">群聊已就绪</h3>
                      <p className="m-0 max-w-[420px] text-[12px] leading-[1.7]">
                        直接说需求即可：成员先讨论，形成结论后自动派活（可多人并行，每人独立工作树）。输入 <code className="rounded bg-active px-1">@</code> 指定成员，或开启「立即开工」跳过讨论。
                      </p>
                    </div>
                  )}
                  {visibleMessages.map(renderMessage)}
                  {streamingList
                    .filter((item) => !discussion.hiddenStreamIds.has(item.streamId))
                    .map((item) => (
                      <GroupStreamingMessageCard
                        key={item.streamId}
                        item={item}
                        bot={botOf.get(item.botId)}
                        onInspectBot={() => inspectBot(item.botId)}
                      />
                    ))}
                  {runningBots.length > 0 && streamingList.length === 0 && !hasActiveBatch && (
                    <div className="flex w-full flex-wrap items-center gap-1.5 px-1 py-1 text-xs text-fg-faint">
                      <Loader2 size={12} className="shrink-0 animate-spin text-green" />
                      {runningBots.map((b) => (
                        <span key={b.id} className="inline-flex items-center gap-1">
                          <BotAvatar avatar={b.avatar} size="xs" state="working" />
                          <span>{b.name}</span>
                        </span>
                      ))}
                      <span>正在处理请求…</span>
                    </div>
                  )}
                </div>
                  <ComputerUseMiniWindow key={active.id} tasks={[
                    ...statuses.flatMap(row => row.taskId ?
                      [{ id: row.taskId, status: row.status, label: botOf.get(row.botId)?.name }] : []),
                    ...groupWorkers.flatMap(worker => worker.taskId && worker.botId && worker.state !== "released" ?
                      [{ id: worker.taskId, status: worker.state, label: botOf.get(worker.botId)?.name }] : [])
                  ]} />
                  <JumpToLatestButton
                    visible={jump.visible}
                    unread={jump.unread}
                    onClick={() => jump.jumpToLatest()}
                  />
                </div>
              )}

              {sendError && (
                <div role="alert" className={`mx-auto mb-1 w-[calc(100%-40px)] rounded-xl bg-red-bg px-3.5 py-2 text-[12px] text-red ${chatColumnMax(dockOpen)}`}>
                  {sendError}
                </div>
              )}

              {sendNotice && (
                <div role="status" className={`mx-auto mb-1 flex w-[calc(100%-40px)] items-start gap-2 rounded-xl bg-amber-bg px-3.5 py-2 text-[12px] text-amber ${chatColumnMax(dockOpen)}`}>
                  <span className="min-w-0 flex-1">{sendNotice}</span>
                  <button type="button" className="shrink-0 rounded px-1 font-medium hover:bg-active"
                    onClick={() => {
                      void collab.openGroup(active.id).catch(() => {
                        if (shownGroupRef.current === active.id) setSendError("暂时无法刷新群聊，请检查本机引擎连接。");
                      });
                      void collab.refreshWorkers().catch(() => undefined);
                    }}>
                    刷新记录
                  </button>
                  <button type="button" aria-label="关闭派发提示" onClick={() => setSendNotice(null)}>
                    <X size={13} />
                  </button>
                </div>
              )}

              {groupView === "messages" && (
                <div className={`mx-auto w-[calc(100%-40px)] ${chatColumnMax(dockOpen)}`}>
                  {pendingPlanOptions && dismissedPlanMsgId !== pendingPlanOptions.messageId && (
                    <GroupPlanOptionsCard
                      key={pendingPlanOptions.messageId}
                      pending={pendingPlanOptions}
                      authorName={(pendingPlanOptions.botId ? botOf.get(pendingPlanOptions.botId)?.name : undefined) ?? "成员"}
                      members={dispatchMembers}
                      selectedTargets={dispatchTargets}
                      busy={sending}
                      disabled={disabled}
                      onDispatchOption={(option, targetBotIds, note) => void sendSelectedPlanOption(option, "task", note, targetBotIds)}
                      onReplyOption={(option, note) => void sendSelectedPlanOption(option, "chat", note, pendingPlanOptions.botId ? [pendingPlanOptions.botId] : undefined)}
                      onDismiss={() => setDismissedPlanMsgId(pendingPlanOptions.messageId)}
                    />
                  )}
                  <DecisionCard key={active.id} tasks={[
                    ...statuses.flatMap(row => row.taskId
                      ? [{ id: row.taskId, status: row.status, label: botOf.get(row.botId)?.name }] : []),
                    ...groupWorkers.flatMap(worker => worker.taskId && worker.botId && worker.state !== "released"
                      ? [{ id: worker.taskId, status: worker.state, label: botOf.get(worker.botId)?.name, round: worker.round }] : [])
                  ]} />
                </div>
              )}
              {/* 底部输入区：@ 自动补全浮层 + 引用回复条 + 双模式切换 */}
              <div hidden={groupView !== "messages"} className={`relative mx-auto mt-1 mb-4 w-[calc(100%-40px)] ${chatColumnMax(dockOpen)}`}>
                {/* @ 自动补全弹窗 */}
                {mentionQuery && mentionOptions.length > 0 && (
                  <div className="absolute right-0 bottom-full left-0 z-20 mb-1.5 max-h-[220px] overflow-y-auto oc-popover rounded-2xl p-1.5">
                    <div className="px-2 py-1 text-[10.5px] font-medium text-fg-faint">
                      选择要 @ 的成员（↑↓ 选择 · Enter/Tab 确认）
                    </div>
                    {mentionOptions.map((opt, idx) => (
                      <button
                        key={opt.id}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyMention(opt);
                        }}
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                          idx === mentionIdx ? "bg-active text-fg" : "text-fg-muted hover:bg-hover"
                        }`}
                      >
                        {opt.avatar === "__all__" ? (
                          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-subtle text-fg-muted">
                            <Users size={13} />
                          </span>
                        ) : (
                          <BotAvatar avatar={opt.avatar} size="sm" />
                        )}
                        <span className="font-medium text-fg">{opt.label}</span>
                        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-faint">{opt.desc}</span>
                      </button>
                    ))}
                  </div>
                )}

                {/* / 召唤本机 Skill 浮层 */}
                {skillTrigger && (
                  <SummonMenu
                    trigger="/"
                    query={skillTrigger.query}
                    skills={skillCandidates}
                    activeIndex={skillIdx}
                    onActiveIndexChange={setSkillIdx}
                    onSelectSkill={applySkill}
                    onRefreshSkills={onRefreshSkills}
                    onClose={() => setCursorPos(0)}
                  />
                )}

                <div className="rounded-2xl border border-line/80 bg-surface px-3.5 pt-3 pb-2.5 shadow-[0_2px_12px_rgba(15,23,42,0.04)] transition-colors focus-within:border-line-strong">
                  {turnSkills.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                      <TurnSkillBadges
                        skills={turnSkills}
                        onRemove={(id) => setTurnSkillIds((prev) => prev.filter((item) => item !== id))}
                      />
                    </div>
                  )}
                  {(targetsOpen || dispatchTargets.length > 0) && (
                    <GroupDispatchTargetBar
                      members={dispatchMembers}
                      selected={dispatchTargets}
                      mode={sendMode}
                      disabled={disabled || sending}
                      onToggle={(botId) =>
                        setDispatchTargets((prev) => toggleDispatchTarget(prev, botId, dispatchMembers))
                      }
                      onToggleAll={() =>
                        setDispatchTargets((prev) => toggleAllDispatchTargets(prev, dispatchMembers))
                      }
                    />
                  )}
                  {replyTo && (
                    <div className="mb-2 flex items-center gap-2 rounded-lg border-l-2 border-accent bg-subtle/70 px-2.5 py-1.5 text-[11.5px] text-fg-muted">
                      <Reply size={12} className="shrink-0 text-accent" />
                      <span className="shrink-0 font-medium text-fg">回复 {replyTo.author}：</span>
                      <span className="min-w-0 flex-1 truncate">{replyTo.snippet}</span>
                      <button type="button" className={ICON_BTN} onClick={() => setReplyTo(null)}>
                        <X size={12} />
                      </button>
                    </div>
                  )}

                  <PromptTextarea
                    fieldRef={textareaRef}
                    prediction={prefs.showSuggestedPrompts && sendMode === "chat" && !replyTo && !mentionQuery &&
                      !skillTrigger && !turnSkillIds.length && !streamingList.length && !activeWorkers.length &&
                      !statuses.some(row => ["running", "queued", "awaiting_approval", "waiting_input"].includes(row.status))
                        ? groupPrediction(active.id, messages.at(-1)) : null}
                    onAccept={(prompt) => { setText(prompt); setCursorPos(prompt.length); }}
                    rows={2}
                    className="max-h-[200px] w-full resize-none oc-field-inner px-1 py-0.5 text-[13px] leading-[1.6] text-fg placeholder:text-fg-faint disabled:opacity-50"
                    placeholder={
                      sendMode === "chat"
                        ? "说说你的想法或需求；讨论出结论后会自动派给合适的成员开工，输入 @ 可指定成员…"
                        : "描述要完成的任务；将跳过讨论，直接并行派给所选成员（未选时按 @ 或首位成员）…"
                    }
                    value={text}
                    disabled={disabled || sending}
                    onChange={(e) => {
                      setText(e.target.value);
                      setCursorPos(e.target.selectionStart ?? e.target.value.length);
                    }}
                    onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? text.length)}
                    onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? text.length)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                      if (mentionQuery && mentionOptions.length > 0) {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setMentionIdx((i) => (i + 1) % mentionOptions.length);
                          return;
                        }
                        if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setMentionIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
                          return;
                        }
                        if (e.key === "Enter" || e.key === "Tab") {
                          e.preventDefault();
                          applyMention(mentionOptions[mentionIdx] ?? mentionOptions[0]);
                          return;
                        }
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setCursorPos(0);
                          return;
                        }
                      }
                      if (skillTrigger && skillCandidates.length > 0) {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setSkillIdx((i) => (i + 1) % skillCandidates.length);
                          return;
                        }
                        if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setSkillIdx((i) => (i - 1 + skillCandidates.length) % skillCandidates.length);
                          return;
                        }
                        if (e.key === "Enter" || e.key === "Tab") {
                          e.preventDefault();
                          const picked = skillCandidates[skillIdx] ?? skillCandidates[0];
                          if (picked) applySkill(picked);
                          return;
                        }
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setCursorPos(0);
                          return;
                        }
                      } else if (skillTrigger && e.key === "Escape") {
                        e.preventDefault();
                        setCursorPos(0);
                        return;
                      }
                      if (shouldSendPrompt(e.nativeEvent, prefs.sendShortcut, text)) {
                        e.preventDefault();
                        void submit();
                      }
                    }}
                  />

                  <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-line/45 pt-2">
                    {permissions && (
                      <>
                        <ExecutionPermissions
                          {...permissions}
                          disabled={permissions.disabled || sending}
                          roots={active ? [active.projectPath] : []}
                          followUp={false}
                        />
                        <span className="mx-0.5 h-3.5 w-px bg-line/70" aria-hidden />
                      </>
                    )}
                    {/* 统一输入：默认「讨论 → 结论自动派活」；「立即开工」跳过讨论直接并行派活 */}
                    <button
                      type="button"
                      className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-colors ${
                        sendMode === "task"
                          ? "bg-fg text-surface"
                          : "text-fg-muted hover:bg-hover hover:text-fg"
                      }`}
                      title={sendMode === "task"
                        ? "立即开工已开启：跳过讨论，直接并行派给所选成员（每人独立工作树）"
                        : "默认先讨论，结论出来后自动派活；开启后跳过讨论直接开工"}
                      aria-pressed={sendMode === "task"}
                      onClick={() => setSendMode((mode) => (mode === "task" ? "chat" : "task"))}
                    >
                      <Zap size={12} />
                      <span>立即开工</span>
                    </button>
                    {sendMode === "chat" && (
                      <button
                        type="button"
                        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] whitespace-nowrap transition-colors ${
                          autoDispatchEnabled
                            ? "text-fg-muted hover:bg-hover hover:text-fg"
                            : "text-fg-faint hover:bg-hover hover:text-fg-muted"
                        }`}
                        title={autoDispatchEnabled
                          ? "自动派活已开启：讨论形成结论后自动派给合适成员并行开工（点击暂停）"
                          : "自动派活已暂停：仅进行讨论，不自动开工（点击开启）"}
                        aria-pressed={autoDispatchEnabled}
                        disabled={daemonSettings.saving}
                        onClick={toggleAutoDispatch}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${autoDispatchEnabled ? "bg-green" : "bg-fg-faint/45"}`} />
                        <span>自动派活</span>
                      </button>
                    )}
                    {dispatchMembers.filter((member) => member.enabled).length > 1 && (
                      <button
                        type="button"
                        className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] whitespace-nowrap transition-colors ${
                          targetsOpen || dispatchTargets.length > 0 ? "bg-subtle text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                        }`}
                        title="选择参与成员：讨论时只让所选成员回应，开工时并行派给所选成员"
                        aria-expanded={targetsOpen || dispatchTargets.length > 0}
                        onClick={() => {
                          if (targetsOpen || dispatchTargets.length > 0) {
                            setTargetsOpen(false);
                            setDispatchTargets([]);
                          } else setTargetsOpen(true);
                        }}
                      >
                        <Users size={12} />
                        <span>{dispatchTargets.length > 0 ? `成员 ${dispatchTargets.length}` : "成员"}</span>
                      </button>
                    )}

                    <div className="flex-1" />

                    {/* 极简 @ 召唤按钮（点击弹出成员选择，无横向滚动条） */}
                    <button
                      type="button"
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                      title="召唤指定 Bot（或直接输入 @）"
                      disabled={disabled || activeBots.length === 0}
                      onClick={() => {
                        const prefix = text && !/\s$/.test(text) ? `${text} @` : `${text}@`;
                        setText(prefix);
                        setCursorPos(prefix.length);
                        requestAnimationFrame(() => {
                          const el = textareaRef.current;
                          if (el) {
                            el.focus();
                            el.setSelectionRange(prefix.length, prefix.length);
                          }
                        });
                      }}
                    >
                      <AtSign size={13} />
                      <span className="hidden sm:inline">提及</span>
                    </button>

                    <button
                      type="button"
                      className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90 disabled:bg-active disabled:text-fg-faint"
                      disabled={!text.trim() || sending || disabled}
                      title={
                        sendMode === "chat" ? "发送（讨论后自动派活）" : "立即并行开工"
                      }
                      onClick={() => void submit()}
                    >
                      {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                    </button>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="m-auto flex flex-col items-center gap-2.5 text-center text-fg-faint">
              <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-active text-fg-muted">
                <Users size={26} />
              </span>
              <h3 className="m-0 text-base font-semibold text-fg">组建你的多 Bot 协作小分队</h3>
              <p className="m-0 max-w-[400px] text-xs leading-[1.7]">
                先创建不同角色的 Bot，再把它们拉进同一个群聊：既可以随时轻量讨论方案，也能一键派发独立 worktree 并行开工。
              </p>
              <button type="button" className={`${PRIMARY_BTN} mt-2`} onClick={() => setCreation({})}>
                <Plus size={14} /> 新建群聊
              </button>
            </div>
          )}
          </div>
        )}
        </div>
        {active && (focusedBot || openedPrivateBots.length > 0) && (
          <aside aria-label={focusedBot ? `${focusedBot.name} 工作区` : "Bot 工作区"}
            data-group-bot-workspace
            className={`oc-popover absolute z-[35] min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl ${
              workspaceVisible ? "flex" : "hidden"
            } ${workspaceExpanded ? "inset-2" : "bottom-2 right-2 top-[52px] w-[370px] max-w-[calc(100%-1rem)] @min-[850px]:static @min-[850px]:m-2 @min-[850px]:ml-0 @min-[850px]:shrink-0 @min-[850px]:border-0 @min-[850px]:shadow-none"}`}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
              event.stopPropagation();
              if (workspaceExpanded) setWorkspaceExpanded(false);
              else closeBotWorkspace();
            }}>
            {focusedBot && (
              <>
                <header className="flex shrink-0 items-center gap-2 bg-subtle/55 p-3">
                  <BotAvatar avatar={focusedBot.avatar} size="sm" state={botVisualStateFromRuntime(selectedStatus?.status ?? "idle")} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-semibold text-fg">{focusedBot.name} · 工作区</div>
                    <div className="truncate text-[11px] text-fg-muted">{selectedStatus?.label} · {selectedStatus?.worker?.branchName || baseName(active.projectPath)}</div>
                  </div>
                  <button type="button" className={ICON_BTN} aria-label={workspaceExpanded ? "还原 Bot 工作区" : "放大 Bot 工作区"}
                    aria-pressed={workspaceExpanded} title={workspaceExpanded ? "还原工作区" : "放大工作区"}
                    onClick={() => setWorkspaceExpanded((open) => !open)}>
                    {workspaceExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                  </button>
                  <button ref={workspaceCloseRef} type="button" className={ICON_BTN} aria-label="关闭 Bot 工作区"
                    title="关闭 Bot 工作区" onClick={closeBotWorkspace}><X size={16} /></button>
                </header>
                <div aria-label="工作区内容" role="group" className="flex shrink-0 items-center gap-1 px-3 py-2 text-xs">
                  <button type="button" aria-pressed={workspaceTab === "work"} onClick={() => setWorkspaceTab("work")}
                    className={`rounded-lg px-2.5 py-1.5 ${workspaceTab === "work" ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover"}`}>工作树与进度</button>
                  <button type="button" aria-pressed={workspaceTab === "chat"}
                    onClick={() => {
                      setOpenedPrivateBots((ids) => ids.includes(focusedBot.id) ? ids : [...ids, focusedBot.id]);
                      setWorkspaceTab("chat");
                    }}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 ${workspaceTab === "chat" ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover"}`}>
                    <MessageSquare size={12} aria-hidden /> 与 Bot 单聊
                  </button>
                </div>
                {workspaceTab === "work" && (
                  <BotSandboxDrawer
                    key={`${active.id}:${focusedBot.id}`}
                    embedded
                    bot={focusedBot}
                    collab={collab}
                    messages={messages}
                    streamingItem={streamingList.find((stream) => stream.botId === focusedBot.id)}
                    botWorkers={groupWorkers.filter((worker) => worker.botId === focusedBot.id)}
                    initialWorkerId={inspectedBot?.workerId ?? selectedStatus?.worker?.id}
                    focusedMessageId={inspectedBot?.messageId}
                    memberStatus={selectedStatus?.status}
                    onClose={closeBotWorkspace}
                    onOpenTask={onOpenTask}
                  />
                )}
              </>
            )}
            {activeBots.filter((bot) => openedPrivateBots.includes(bot.id)).map((bot) => (
              <div key={`${active.id}:${bot.id}`}
                className={focusedBot?.id === bot.id && workspaceTab === "chat" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
                <GroupBotPrivateChat groupId={active.id} bot={bot} disabled={disabled} />
              </div>
            ))}
          </aside>
        )}
      </div>

      {creation && (
        <GroupCreateDialog
          bots={collab.bots}
          initialBotId={creation.botId}
          projects={projects}
          onClose={() => setCreation(null)}
          onCreate={async ({ name, projectPath, memberIds }) => {
            const g = await collab.createGroup({ name, projectPath, isolation: "worktree", memberIds });
            setCreation(null);
            setMode("chat");
            setGroupView("messages");
            setSendMode("chat");
            setActiveId(g.id);
          }}
        />
      )}

      {membersOpen && active && (
        <GroupMembersDialog
          group={active}
          bots={collab.bots}
          statuses={statuses}
          onClose={() => setMembersOpen(false)}
          onAddMember={(botId) => collab.addMember(active.id, botId)}
          onRemoveMember={(botId) => collab.removeMember(active.id, botId)}
        />
      )}

      {!workspaceVisible && collab.openWorkerId ? (
        <WorkerDrawer
          collab={collab}
          workerId={collab.openWorkerId}
          onClose={collab.closeWorker}
          onOpenTask={onOpenTask}
        />
      ) : null}
    </div>
  );
}
