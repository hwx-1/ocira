import { loadGroupSelection, saveGroupSelection, resolveInitialGroupId } from "../lib/group-selection-memory";
import { loadGroupListCollapsed, saveGroupListCollapsed } from "../lib/group-view-prefs";
import {
  clearLastThreadForGroup,
  clearLastThreadIfMatches,
  getLastThreadId,
  resolveGroupThreadIdForEntry,
  saveLastThreadId,
  sortGroupThreads
} from "../lib/group-last-thread";
import {
  clearReadCursorForThread,
  clearReadCursorsForGroup,
  isGroupUnread,
  isThreadUnread,
  loadReadCursorMap,
  markThreadRead,
  pruneDeletedThreadCursors,
  type ThreadLiveStats
} from "../lib/group-unread";
import type { GroupSearchHit } from "../lib/group-search";
import { useConfirmAction } from "./ConfirmAction";
import { useGroupModelName } from "./group/GroupModelNames";
import "../styles/group-chat.css";
import "../styles/group-work.css";
import { DropdownMenu } from "radix-ui";
import { GroupNavigation, type GroupView } from "./group/GroupNavigation";
import { GroupAvatar } from "./group/GroupAvatar";
import { GroupInfoPanel } from "./group/GroupInfoPanel";
import { GroupThreadSwitcher, type ThreadStatusBadge } from "./group/GroupThreadSwitcher";
import { GroupComposerActions } from "./group/GroupComposerActions";
import { GroupAttachmentQueue } from "./group/GroupAttachmentQueue";
import { PromptTextarea } from "./PromptTextarea";
import { daemonRpc } from "../lib/daemon-rpc";
import { seedAttachmentPreviews } from "../lib/attachment-cache";
import {
  GROUP_IMAGE_ACCEPT,
  GROUP_IMAGE_MAX_COUNT,
  enqueueGroupImageFiles,
  extractClipboardImageFiles,
  getGroupComposerSubmitState,
  patchGroupImageItem,
  readImageFileAsDataUrl,
  removeGroupImageItem,
  type GroupImageQueueItem
} from "../lib/group-image-queue";
import { groupPrediction } from "../lib/prompt-prediction";
import { groupAnswer, groupPlanDisplay } from "../lib/group-presentation";
import { DecisionCard } from "./visual/DecisionCard";
import { isDockApproval } from "../lib/decision-queue";
import { ComputerApproval, ComputerUseMiniWindow, ComputerUseRecap, formatActionLabel } from "./visual/ComputerUseMiniWindow";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  BookText,
  Check,
  Cpu,
  FileDiff,
  FileText,
  GitBranch,
  Kanban,
  Loader2,
  MessageSquare,
  MessageSquareText,
  Maximize2,
  Minimize2,
  Monitor,
  PanelLeftOpen,
  Pencil,
  Plus,
  Reply,
  Trash2,
  Users,
  X,
  FolderGit2,
  Ellipsis
} from "lucide-react";
import { defaultGroupThreadId, resolveAutoGroupMode, type AttachmentInfo, type GroupPlanOption, type LocalSkillView } from "@myagent/protocol-sdk";
import type { CollabApi, GroupChatStreamItem } from "../hooks/useCollab";
import { clearDraft, loadDraft, saveDraft } from "../lib/draft-store";
import { usePrefs } from "../hooks/usePrefs";
import { shouldSendPrompt } from "../lib/shortcuts";
import { detectSummonTrigger, rankSummonSkills, resolveInlineSummons, stripSummonTrigger } from "../lib/summon-invocation";
import { buildBatchItems, cleanGroupSummary, type GroupBatchDispatch } from "../lib/group-batch";
import { useStore } from "zustand";
import { useGroupReply, type GroupStreamStore } from "../lib/group-stream-store";
import { buildDiscussionGroups, discussionTimeline, groupTaskOrigin, findDiscussionTurn, type DiscussionFocus } from "../lib/group-discussion";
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
import { useGroupScroll } from "../hooks/useGroupScroll";
import { useElementWidth } from "../hooks/useElementWidth";
import { layoutGroupMessages, messageTimeLabel } from "../lib/group-message-layout";
import { SummonMenu, TurnSkillBadges } from "./SummonMenu";
import { JumpToLatestButton } from "./thread/JumpToLatestButton";
import { GroupDiscussionDetail } from "./group/GroupDiscussionDetail";
import { CopyButton, Markdown } from "./thread/Markdown";
import { GeneratedAssetCards } from "./thread/GeneratedAssetCards";
import { parseGeneratedAssets } from "../lib/generated-assets";
import { GroupReplyProcess } from "./group/GroupReplyProcess";
import { GroupBotPrivateChat } from "./group/GroupBotPrivateChat";
import { GroupChangesPanel } from "./group/GroupChangesPanel";
import { ChangesWorkspace } from "./changes/ChangesWorkspace";
import { useRepoChanges } from "../lib/useRepoChanges";
import { GroupCollabMessageCard } from "./group/GroupCollabMessageCard";
import { GroupGateCard } from "./group/GroupGateCard";
import { useGroupChanges } from "../hooks/useGroupChanges";
import { GroupHandoffDialog } from "./group/GroupHandoffDialog";
import { GroupSoulDialog } from "./group/GroupSoulDialog";
import { runningThreadMembers, deriveTeamProgress } from "../lib/group-team-progress";
import { filterThreadBoardTasks, filterThreadStatuses, filterThreadWorkers, scopeGroupVisualWork } from "../lib/group-work";
import { ExecutionPermissions, type ConversationPermissions } from "./ExecutionPermissions";
import { useFileReviewScope, type SetFileReviewScope } from "../hooks/useFileReviewScope";
import { GroupBatchSplit } from "./group/GroupBatchSplit";
import { GroupTextMessage, type MessageActions } from "./group/GroupTextMessage";
import { GroupDispatchTargetBar } from "./group/GroupDispatchTargetBar";
import { GroupPlanOptionsCard } from "./group/GroupPlanOptionsCard";
import {
  GroupPlanCard,
  GroupProgressCard,
  GroupSteerNotice,
  isGroupPlanMessage,
  isGroupProgressMessage,
  isGroupSteerMessage
} from "./group/GroupPlanCard";
import { buildPlanOptionPrompt, buildReplyDispatchPrompt, findLatestPendingPlanOptions } from "../lib/group-plan-options";
import { BotSandboxDrawer } from "./BotSandboxDrawer";
import { WorkerDrawer } from "./WorkerDrawer";
import { RunsPanel } from "./RunsPanel";
import { GroupVisualBoard } from "./visual/GroupVisualBoard";
import { GroupBoardPanel } from "./GroupBoardPanel";
import { GroupCreateDialog, GroupMembersDialog, GroupProjectsDialog, resolveGroupProjectPaths } from "./GroupDialogs";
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
const EMPTY_MESSAGES: GroupMessageView[] = [];
const EMPTY_STREAMS: GroupChatStreamItem[] = [];
const EMPTY_IMAGE_QUEUE: GroupImageQueueItem[] = [];

const WORKER_STATE_LABEL: Record<WorkerState, string> = { ...STATE_LABEL, released: "已释放" };
const WORKER_STATE_DOT: Record<WorkerState, string> = { ...STATE_DOT, released: "bg-fg-faint" };

const ICON_BTN =
  "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const PRIMARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const SECONDARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-[12.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";

/** 群聊列表折叠状态：手动选择持久化；窗口变窄时自动收起，保证右侧分屏有足够宽度 */
const GROUP_LIST_AUTO_COLLAPSE_PX = 1120;
const GROUP_LAYOUT_KEY = "myagent.desktop.groupLayout";

interface GroupChatViewProps {
  collab: CollabApi;
  skills?: LocalSkillView[];
  onRefreshSkills?: () => void;
  request?: { id: string; taskId?: string; quoteResult?: boolean };
  onRequestHandled?: () => void;
  creation: { botId?: string; projectPath?: string } | null;
  setCreation: (options: { botId?: string; projectPath?: string } | null) => void;
  projects: ProjectInfo[];
  onAddProject?: (path: string, name?: string) => Promise<ProjectInfo>;
  approvals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  accountKey?: string | null;
  initialGroupId?: string | null;
  onOpenTask: (taskId: string) => void;
  onOpenGitCenter?: () => void;
  disabled: boolean;
  /** 右侧工具/变更面板展开时收窄，与对话、任务详情保持同一栏宽 */
  dockOpen?: boolean;
  toolbar?: React.ReactNode;
  onGroupNameChange?: (name: string) => void;
  onProjectPathChange?: (path: string | null) => void;
  onFileReviewScope?: SetFileReviewScope;
  permissions?: ConversationPermissions;
}

interface MentionOption {
  id: string;
  label: string;
  insert: string;
  avatar: string;
  desc: string;
}

/** Scrolling changes only the jump button. The history elements remain the
 * same children while the reader moves in or out of follow mode. */
function GroupTimeline({ groupId, threadId, count, dockOpen, jumpRef, timelineRef, children }: {
  groupId: string;
  threadId?: string | null;
  count: number;
  dockOpen?: boolean;
  jumpRef: React.RefObject<(() => void) | null>;
  timelineRef?: React.RefObject<HTMLDivElement | null>;
  children: React.ReactNode;
}) {
  const scrollKey = threadId ? `group-chat:${groupId}:${threadId}` : `group-chat:${groupId}`;
  const jump = useGroupScroll(true, scrollKey, count);
  React.useImperativeHandle(jumpRef, () => jump.jumpToLatest, [jump.jumpToLatest]);
  return <>
    <div
      className={`${chatScrollColumn(dockOpen)} min-h-0 flex-1 overflow-y-auto px-5`}
      ref={(node) => {
        jump.ref.current = node;
        if (timelineRef) timelineRef.current = node;
      }}
    >
      <div ref={jump.bodyRef} className="gc-history flex min-h-full flex-col gap-5 pt-5 pb-3 [&>*]:shrink-0">
        {children}
      </div>
    </div>
    <JumpToLatestButton visible={jump.visible} unread={jump.unread} onClick={jump.jumpToLatest} />
  </>;
}

function GroupStreamingMessageCard({
  groupId, store, item: initial,
  bot,
  onInspectBot
}: {
  groupId: string;
  store: GroupStreamStore;
  item: GroupChatStreamItem;
  bot?: BotInfo;
  onInspectBot?: () => void;
}) {
  const modelName = useGroupModelName();
  const item = useGroupReply(store, groupId, initial.streamId) ?? initial;
  const shown = /REVIEW:/i.test(item.content) ? groupAnswer(item.content).body : hideDispatchBlocks(item.content);
  return (
    <div className="gc-bot-message group flex w-full items-start gap-3">
      <button
        type="button"
        className="mt-0.5 shrink-0 rounded-lg transition-transform hover:scale-105"
        title="查看本轮群聊讨论"
        onClick={onInspectBot}
      >
        <BotAvatar avatar={bot?.avatar} size="lg" state="working" />
      </button>
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="text-xs font-semibold text-fg hover:text-accent hover:underline"
            title="查看本轮群聊讨论"
            onClick={onInspectBot}
          >
            {bot?.name ?? "机器人"}
          </button>
          {item.modelId && (
            <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
              {modelName(item.modelId)}
            </span>
          )}
        </div>
        <GroupReplyProcess live={item} />
        {shown && (
          <div className="pt-0.5">
            <Markdown
              text={shown} streaming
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
export function GroupChatView({ collab, accountKey, initialGroupId, request, onRequestHandled, skills = [], onRefreshSkills, creation, setCreation, projects, onAddProject, approvals, approvalBusy, onResolve, onOpenTask, onOpenGitCenter, disabled, dockOpen, toolbar, onGroupNameChange, onProjectPathChange, onFileReviewScope, permissions: permissionsFor }: GroupChatViewProps) {
  const { prefs } = usePrefs();
  const daemonSettings = useDaemonSettings(!disabled);
  const autoDispatchEnabled = daemonSettings.settings?.execution.groupChatAutoDispatch ?? true;
  const toggleAutoDispatch = () => {
    const next = !autoDispatchEnabled;
    void daemonSettings.update({ execution: { groupChatAutoDispatch: next } }).catch((err) => {
      setSendError(err instanceof Error ? err.message : String(err));
    });
  };
  const [activeId, setActiveId] = useState<string | null>(() => collab.groups.find(g => g.id === initialGroupId)?.id ?? null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const lastThreadByGroupRef = useRef<Record<string, string>>({});
  const selfDeletedThreadsRef = useRef<Set<string>>(new Set());
  const knownThreadIdsByGroupRef = useRef<Record<string, Set<string>>>({});
  const groupOpenedAtRef = useRef<number>(Date.now());
  const [readCursors, setReadCursors] = useState(() => loadReadCursorMap(accountKey));
  const [creatingThread, setCreatingThread] = useState(false);
  const creatingThreadRef = useRef(false);
  const [threadLoadState, setThreadLoadState] = useState<{ threadId: string; status: "loading" | "error"; error?: string } | null>(null);
  const [pendingLocateMessage, setPendingLocateMessage] = useState<{ groupId: string; threadId: string; messageId: number } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<number | null>(null);
  const [infoPanelOpen, setInfoPanelOpen] = useState(false);
  const [infoPanelRenaming, setInfoPanelRenaming] = useState(false);
  const infoReturnFocusRef = useRef<HTMLElement | null>(null);
  const openListTriggerRef = useRef<HTMLButtonElement>(null);
  const navSearchInputRef = useRef<HTMLInputElement>(null);
  const threadSwitcherTriggerRef = useRef<HTMLButtonElement>(null);
  const groupInfoTriggerRef = useRef<HTMLButtonElement>(null);
  const moreMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"chat" | "runs">("chat");
  const [desktopLayout, setDesktopLayout] = useState(() => {
    try {
      const saved = localStorage.getItem(GROUP_LAYOUT_KEY);
      return saved === null ? window.innerWidth >= 1180 : saved === "desktop";
    }
    catch { return false; }
  });
  const [workFocus, setWorkFocus] = useState<{ groupId: string; botId?: string; boardId?: string }>();
  const [groupView, setGroupView] = useState<GroupView>("messages");
  // 统一输入区：默认讨论，讨论结论由 daemon 自动派活；「立即开工」开关可跳过讨论直接并行派活。
  const [sendMode, setSendMode] = useState<"chat" | "task">("chat");
  /** 一次性多选的成员（讨论与开工都生效）；空 = 沿用 @ 或默认路由 */
  const [dispatchTargets, setDispatchTargets] = useState<string[]>([]);
  const [targetsOpen, setTargetsOpen] = useState(false);
  const [dismissedPlanMsgId, setDismissedPlanMsgId] = useState<number | null>(null);
  const [showProgress, setShowProgress] = useState(true);
  const decisionRef = useRef<HTMLDivElement>(null);
  const [expandPlan, setExpandPlan] = useState(0);
  const [workersOpen, setWorkersOpen] = useState(false);
  const [inspectedBot, setInspectedBot] = useState<{ botId: string; workerId?: string | null; focus?: DiscussionFocus } | null>(null);
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<"work" | "chat" | "discussion">("work");
  const [openedPrivateBots, setOpenedPrivateBots] = useState<string[]>([]);
  const workspaceCloseRef = useRef<HTMLButtonElement>(null);
  const workspaceReturnFocus = useRef<HTMLElement | null>(null);
  const [handoff, setHandoff] = useState<{ groupId: string; initial?: GroupMessageView }>();
  const [soulDialogOpen, setSoulDialogOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [projectsEditOpen, setProjectsEditOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<{ id: number; author: string; snippet: string } | null>(null);
  const [listCollapsedPreference, setListCollapsed] = useState<boolean>(() => {
    const saved = loadGroupListCollapsed(accountKey);
    if (typeof window !== "undefined" && window.innerWidth < GROUP_LIST_AUTO_COLLAPSE_PX) return true;
    return saved ?? false;
  });
  // Narrow group container (<900px) or split dock <=700px uses an overlay sidebar with a single header entry (GC-V06).
  const groupRoot = useRef<HTMLDivElement>(null);
  const groupWidth = useElementWidth(groupRoot);
  const narrowGroup = groupWidth > 0 && groupWidth < 900;
  const dockOverlay = !!dockOpen && groupWidth <= 700;
  const overlayMode = narrowGroup || dockOverlay;
  const [overlayListOpen, setOverlayListOpen] = useState(false);
  const [workListPreference, setWorkListPreference] = useState<boolean | null>(() => loadGroupListCollapsed(accountKey));
  const readingWork = mode === "chat" && groupView !== "messages";
  const listCollapsed = overlayMode ? !overlayListOpen :
    listCollapsedPreference || (readingWork && workListPreference == null);
  useEffect(() => { if (!overlayMode) setOverlayListOpen(false); }, [overlayMode]);
  const dismissGroupList = (focusThreadTitle = false) => {
    if (overlayMode) {
      setOverlayListOpen(false);
      if (focusThreadTitle) {
        requestAnimationFrame(() => threadSwitcherTriggerRef.current?.focus({ preventScroll: true }));
      }
    } else if (window.innerWidth < GROUP_LIST_AUTO_COLLAPSE_PX) {
      setListCollapsed(true);
    }
  };

  useEffect(() => {
    setReadCursors(loadReadCursorMap(accountKey));
  }, [accountKey]);

  const confirmAction = useConfirmAction(activeId);
  const active = collab.groups.find((g) => g.id === activeId) ?? null;
  const activeThreads = useMemo(() => {
    if (!activeId) return [];
    const fromStore = collab.threads[activeId];
    if (fromStore && fromStore.length > 0) return sortGroupThreads(fromStore);
    if (active?.threads && active.threads.length > 0) return sortGroupThreads(active.threads);
    if (!active) return [];
    return [{
      id: active.defaultThreadId ?? defaultGroupThreadId(active.id),
      groupId: active.id,
      title: "主对话",
      isDefault: true,
      messageCount: 0,
      createdAt: active.createdAt,
      updatedAt: active.updatedAt
    }];
  }, [activeId, collab.threads, active]);
  const activeThread = useMemo(() => {
    if (!activeThreads.length) return null;
    if (activeThreadId) {
      const exact = activeThreads.find((t) => t.id === activeThreadId);
      if (exact) return exact;
    }
    const remembered = activeId ? (lastThreadByGroupRef.current[activeId] ?? getLastThreadId(activeId, accountKey)) : undefined;
    const resolvedId = resolveGroupThreadIdForEntry(activeThreads, remembered, active?.defaultThreadId);
    return (resolvedId ? activeThreads.find((t) => t.id === resolvedId) : null) ?? activeThreads[0] ?? null;
  }, [activeThreads, activeThreadId, activeId, accountKey, active?.defaultThreadId]);
  const resolvedThreadId = activeThread?.id ?? (activeId ? active?.defaultThreadId ?? defaultGroupThreadId(activeId) : null);

  const groupDraftKey = activeId && resolvedThreadId ? `group:${activeId}:${resolvedThreadId}` : "group:none";
  const shownGroupRef = useRef(activeId);
  shownGroupRef.current = activeId;
  const shownThreadRef = useRef(resolvedThreadId);
  shownThreadRef.current = resolvedThreadId;
  const [text, setTextState] = useState(() => loadDraft("group:none"));
  const autoMode = useMemo(
    () => resolveAutoGroupMode(sendMode, text, { autoDispatch: autoDispatchEnabled }),
    [sendMode, text, autoDispatchEnabled]
  );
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
  const [stoppingPlan, setStoppingPlan] = useState(false);
  const sendingRef = useRef(false);
  const pendingGroupSends = useRef(new Map<string, { key: string; requestId: string }>());
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendNotice, setSendNotice] = useState<string | null>(null);
  const [imageDrafts, setImageDrafts] = useState<Record<string, GroupImageQueueItem[]>>({});
  const imageDraftsRef = useRef(imageDrafts);
  imageDraftsRef.current = imageDrafts;
  const [imageNotices, setImageNotices] = useState<Record<string, string>>({});
  const [composerDragOver, setComposerDragOver] = useState(false);
  const removedImageIdsRef = useRef<Set<string>>(new Set());

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const workersMenuRef = useRef<HTMLDivElement>(null);

  const imageQueue = imageDrafts[groupDraftKey] ?? EMPTY_IMAGE_QUEUE;
  const imageNotice = imageNotices[groupDraftKey] || null;
  const submitState = useMemo(
    () => getGroupComposerSubmitState({ text, queue: imageQueue, disabled, busy: sending || stoppingPlan }),
    [text, imageQueue, disabled, sending, stoppingPlan]
  );

  const updateImageQueue = React.useCallback(
    (draftKey: string, updater: (prev: GroupImageQueueItem[]) => GroupImageQueueItem[]) => {
      setImageDrafts((prev) => {
        const current = prev[draftKey] ?? EMPTY_IMAGE_QUEUE;
        const next = updater(current);
        if (next === current) return prev;
        if (next.length === 0) {
          if (!(draftKey in prev)) return prev;
          const rest = { ...prev };
          delete rest[draftKey];
          return rest;
        }
        return { ...prev, [draftKey]: next };
      });
    },
    []
  );

  const uploadImageQueueItem = React.useCallback(
    async (draftKey: string, item: GroupImageQueueItem) => {
      if (removedImageIdsRef.current.has(item.localId)) return;
      try {
        let dataURL = item.previewUrl;
        if (!dataURL) {
          if (!item.file) throw new Error("原图片已失效，请重新选择或粘贴");
          updateImageQueue(draftKey, (prev) =>
            patchGroupImageItem(prev, item.localId, { status: "reading", progress: 10, error: undefined })
          );
          dataURL = await readImageFileAsDataUrl(item.file, item.mimeType, (pct) => {
            if (removedImageIdsRef.current.has(item.localId)) return;
            updateImageQueue(draftKey, (prev) =>
              patchGroupImageItem(prev, item.localId, { status: "reading", progress: pct })
            );
          });
          if (removedImageIdsRef.current.has(item.localId)) return;
          updateImageQueue(draftKey, (prev) =>
            patchGroupImageItem(prev, item.localId, { previewUrl: dataURL, status: "uploading", progress: 60 })
          );
        } else {
          updateImageQueue(draftKey, (prev) =>
            patchGroupImageItem(prev, item.localId, { status: "uploading", progress: 60, error: undefined })
          );
        }

        const info = await daemonRpc.request<AttachmentInfo>("attachment.upload", {
          name: item.name,
          mimeType: item.mimeType,
          data: dataURL
        });
        if (removedImageIdsRef.current.has(item.localId)) return;
        seedAttachmentPreviews([{ ...info, kind: "image", dataUrl: dataURL }]);
        updateImageQueue(draftKey, (prev) =>
          patchGroupImageItem(prev, item.localId, {
            status: "uploaded",
            progress: 100,
            attachment: info,
            previewUrl: dataURL,
            error: undefined
          })
        );
      } catch (err) {
        if (removedImageIdsRef.current.has(item.localId)) return;
        const message = err instanceof Error ? err.message : String(err);
        updateImageQueue(draftKey, (prev) =>
          patchGroupImageItem(prev, item.localId, {
            status: "error",
            progress: 0,
            error: message || "图片上传失败"
          })
        );
      }
    },
    [updateImageQueue]
  );

  const appendImageFiles = React.useCallback(
    async (files: File[]) => {
      if (disabled || sendingRef.current || stoppingPlan || !activeId || files.length === 0) return;
      const targetKey = groupDraftKey;
      const current = imageDraftsRef.current[targetKey] ?? EMPTY_IMAGE_QUEUE;
      const { queue, added, errors } = enqueueGroupImageFiles(current, files);
      if (added.length > 0) {
        imageDraftsRef.current = { ...imageDraftsRef.current, [targetKey]: queue };
        updateImageQueue(targetKey, () => queue);
      }
      setImageNotices((prev) => {
        const message = errors.join(" ");
        if (!message) {
          if (!(targetKey in prev)) return prev;
          const rest = { ...prev };
          delete rest[targetKey];
          return rest;
        }
        return { ...prev, [targetKey]: message };
      });
      for (const item of added) {
        await uploadImageQueueItem(targetKey, item);
      }
    },
    [activeId, disabled, groupDraftKey, stoppingPlan, updateImageQueue, uploadImageQueueItem]
  );

  const removeImageFromQueue = React.useCallback(
    (localId: string) => {
      removedImageIdsRef.current.add(localId);
      const targetKey = groupDraftKey;
      updateImageQueue(targetKey, (prev) => removeGroupImageItem(prev, localId));
      setImageNotices((prev) => {
        if (!(targetKey in prev)) return prev;
        const rest = { ...prev };
        delete rest[targetKey];
        return rest;
      });
    },
    [groupDraftKey, updateImageQueue]
  );

  const retryImageInQueue = React.useCallback(
    (localId: string) => {
      if (disabled || sendingRef.current || stoppingPlan) return;
      const targetKey = groupDraftKey;
      const current = imageDraftsRef.current[targetKey] ?? EMPTY_IMAGE_QUEUE;
      const target = current.find((item) => item.localId === localId);
      if (!target || target.status !== "error") return;
      removedImageIdsRef.current.delete(localId);
      void uploadImageQueueItem(targetKey, target);
    },
    [disabled, groupDraftKey, stoppingPlan, uploadImageQueueItem]
  );

  const handleComposerPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedImages = extractClipboardImageFiles(event.clipboardData);
    if (pastedImages.length === 0) return;
    event.preventDefault();
    void appendImageFiles(pastedImages);
  };

  const activeProjectPaths = useMemo(
    () => (active ? resolveGroupProjectPaths(active) : []),
    [active]
  );
  useEffect(() => { setProjectsEditOpen(false); }, [active?.id]);
  useEffect(() => { onGroupNameChange?.(active?.name ?? ""); }, [active?.name, onGroupNameChange]);
  useEffect(() => { onProjectPathChange?.(active?.projectPath ?? null); }, [active?.projectPath, onProjectPathChange]);
  const allStreamMessages = useStore(collab.streams, state => state.messages);
  const allStreamRoster = useStore(collab.streams, state => state.roster);
  const storedMessages = (resolvedThreadId ? allStreamMessages[resolvedThreadId] : undefined) ?? EMPTY_MESSAGES;
  const messages = useMemo(() => storedMessages.filter(m => m.meta?.editState !== "superseded"), [storedMessages]);
  useEffect(() => {
    if (replyTo && storedMessages.some(m => m.id === replyTo.id &&
      (m.meta?.editedAt || m.meta?.editState === "recalled" || m.meta?.editState === "superseded") &&
      (!m.content || m.content.slice(0, 120) !== replyTo.snippet))) setReplyTo(null);
  }, [storedMessages, replyTo]);
  const streamingList = (resolvedThreadId ? allStreamRoster[resolvedThreadId] : undefined) ?? EMPTY_STREAMS;
  const groupTaskStreams = useStore(collab.streams, state => state.progress);
  const statuses = activeId ? collab.statuses[activeId] ?? [] : [];
  const boardTasks = activeId ? collab.boardTasks[activeId] ?? [] : [];
  const groupWorkers = useMemo(
    () => (activeId ? collab.workers.filter((w) => w.groupId === activeId) : []),
    [collab.workers, activeId]
  );
  const groupWorkersById = useMemo(() => new Map(groupWorkers.map((worker) => [worker.id, worker])), [groupWorkers]);
  const botOf = useMemo(() => new Map(collab.bots.map((b) => [b.id, b])), [collab.bots]);
  const groupChanges = useGroupChanges({
    groupId: active?.id ?? null,
    workers: groupWorkers,
    bots: botOf,
    enabled: !disabled && mode === "chat"
  });
  const [isolationBusy, setIsolationBusy] = useState(false);
  const [localChangesView, setLocalChangesView] = useState<"local" | "worktrees">("local");
  const localChangesSource = useMemo(
    () => (active?.isolation === "local" && active.projectPath ? { kind: "local" as const, cwd: active.projectPath } : null),
    [active?.isolation, active?.projectPath]
  );
  const localChanges = useRepoChanges(
    localChangesSource,
    !disabled && mode === "chat" && Boolean(localChangesSource),
    { listOnly: groupView !== "changes" }
  );
  const handleSwitchIsolation = async (next: "local" | "worktree") => {
    if (!active || disabled || isolationBusy || active.isolation === next) return;
    setIsolationBusy(true);
    setSendError(null);
    try {
      await collab.updateGroupIsolation(active.id, next);
      if (next === "local") setLocalChangesView("local");
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsolationBusy(false);
    }
  };
  const groupChangeCount = active?.isolation === "local"
    ? (localChanges.changes?.files.length ?? 0) || groupChanges.activeSummary.totalFiles
    : groupChanges.activeSummary.totalFiles;
  const approvalsById = useMemo(() => new Map(approvals.map(a => [a.approvalId, a])), [approvals]);
  const pendingApprovalTaskIds = useMemo(() => new Set(approvals.map((a) => a.taskId)), [approvals]);

  const activeBots = useMemo(
    () => (active ? active.memberIds.map((id) => botOf.get(id)).filter((b): b is BotInfo => Boolean(b)) : []),
    [active, botOf]
  );
  const coordinator = activeBots.find(bot => bot.id === active?.coordinatorBotId);
  const threadBoardTasks = useMemo(
    () => (activeId ? filterThreadBoardTasks(boardTasks, activeId, resolvedThreadId) : []),
    [boardTasks, activeId, resolvedThreadId]
  );
  const threadWorkers = useMemo(
    () => (activeId ? filterThreadWorkers(groupWorkers, activeId, resolvedThreadId) : []),
    [groupWorkers, activeId, resolvedThreadId]
  );
  const threadStatuses = useMemo(
    () => (activeId ? filterThreadStatuses(statuses, groupWorkers, activeId, resolvedThreadId) : []),
    [statuses, groupWorkers, activeId, resolvedThreadId]
  );
  // A Bot may already have picked up a different task. Match both IDs against the live
  // request before using a message as an extra source for the decision above the composer.
  const threadRequests = useMemo(() => messages.flatMap(message => {
    if (message.kind !== "approval" || !message.taskId) return [];
    const request = approvalsById.get(String(message.meta?.approvalId ?? ""));
    if (request?.taskId !== message.taskId) return [];
    return [{ request, label: message.botId ? botOf.get(message.botId)?.name : undefined }];
  }), [messages, approvalsById, botOf]);
  const threadTaskIds = useMemo(() => [
    ...threadStatuses.flatMap(row => row.taskId ? [row.taskId] : []),
    ...threadWorkers.flatMap(worker => worker.taskId ? [worker.taskId] : []),
    ...threadRequests.map(({ request }) => request.taskId)
  ], [threadStatuses, threadWorkers, threadRequests]);
  useFileReviewScope(onFileReviewScope, active ? groupDraftKey : null, threadTaskIds);
  const permissions = permissionsFor?.(active ? { kind: "group", id: active.id } : null, threadTaskIds);
  const savedPlan = useStore(collab.streams, state => resolvedThreadId ? state.plans[resolvedThreadId] : undefined);
  const currentPlan = savedPlan?.groupId === activeId ? savedPlan : undefined;
  const planId = threadBoardTasks.reduce((id, t) => Math.max(id, t.planSourceId ?? 0), currentPlan?.sourceId ?? 0);
  const continuation = currentPlan?.sourceId === planId ? currentPlan.continuation : undefined;
  const decisionNeeded = continuation === "decide";
  const plan = planId ? threadBoardTasks.filter(t => t.planSourceId === planId) : [];
  const visualWork = useMemo(
    () => (activeId ? scopeGroupVisualWork({
      groupId: activeId,
      threadId: resolvedThreadId,
      boardTasks: threadBoardTasks,
      statuses: threadStatuses,
      workers: threadWorkers,
      messages,
      currentPlanId: planId || undefined,
      approvalTaskIds: pendingApprovalTaskIds
    }) : { boardTasks: [], statuses: [], workers: [], messages: [] }),
    [activeId, resolvedThreadId, threadBoardTasks, threadStatuses, threadWorkers, messages, planId, pendingApprovalTaskIds]
  );
  const { state: planState, blocked: reviewBlocked, hiddenNotices } = useMemo(
    () => groupPlanDisplay(messages, planId, coordinator?.id, currentPlan), [messages, planId, coordinator?.id, currentPlan]
  );
  const canStopPlan = Boolean(
    (plan.length > 0 || currentPlan) &&
    coordinator &&
    planState !== "paused" &&
    planState !== "completed" &&
    planState !== "cancelled"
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
    () => deriveTeamProgress(activeBots, visualWork.statuses, visualWork.workers, streamingList, groupTaskStreams),
    [activeBots, visualWork.statuses, visualWork.workers, streamingList, groupTaskStreams]
  );
  const focusedBot = activeBots.find((bot) => bot.id === inspectedBot?.botId);
  const workspaceVisible = Boolean(focusedBot && active && mode === "chat");
  const selectedStatus = teamRows.find((row) => row.bot.id === focusedBot?.id);

  const focusedTurn = useMemo(() => inspectedBot ? findDiscussionTurn(inspectedBot.botId, messages, streamingList, inspectedBot.focus) : undefined,
    [inspectedBot, messages, streamingList]);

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
    () => runningThreadMembers(statuses, groupWorkers, resolvedThreadId)
      .map(id => botOf.get(id)).filter((b): b is BotInfo => Boolean(b)),
    [statuses, groupWorkers, resolvedThreadId, botOf]
  );

  const activeWorkers = useMemo(
    () => groupWorkers.filter((w) => w.state === "running" || w.state === "queued" || w.state === "awaiting_approval"),
    [groupWorkers]
  );

  // Per-thread live message stats, unread sets, status badges and busy flags (F6 / N9 / N13 / D-3)
  const liveStatsByThread = useMemo(() => {
    const out: Record<string, ThreadLiveStats> = {};
    for (const [tid, list] of Object.entries(allStreamMessages)) {
      if (!list || list.length === 0) continue;
      let latest = 0;
      for (const m of list) {
        if (m.createdAt > latest) latest = m.createdAt;
      }
      out[tid] = { lastMessageAt: latest, messageCount: list.length };
    }
    return out;
  }, [allStreamMessages]);

  const unreadThreadIds = useMemo(() => {
    const set = new Set<string>();
    if (!activeId) return set;
    const groupCursors = readCursors[activeId];
    for (const thread of activeThreads) {
      const isCurrent = mode === "chat" && groupView === "messages" && resolvedThreadId === thread.id;
      if (
        isThreadUnread(thread, groupCursors?.[thread.id], {
          isCurrent,
          groupOpenedAt: groupOpenedAtRef.current,
          live: liveStatsByThread[thread.id]
        })
      ) {
        set.add(thread.id);
      }
    }
    return set;
  }, [activeId, activeThreads, readCursors, mode, groupView, resolvedThreadId, liveStatsByThread]);

  const unreadGroupIds = useMemo(() => {
    const set = new Set<string>();
    for (const group of collab.groups) {
      const threads = collab.threads[group.id]?.length ? collab.threads[group.id]! : (group.threads ?? []);
      if (
        isGroupUnread(group.id, threads, readCursors, {
          activeGroupId: mode === "chat" && groupView === "messages" ? activeId : null,
          activeThreadId: resolvedThreadId,
          groupOpenedAt: groupOpenedAtRef.current,
          liveByThread: liveStatsByThread
        })
      ) {
        set.add(group.id);
      }
    }
    return set;
  }, [collab.groups, collab.threads, readCursors, mode, groupView, activeId, resolvedThreadId, liveStatsByThread]);

  const { threadStatusById, busyThreadIds } = useMemo(() => {
    const statusMap: Record<string, ThreadStatusBadge | undefined> = {};
    const busySet = new Set<string>();
    if (!activeId) return { threadStatusById: statusMap, busyThreadIds: busySet };
    for (const thread of activeThreads) {
      const tTasks = filterThreadBoardTasks(boardTasks, activeId, thread.id);
      const tWorkers = filterThreadWorkers(groupWorkers, activeId, thread.id);
      const tStatuses = filterThreadStatuses(statuses, groupWorkers, activeId, thread.id);
      const isStreaming = (allStreamRoster[thread.id]?.length ?? 0) > 0;

      const hasApproval =
        tStatuses.some((s) => s.status === "awaiting_approval" || s.status === "waiting_input") ||
        tWorkers.some((w) => w.state === "awaiting_approval" || w.state === "waiting_input") ||
        tTasks.some(
          (t) =>
            t.status === "pending_approval" ||
            t.status === "submitted" ||
            (t.taskId ? pendingApprovalTaskIds.has(t.taskId) : false)
        );
      const hasRunning =
        isStreaming ||
        tStatuses.some((s) => s.status === "running" || s.status === "queued") ||
        tWorkers.some((w) => w.state === "running" || w.state === "queued") ||
        tTasks.some((t) => t.status === "running" || t.status === "queued" || t.status === "revising" || t.status === "claimed");
      const hasFailed =
        tStatuses.some((s) => s.status === "failed") ||
        tWorkers.some((w) => w.state === "failed") ||
        tTasks.some((t) => t.status === "failed");
      const hasCompleted =
        tStatuses.some((s) => s.status === "completed") ||
        tTasks.some((t) => t.status === "completed");

      if (hasApproval) {
        statusMap[thread.id] = { kind: "attention", label: "待审批" };
        busySet.add(thread.id);
      } else if (hasRunning) {
        statusMap[thread.id] = { kind: "running", label: "执行中" };
        busySet.add(thread.id);
      } else if (hasFailed) {
        statusMap[thread.id] = { kind: "failed", label: "异常" };
      } else if (hasCompleted && thread.id !== resolvedThreadId) {
        statusMap[thread.id] = { kind: "completed", label: "已完成" };
      }
    }
    return { threadStatusById: statusMap, busyThreadIds: busySet };
  }, [activeId, activeThreads, boardTasks, groupWorkers, statuses, allStreamRoster, pendingApprovalTaskIds, resolvedThreadId]);

  // Advance read cursor for active thread & prune cursors for removed threads
  useEffect(() => {
    if (!activeId || !resolvedThreadId || !activeThread || mode !== "chat" || groupView !== "messages") return;
    if (threadLoadState?.threadId === resolvedThreadId && threadLoadState.status === "error") return;
    const live = liveStatsByThread[resolvedThreadId];
    setReadCursors((prev) => {
      const existing = prev[activeId]?.[resolvedThreadId];
      const nextLast = Math.max(existing?.lastMessageAt ?? 0, activeThread.lastMessageAt ?? 0, live?.lastMessageAt ?? 0);
      const nextCount = Math.max(existing?.messageCount ?? 0, activeThread.messageCount ?? 0, live?.messageCount ?? 0);
      if (existing && existing.lastMessageAt === nextLast && existing.messageCount === nextCount) {
        return prev;
      }
      return markThreadRead(activeId, activeThread, accountKey, undefined, { live });
    });
  }, [activeId, resolvedThreadId, activeThread, mode, groupView, accountKey, liveStatsByThread, threadLoadState]);

  useEffect(() => {
    if (!activeId) return;
    const storeThreads = collab.threads[activeId];
    if (!storeThreads || storeThreads.length === 0) return;
    const validIds = new Set(storeThreads.map((t) => t.id));
    setReadCursors((prev) => {
      const groupCursors = prev[activeId];
      if (!groupCursors || Object.keys(groupCursors).every((tid) => validIds.has(tid))) {
        return prev;
      }
      return pruneDeletedThreadCursors(activeId, validIds, accountKey);
    });

    const prevIds = knownThreadIdsByGroupRef.current[activeId];
    knownThreadIdsByGroupRef.current[activeId] = validIds;
    if (
      prevIds &&
      activeThreadId &&
      prevIds.has(activeThreadId) &&
      !validIds.has(activeThreadId)
    ) {
      const wasSelfDeleted = selfDeletedThreadsRef.current.delete(activeThreadId);
      clearLastThreadIfMatches(activeId, activeThreadId, accountKey);
      const fallback = resolveGroupThreadIdForEntry(storeThreads, null, active?.defaultThreadId) ?? defaultGroupThreadId(activeId);
      lastThreadByGroupRef.current[activeId] = fallback;
      saveLastThreadId(activeId, fallback, accountKey);
      setActiveThreadId(fallback);
      if (!wasSelfDeleted) {
        setSendNotice("当前对话已不存在");
      }
    }
  }, [activeId, collab.threads, activeThreadId, accountKey, active?.defaultThreadId]);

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
    const onChange = (event: MediaQueryListEvent) => setListCollapsed(event.matches || Boolean(loadGroupListCollapsed(accountKey)));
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
      { id: "__all__", label: "all（全体成员）", insert: "all", avatar: "__all__", desc: coordinator ? "开工由 " + coordinator.name + " 先分工，讨论可邀请全员" : "唤醒群内所有已启用的 Bot" },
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
  }, [mentionQuery, active, activeBots, coordinator]);

  useEffect(() => {
    setMentionIdx(0);
  }, [mentionQuery?.query]);

  useEffect(() => {
    setSkillIdx(0);
  }, [skillTrigger?.query]);

  const [locate, setLocate] = useState<{ groupId: string; taskId: string; quoteResult?: boolean }>();
  useEffect(() => {
    if (!request) return;
    setLocate(request.taskId ? { groupId: request.id, taskId: request.taskId, quoteResult: request.quoteResult } : undefined);
    if (request.quoteResult) setSendMode("chat");
    setMode("chat");
    setGroupView("messages");
    setActiveId(request.id);
    onRequestHandled?.();
  }, [request, onRequestHandled]);

  useEffect(() => {
    if (request || !collab.groups.length) return;
    const group = collab.groups.find(g => g.id === activeId);
    if (group) saveGroupSelection({ accountId: accountKey, groupId: group.id, workspace: group.projectPath });
    else setActiveId(resolveInitialGroupId(collab.groups, loadGroupSelection(accountKey)) ?? collab.groups[0].id);
  }, [collab.groups, activeId, request, accountKey]);

  useEffect(() => {
    if (activeId && groupView === "board") void collab.refreshBoard(activeId).catch(() => undefined);
  }, [activeId, groupView, collab.refreshBoard]);

  useEffect(() => {
    setHandoff(undefined);
    setSoulDialogOpen(false);
    setMembersOpen(false);
    setWorkersOpen(false);
    setInfoPanelOpen(false);
    setInfoPanelRenaming(false);
    setTurnSkillIds([]);
    setCursorPos(0);
    setReplyTo(null);
    setSendError(null);
    setSendNotice(null);
    setInspectedBot(null);
    setWorkspaceExpanded(false);
    setWorkspaceTab("work");
    setOpenedPrivateBots([]);
    setTargetsOpen(false);
    setDispatchTargets([]);
    setDismissedPlanMsgId(null);
    setPendingLocateMessage(null);
    setHighlightedMessageId(null);
    collab.closeWorker();
    if (activeId) {
      const remembered = lastThreadByGroupRef.current[activeId] ?? getLastThreadId(activeId, accountKey);
      const groupObj = collab.groups.find((g) => g.id === activeId);
      const known = collab.threads[activeId] ?? groupObj?.threads ?? [];
      const hasRealThreads = known.length > 0;
      const targetTid = hasRealThreads
        ? (resolveGroupThreadIdForEntry(known, remembered, groupObj?.defaultThreadId) ?? defaultGroupThreadId(activeId))
        : (remembered ?? groupObj?.defaultThreadId ?? defaultGroupThreadId(activeId));
      setActiveThreadId(targetTid);
      lastThreadByGroupRef.current[activeId] = targetTid;
      if (hasRealThreads) saveLastThreadId(activeId, targetTid, accountKey);
      const hasCached = (collab.streams.getState().messages[targetTid]?.length ?? 0) > 0;
      if (!hasCached) setThreadLoadState({ threadId: targetTid, status: "loading" });
      void collab.openGroup(activeId, targetTid)
        .then(() => {
          setThreadLoadState((cur) => (cur?.threadId === targetTid ? null : cur));
        })
        .catch((err) => {
          if (shownGroupRef.current === activeId && shownThreadRef.current === targetTid) {
            setThreadLoadState({
              threadId: targetTid,
              status: "error",
              error: err instanceof Error ? err.message : String(err)
            });
          }
        });
      void collab.refreshWorkers().catch(() => undefined);
    } else {
      setActiveThreadId(null);
      setThreadLoadState(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const loadThreadMessages = React.useCallback((groupId: string, threadId: string) => {
    const hasCached = (collab.streams.getState().messages[threadId]?.length ?? 0) > 0;
    if (!hasCached) setThreadLoadState({ threadId, status: "loading" });
    else setThreadLoadState((cur) => (cur?.threadId === threadId ? null : cur));
    void collab.openGroupThread(groupId, threadId)
      .then(() => {
        setThreadLoadState((cur) => (cur?.threadId === threadId ? null : cur));
      })
      .catch((err) => {
        if (shownGroupRef.current === groupId && shownThreadRef.current === threadId) {
          setThreadLoadState({
            threadId,
            status: "error",
            error: err instanceof Error ? err.message : String(err)
          });
        }
      });
  }, [collab]);

  useEffect(() => {
    if (!activeId || !resolvedThreadId) return;
    const hasRealThreads = Boolean(collab.threads[activeId]?.length || active?.threads?.length);
    lastThreadByGroupRef.current[activeId] = resolvedThreadId;
    if (hasRealThreads) saveLastThreadId(activeId, resolvedThreadId, accountKey);
    setReplyTo(null);
    setSendError(null);
    setDismissedPlanMsgId(null);
    loadThreadMessages(activeId, resolvedThreadId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, resolvedThreadId]);

  // Search locate & temporary 2s highlight (F7 / D-9 / AC-15)
  useEffect(() => {
    if (!pendingLocateMessage) return;
    if (activeId !== pendingLocateMessage.groupId || resolvedThreadId !== pendingLocateMessage.threadId) return;
    if (threadLoadState?.threadId === pendingLocateMessage.threadId && threadLoadState.status === "loading") return;

    const targetId = pendingLocateMessage.messageId;
    const raf = requestAnimationFrame(() => {
      const container = timelineRef.current;
      const node = container?.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`)
        ?? document.getElementById(`group-message-${targetId}`);
      setPendingLocateMessage(null);
      if (node) {
        const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        node.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
        setHighlightedMessageId(targetId);
      } else {
        const isTruncated = Boolean(activeThread && activeThread.messageCount > messages.length);
        setSendNotice(isTruncated ? "该消息在更早历史中" : "消息已不可用");
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [pendingLocateMessage, activeId, resolvedThreadId, threadLoadState, messages, activeThread]);

  useEffect(() => {
    if (highlightedMessageId == null) return;
    const timer = window.setTimeout(() => setHighlightedMessageId(null), 2000);
    return () => window.clearTimeout(timer);
  }, [highlightedMessageId]);

  const handleSelectThread = (groupId: string, threadId: string) => {
    setMode("chat");
    setLocate(undefined);
    setSendNotice(null);
    lastThreadByGroupRef.current[groupId] = threadId;
    saveLastThreadId(groupId, threadId, accountKey);
    setActiveId(groupId);
    setActiveThreadId(threadId);
    setGroupView("messages");
    dismissGroupList(false);
  };

  const handleLocateMessage = (hit: Extract<GroupSearchHit, { kind: "message" }>) => {
    setMode("chat");
    setGroupView("messages");
    setSendNotice(null);
    lastThreadByGroupRef.current[hit.groupId] = hit.threadId;
    saveLastThreadId(hit.groupId, hit.threadId, accountKey);
    setActiveId(hit.groupId);
    setActiveThreadId(hit.threadId);
    if (!hit.fromPreview && hit.messageId > 0) {
      setPendingLocateMessage({ groupId: hit.groupId, threadId: hit.threadId, messageId: hit.messageId });
    }
  };

  const handleCreateThread = async (groupId: string) => {
    if (disabled || creatingThreadRef.current) return;
    // Q7: When already inside an unsent new thread, focus composer instead of creating duplicates.
    if (
      activeId === groupId &&
      activeThread &&
      !activeThread.isDefault &&
      activeThread.title === "新对话" &&
      activeThread.messageCount === 0 &&
      messages.length === 0 &&
      streamingList.length === 0
    ) {
      setMode("chat");
      setGroupView("messages");
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    creatingThreadRef.current = true;
    setCreatingThread(true);
    setSendError(null);
    try {
      const created = await collab.createGroupThread(groupId);
      lastThreadByGroupRef.current[groupId] = created.id;
      saveLastThreadId(groupId, created.id, accountKey);
      setMode("chat");
      setLocate(undefined);
      setActiveId(groupId);
      setActiveThreadId(created.id);
      setGroupView("messages");
      setSendMode("chat");
      setThreadLoadState(null);
      dismissGroupList(false);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      creatingThreadRef.current = false;
      setCreatingThread(false);
    }
  };

  const handleRenameThread = async (groupId: string, threadId: string, title: string) => {
    await collab.renameGroupThread(groupId, threadId, title);
  };

  const handleDeleteThread = async (groupId: string, threadId: string): Promise<boolean> => {
    selfDeletedThreadsRef.current.add(threadId);
    try {
      const deleted = await collab.deleteGroupThread(groupId, threadId);
      if (deleted) {
        clearReadCursorForThread(groupId, threadId, accountKey);
        setReadCursors(loadReadCursorMap(accountKey));
        clearLastThreadIfMatches(groupId, threadId, accountKey);
        if (activeId === groupId && resolvedThreadId === threadId) {
          const remaining = (collab.threads[groupId] ?? []).filter((t) => t.id !== threadId);
          const fallback = resolveGroupThreadIdForEntry(remaining, null, active?.defaultThreadId) ?? defaultGroupThreadId(groupId);
          lastThreadByGroupRef.current[groupId] = fallback;
          saveLastThreadId(groupId, fallback, accountKey);
          setActiveThreadId(fallback);
          requestAnimationFrame(() => threadSwitcherTriggerRef.current?.focus({ preventScroll: true }));
        }
      } else {
        selfDeletedThreadsRef.current.delete(threadId);
      }
      return deleted;
    } catch (err) {
      selfDeletedThreadsRef.current.delete(threadId);
      void collab.refreshGroupThreads(groupId).catch(() => undefined);
      throw err;
    }
  };

  const inspectBot = (botId: string, opts?: { workerId?: string | null; focus?: DiscussionFocus }) => {
    if (!activeBots.some((bot) => bot.id === botId)) return;
    if (!workspaceVisible) workspaceReturnFocus.current = document.activeElement as HTMLElement | null;
    const turn = findDiscussionTurn(botId, messages, streamingList, opts?.focus);
    const discussion = !!opts?.focus || (!opts?.workerId && !!turn);
    if (discussion || botId !== inspectedBot?.botId) collab.closeWorker();
    setWorkspaceTab(discussion ? "discussion" : "work");
    setInspectedBot({ botId, workerId: opts?.workerId, focus: opts?.focus ?? (discussion && turn ?
      { replyToId: turn.replyToId, streamId: turn.stream?.streamId, messageId: turn.answer?.id } : undefined) });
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

  const jumpRef = useRef<(() => void) | null>(null);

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
    if (overlayMode) {
      setOverlayListOpen((open) => {
        const next = !open;
        if (next) {
          requestAnimationFrame(() => navSearchInputRef.current?.focus({ preventScroll: true }));
        } else {
          requestAnimationFrame(() => openListTriggerRef.current?.focus({ preventScroll: true }));
        }
        return next;
      });
      return;
    }
    const next = !listCollapsed;
    setListCollapsed(next);
    setWorkListPreference(next);
    saveGroupListCollapsed(next, accountKey);
  };

  const openGroupInfo = (trigger: HTMLElement | null, startRenaming = false) => {
    infoReturnFocusRef.current = trigger ?? (document.activeElement as HTMLElement | null);
    setInfoPanelRenaming(startRenaming);
    setInfoPanelOpen(true);
  };

  const closeGroupInfo = (restoreFocus = true) => {
    setInfoPanelOpen(false);
    setInfoPanelRenaming(false);
    const target = infoReturnFocusRef.current;
    infoReturnFocusRef.current = null;
    if (restoreFocus && target?.isConnected) {
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    }
  };

  const handleRenameGroup = async (nextName: string) => {
    if (!active) return;
    await collab.renameGroup(active.id, nextName);
  };

  const pendingPlanOptions = useMemo(
    () => (streamingList.length > 0 ? null : findLatestPendingPlanOptions(messages)),
    [messages, streamingList.length]
  );

  const pendingGate = activeId && collab.gates[activeId]?.find(gate =>
    gate.status === "pending" && messages.some(m => m.kind === "gate" && m.meta?.gateId === gate.id)
  );
  const openDecision = pendingGate ? () => {
    const card = document.getElementById("group-gate-" + pendingGate.id);
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  } : pendingPlanOptions ? () => {
    setDismissedPlanMsgId(null);
    setExpandPlan(value => value + 1);
    requestAnimationFrame(() => decisionRef.current?.focus());
  } : undefined;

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
        threadId: resolvedThreadId ?? undefined,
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
      jumpRef.current?.();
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
        threadId: resolvedThreadId ?? undefined,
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
      jumpRef.current?.();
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
    if (!activeId || sendingRef.current || disabled) return;
    const draftAtSend = text;
    const draftKeyAtSend = groupDraftKey;
    const queueAtSend = imageDraftsRef.current[draftKeyAtSend] ?? EMPTY_IMAGE_QUEUE;
    const currentSubmitState = getGroupComposerSubmitState({
      text: draftAtSend,
      queue: queueAtSend,
      disabled,
      busy: sendingRef.current || stoppingPlan
    });
    if (!currentSubmitState.canSend) {
      if (currentSubmitState.disabledReason) setSendError(currentSubmitState.disabledReason);
      return;
    }
    const localIdsAtSend = queueAtSend.map((item) => item.localId);
    const attachmentIds = currentSubmitState.attachmentIds;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    setSendNotice(null);
    const threadAtSend = resolvedThreadId;
    const scopeKeyAtSend = `${activeId}:${threadAtSend ?? ""}`;
    try {
      const inline = resolveInlineSummons(draftAtSend.trim(), { skills });
      const skillIds = [...new Set([...turnSkillIds, ...inline.skills.map((s) => s.id)])];
      const content = inline.skills.length > 0 ? inline.cleanedText : draftAtSend.trim();
      const targetBotIds = resolveDispatchTargetIds(sendMode, dispatchTargets, dispatchMembers);
      if (attachmentIds.length > 0) {
        seedAttachmentPreviews(
          queueAtSend.flatMap((item) =>
            item.attachment && item.previewUrl
              ? [{ ...item.attachment, kind: "image" as const, dataUrl: item.previewUrl }]
              : []
          )
        );
      }
      const key = JSON.stringify([content, sendMode, replyTo?.id, skillIds, targetBotIds, attachmentIds, threadAtSend]);
      const pending = pendingGroupSends.current.get(scopeKeyAtSend);
      const requestId = pending?.key === key ? pending.requestId : globalThis.crypto.randomUUID();
      pendingGroupSends.current.set(scopeKeyAtSend, { key, requestId });
      const result = await collab.sendGroupMessage(activeId, content, {
        threadId: threadAtSend ?? undefined,
        mode: sendMode, replyToId: replyTo?.id, skillIds, requestId,
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(targetBotIds.length > 0 ? { targetBotIds } : {})
      });
      pendingGroupSends.current.delete(scopeKeyAtSend);
      // A receipt can arrive after switching rooms. Never clear another room or a newer draft.
      const sameDraft = loadDraft(draftKeyAtSend) === draftAtSend;
      const latestQueue = imageDraftsRef.current[draftKeyAtSend] ?? EMPTY_IMAGE_QUEUE;
      const sameImages =
        latestQueue.length === localIdsAtSend.length &&
        latestQueue.every((item, idx) => item.localId === localIdsAtSend[idx]);
      if (sameDraft) clearDraft(draftKeyAtSend);
      if (sameImages) {
        updateImageQueue(draftKeyAtSend, () => EMPTY_IMAGE_QUEUE);
        setImageNotices((prev) => {
          if (!(draftKeyAtSend in prev)) return prev;
          const rest = { ...prev };
          delete rest[draftKeyAtSend];
          return rest;
        });
      }
      if (sendMode !== "chat" || result.mode !== "chat" || result.intent === "direct") void collab.refreshWorkers().catch(() => undefined);
      if (shownGroupRef.current !== activeId || shownThreadRef.current !== threadAtSend) return;
      if (sameDraft && sameImages) {
        setTextState("");
        setDispatchTargets([]);
        setTargetsOpen(false);
        setTurnSkillIds([]);
        setReplyTo(null);
      }
      if (result.dispatchUnknown) {
        setSendNotice("消息已保存，但派发结果未确认。请核对群聊记录和工作区；系统未重复派发。");
      } else if (result.dispatches.some(({ status }) => status === "failed")) {
        setSendNotice("部分或全部 Bot 未能启动，请查看群内的派发结果。");
      }
      jumpRef.current?.();
    } catch (err) {
      if (shownGroupRef.current === activeId && shownThreadRef.current === threadAtSend) {
        const message = err instanceof Error ? err.message : String(err);
        if (isUnconfirmedGroupSendError(message)) {
          setSendNotice("尚未收到发送回执。请检查群聊记录；重试同一条消息会沿用原请求，不会重复派发。");
          void collab.openGroup(activeId, threadAtSend ?? undefined).catch(() => undefined);
        } else {
          pendingGroupSends.current.delete(scopeKeyAtSend);
          setSendError(message);
        }
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const stopPlan = async () => {
    if (!activeId || !canStopPlan || sendingRef.current || disabled) return;
    sendingRef.current = true;
    setStoppingPlan(true);
    setSendError(null);
    setSendNotice(null);
    const threadAtStop = resolvedThreadId;
    try {
      await collab.sendGroupMessage(activeId, "暂停计划", {
        threadId: threadAtStop ?? undefined,
        mode: "chat"
      });
    } catch (err) {
      if (shownGroupRef.current === activeId && shownThreadRef.current === threadAtStop) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      sendingRef.current = false;
      setStoppingPlan(false);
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
    dispatches: latestDispatches, taskMessages: taskMessagesMap, streams: groupTaskStreams,
    pendingApprovalTaskIds, workers: groupWorkersById
  }).some(({ status }) => status === "running" || status === "queued"),
    [latestDispatches, taskMessagesMap, groupTaskStreams, pendingApprovalTaskIds, groupWorkersById]);

  const visibleMessages = useMemo(
    () =>
      discussionTimeline(messages.filter((m) => {
        if (hiddenNotices.has(m.id)) return false;
        if (m.taskId && batchedTaskIds.has(m.taskId) && (m.kind === "progress" || m.kind === "result")) {
          return false;
        }
        if (!showProgress && m.kind === "progress") return false;
        return true;
      }), streamingList, discussion),
    [messages, showProgress, batchedTaskIds, streamingList, discussion, hiddenNotices]
  );

  useEffect(() => {
    if (!locate || locate.groupId !== activeId || groupView !== "messages") return;
    const id = groupTaskOrigin(messages, locate.taskId);
    if (!id) {
      const timer = setTimeout(() => {
        setSendNotice("最近的群消息中未找到该任务的派发记录。");
        setLocate(undefined);
      }, 2500);
      return () => clearTimeout(timer);
    }
    const frame = requestAnimationFrame(() => {
      if (locate.quoteResult) {
        // Only quote a public group receipt. Never move the task draft,
        // attachments, worktree instructions or private Bot history into the group.
        const receipt = messages.slice().reverse().find(m => m.groupId === locate.groupId &&
          m.taskId === locate.taskId && m.kind === "result" && m.sender === "bot" && !m.meta?.incomplete);
        if (receipt) {
          const author = botOf.get(receipt.botId ?? "")?.name ?? "Bot";
          const snippet = cleanGroupSummary(receipt.meta?.result || receipt.content).slice(0, 120);
          setReplyTo({ id: receipt.id, author, snippet: snippet || "任务结果" });
          textareaRef.current?.focus({ preventScroll: true });
        } else setSendNotice("当前群消息里没有可引用的公开结果，请核对后再发送。");
      }
      const element = document.getElementById(`group-message-${id}`);
      if (element) {
        element.scrollIntoView({ block: "center" });
        if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
          element.animate([{ background: "var(--bg-active)" }, { background: "transparent" }], { duration: 2000 });
        }
      } else setSendNotice("来源记录未在当前群消息中显示。");
      setLocate(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [locate, activeId, groupView, messages, botOf]);

  // Keep callbacks current without invalidating hundreds of immutable history rows.
  const messageActions: MessageActions = {
    setReplyTo, setHandoff, appendMention, dispatchFromReply,
    change: async (m, content) => {
      if (m.groupId !== activeId || disabled) throw new Error("请重新打开原群聊");
      const result = await daemonRpc.request<{groupId: string; threadId?: string; messages: GroupMessageView[]}>("group.changeMessage", {
        groupId: m.groupId, messageId: m.id, revision: m.meta?.revision,
        ...(content === undefined ? { action: "recall" } : { action: "edit", content })
      });
      if (result.groupId === m.groupId) {
        collab.streams.accept(result.threadId ?? resolvedThreadId ?? defaultGroupThreadId(m.groupId), result.messages);
      }
    },
    inspect: (botId, focus) => inspectBot(botId, { focus }),
    inspectMessage: m => {
      if (!m.botId) return;
      const worker = m.taskId ? groupWorkers.find(w => w.taskId === m.taskId) : undefined;
      inspectBot(m.botId, m.meta?.mode === "chat" ? { focus: { messageId: m.id, replyToId: m.meta.replyToId } }
        : { workerId: worker?.id });
    }
  };
  const actions = useRef(messageActions);
  React.useLayoutEffect(() => { actions.current = messageActions; });

  const messageLayouts = useMemo(() => layoutGroupMessages(
    visibleMessages.filter((item): item is GroupMessageView => !("streamId" in item))
  ), [visibleMessages]);
  const renderMessage = (m: GroupMessageView, afterStream: boolean) => {
    const bot = m.botId ? botOf.get(m.botId) : undefined;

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
          handoff={m.meta.mailType === "handoff"}
          requestText={m.meta.requestText}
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

    if (m.kind === "text" && (m.sender === "user" || m.sender === "bot")) {
      return <GroupTextMessage key={m.id} continued={!afterStream && !messageLayouts.get(m.id)?.groupStart} message={m} bots={botOf} projectPath={active?.projectPath}
        replying={discussion.replyingTo.has(m.id)} thread={discussion.threads.get(m.id)} store={collab.streams} actions={actions} />;
    }

    if (m.kind === "text" && m.sender === "system" && m.meta?.taskSessionBatch === true && Array.isArray(m.meta.dispatches)) {
      return (
        <div key={m.id} id={`group-message-${m.id}`} className="min-w-0 w-full">
        <GroupBatchSplit
          batchId={m.id}
          prompt={typeof m.meta.prompt === "string" ? m.meta.prompt : ""}
          createdAt={m.createdAt}
          dispatches={m.meta.dispatches as GroupBatchDispatch[]}
          bots={botOf}
          projectPath={active?.projectPath}
          isolation={active?.isolation}
          streams={groupTaskStreams}
          taskMessages={taskMessagesMap}
          workers={groupWorkersById}
          pendingApprovalTaskIds={pendingApprovalTaskIds}
          onInspectSandbox={(botId, workerId) => inspectBot(botId, { workerId })}
          onReply={(author, snippet, messageId) => setReplyTo({ id: messageId, author, snippet })}
          onOpenTask={onOpenTask}
        />
        </div>
      );
    }

    if (m.kind === "text" && m.sender === "system" && m.meta?.mode === "chat" && m.meta.error) {
      return <div key={m.id} className="rounded-xl bg-red-bg/60 px-3 py-2 text-xs leading-5 break-words text-red">
        {bot && <button type="button" onClick={() => inspectBot(bot.id, { focus: { replyToId: m.meta?.replyToId, messageId: m.id } })}
          className="mr-1.5 font-semibold hover:underline">{bot.name} · 讨论失败</button>}
        {m.meta.error}
        <GroupReplyProcess meta={m.meta} />
      </div>;
    }
    if (m.kind === "text" && m.sender === "system") {
      if (isGroupPlanMessage(m)) {
        const msgPlanState = m.meta?.sourceMessageId === planId ? (decisionNeeded ? "decide" : reviewBlocked ? "blocked" : planState) : undefined;
        return (
          <GroupPlanCard
            key={m.id}
            message={m}
            boardTasks={threadBoardTasks}
            bots={botOf}
            planState={msgPlanState || undefined}
            onOpenBoard={() => setGroupView("board")}
            onOpenTask={onOpenTask}
          />
        );
      }
      if (isGroupProgressMessage(m)) {
        return <GroupProgressCard key={m.id} message={m} bots={botOf} />;
      }
      if (isGroupSteerMessage(m)) {
        return <GroupSteerNotice key={m.id} message={m} />;
      }
      const multiline = m.content.length > 48 || m.content.includes("\n");
      return (
        <div
          className={
            multiline
              ? "mx-auto my-1 max-w-[85%] rounded-xl bg-active/80 px-3.5 py-2 text-left text-[12px] leading-5 text-fg-muted"
              : "mx-auto my-1 max-w-[80%] rounded-full bg-active px-3 py-1 text-center text-[11.5px] text-fg-faint"
          }
          key={m.id}
        >
          {m.content}
        </div>
      );
    }

    if (m.kind === "progress") {
      return (
        <div className="flex w-full items-center gap-2 rounded-xl bg-subtle/35 px-3 py-1.5 text-xs text-fg-muted" key={m.id}>
          <BotAvatar avatar={bot?.avatar} size="sm" title={bot?.name} />
          <span className="flex-none font-medium text-fg">{bot?.name ?? "机器人"}</span>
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
        <div className="flex w-full items-start gap-2 rounded-2xl bg-subtle/45 px-3.5 py-2.5 text-xs" key={m.id}>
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
              <div className="mt-1.5 max-h-48 overflow-y-auto pt-1">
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
        <div id={`group-message-${m.id}`} className="group my-1.5 w-full rounded-2xl bg-subtle/45 px-4 py-3 text-[12.5px]" key={m.id}>
          <div className="flex items-center gap-2">
            <BotAvatar avatar={bot?.avatar} size="sm" title={bot?.name} state={botVisualStateFromRuntime(status)} />
            <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
            <span className={`${CHIP} ${STATE_CHIP[status] ?? STATE_CHIP.completed}`}>{STATE_LABEL[status] ?? status}</span>
            {!result && <span className="min-w-0 flex-1 truncate text-fg-muted">{m.content}</span>}
            <div className="ml-auto flex items-center gap-1">
              {(resultBody || m.content) && <CopyButton text={resultBody || m.content} label="复制" />}
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] text-fg-muted opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover hover:text-fg"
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
                  className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[11.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg"
                  onClick={() => onOpenTask(m.taskId!)}
                >
                  查看任务
                </button>
              )}
            </div>
          </div>
          {m.taskId && <ComputerUseRecap task={{ id: m.taskId, status }} />}
          {result && (
            <div className="mt-2 max-h-72 overflow-y-auto pt-0.5">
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
    const busy = approvalBusy[approvalId];
    const request = approvalsById.get(approvalId);
    const approval = request?.taskId === m.taskId ? request : undefined;
    if (approval && isDockApproval(approval)) return null;
    const actionType = approval?.actionType ?? String(m.meta?.actionType ?? "");
    if (actionType.startsWith("computer.")) return (
      <div key={m.id} className="my-1.5 w-full rounded-xl bg-subtle/45 p-3 text-xs text-fg-muted">
        <span className="font-medium">{bot?.name ?? "机器人"} · </span>
        {approval ? <ComputerApproval key={approvalId} item={approval} /> : formatActionLabel(actionType) + " · 无待处理请求"}
      </div>
    );
    if (!approval) {
      const compactSummary = m.content.replace(/\s+/g, " ").trim();
      const commandPreview = typeof m.meta?.command === "string" ? m.meta.command.replace(/\s+/g, " ").trim() : "";
      return (
        <div
          className="my-0.5 flex w-full items-center gap-2 rounded-xl bg-subtle/35 px-3 py-1.5 text-[11.5px] text-fg-muted"
          key={m.id}
          title={commandPreview ? `${compactSummary}\n$ ${commandPreview}` : compactSummary}
        >
          <BotAvatar avatar={bot?.avatar} size="xs" />
          <span className="shrink-0 font-medium text-fg">{bot?.name ?? "机器人"}</span>
          <span className="min-w-0 flex-1 truncate text-fg-muted">
            {compactSummary || commandPreview}
          </span>
          <span className="shrink-0 text-[10.5px] text-fg-faint">
            已处理
          </span>
          <span className="shrink-0 text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
      );
    }
    return (
      <div
        className="my-1.5 w-full rounded-2xl bg-amber-bg/50 p-3.5"
        key={m.id}
      >
        <div className="mb-1.5 flex items-center gap-1.5">
          <BotAvatar avatar={bot?.avatar} size="sm" />
          <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
          <span className={`${CHIP} bg-surface/80 text-amber`}>
            等待人工审批
          </span>
          <div className="flex-1" />
          <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
        <div className="text-xs leading-[1.6] whitespace-pre-wrap text-fg-muted">{m.content}</div>
        {m.meta?.command && <code className="mt-1.5 block rounded-lg bg-surface/80 px-2.5 py-1.5 font-code text-[11.5px] text-fg-muted">$ {m.meta.command}</code>}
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

  const changeView = (view: GroupView) => {
    setWorkFocus(undefined);
    setGroupView(view);
    if (view === "changes") {
      void groupChanges.refresh();
      if (active?.isolation === "local") void localChanges.refresh("manual");
    }
  };
  const openMember = (botId: string, workerId?: string) => inspectBot(botId, {
    workerId: streamingList.some(item => item.botId === botId) ? null : workerId
  });
  const insertTrigger = (trigger: "@" | "/") => {
    const field = textareaRef.current;
    const start = field?.selectionStart ?? text.length;
    const before = text.slice(0, start);
    const prefix = before + (before && !/\s$/.test(before) ? " " : "") + trigger;
    setText(prefix + text.slice(field?.selectionEnd ?? start));
    setCursorPos(prefix.length);
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(prefix.length, prefix.length);
    });
  };

  const subviewLabel =
    groupView === "board" ? "任务板" : groupView === "visual" ? "协作" : groupView === "changes" ? "变更" : null;
  const hasMoreBadge = Boolean(openDecision) || groupChangeCount > 0 || activeWorkers.length > 0;
  const isThreadLoading =
    Boolean(resolvedThreadId && threadLoadState?.threadId === resolvedThreadId && threadLoadState.status === "loading");
  const threadLoadError =
    resolvedThreadId && threadLoadState?.threadId === resolvedThreadId && threadLoadState.status === "error"
      ? (threadLoadState.error || "加载失败")
      : null;

  return (
    <div ref={groupRoot} data-group-layout={desktopLayout ? "desktop" : "chat"} data-read-work={readingWork} className="gc-root relative flex min-h-0 min-w-0 flex-1 bg-surface">
      <GroupNavigation
        collab={collab}
        bots={botOf}
        activeId={activeId}
        unreadGroupIds={unreadGroupIds}
        mode={mode}
        collapsed={listCollapsed}
        narrowOverlay={overlayMode}
        searchInputRef={navSearchInputRef}
        onToggle={toggleGroupList}
        onCreate={() => { setMode("chat"); setCreation({}); }}
        onMode={value => {
          setMode(value);
          if (value === "runs") void collab.refreshRuns().catch(() => undefined);
          if (overlayMode) setOverlayListOpen(false);
        }}
        onSelect={id => {
          setMode("chat");
          setLocate(undefined);
          setActiveId(id);
          setGroupView("messages");
          dismissGroupList(true);
        }}
      />
      <div className="@container relative flex min-h-0 min-w-0 flex-1">
        <div className="gc-content flex min-h-0 min-w-0 flex-1 flex-col" inert={workspaceVisible && workspaceExpanded}>
        {mode === "runs" || !active ? (
          <>
            {overlayMode && listCollapsed && (
              <div className="absolute top-2 left-3 z-20">
                <button
                  ref={openListTriggerRef}
                  type="button"
                  className="gc-touch-btn gc-open-list-btn"
                  aria-label="打开群聊列表"
                  title="打开群聊列表"
                  aria-expanded={false}
                  aria-controls="group-list-panel"
                  onClick={toggleGroupList}
                >
                  <PanelLeftOpen size={18} aria-hidden />
                </button>
              </div>
            )}
            {toolbar && <div className="absolute top-2 right-3 z-20">{toolbar}</div>}
          </>
        ) : null}
        {mode === "runs" ? (
          <RunsPanel collab={collab} projects={projects} />
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {active ? (
            <>
              <header className="gc-header">
                {overlayMode && listCollapsed && (
                  <button
                    ref={openListTriggerRef}
                    type="button"
                    className="gc-touch-btn gc-open-list-btn"
                    aria-label="打开群聊列表"
                    title="打开群聊列表"
                    aria-expanded={false}
                    aria-controls="group-list-panel"
                    onClick={toggleGroupList}
                  >
                    <PanelLeftOpen size={18} aria-hidden />
                  </button>
                )}

                <button
                  ref={groupInfoTriggerRef}
                  type="button"
                  className="gc-group-trigger"
                  aria-label={`${active.name}，${activeBots.length} 名成员，群信息`}
                  title={`${active.name} · 查看群信息`}
                  onClick={() => openGroupInfo(groupInfoTriggerRef.current)}
                >
                  <GroupAvatar groupName={active.name} members={activeBots} size={36} decorative />
                  <span className="gc-group-name">{active.name}</span>
                </button>

                <GroupThreadSwitcher
                  groupId={active.id}
                  threads={activeThreads}
                  activeThread={activeThread}
                  messagesByThread={allStreamMessages}
                  bots={botOf}
                  unreadThreadIds={unreadThreadIds}
                  statusByThread={threadStatusById}
                  busyThreadIds={busyThreadIds}
                  disabled={disabled}
                  creating={creatingThread}
                  triggerRef={threadSwitcherTriggerRef}
                  onSelectThread={(threadId) => handleSelectThread(active.id, threadId)}
                  onLocateMessage={handleLocateMessage}
                  onReplyMessage={(reply) => {
                    changeView("messages");
                    setReplyTo(reply);
                    requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                  onCreateThread={() => handleCreateThread(active.id)}
                  onRenameThread={(threadId, title) => handleRenameThread(active.id, threadId, title)}
                  onDeleteThread={(threadId) => handleDeleteThread(active.id, threadId)}
                />

                <div className="gc-header-spacer" />

                <div className="gc-tools">
                  <button
                    type="button"
                    className="gc-new-thread-btn"
                    aria-label="在当前群中新开对话"
                    title="新对话"
                    disabled={disabled || creatingThread}
                    onClick={() => void handleCreateThread(active.id)}
                  >
                    <Plus size={16} aria-hidden />
                    <span>新对话</span>
                  </button>

                  <div className="relative shrink-0" ref={workersMenuRef}>
                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild>
                        <button
                          ref={moreMenuTriggerRef}
                          type="button"
                          className="gc-touch-btn gc-more-btn"
                          title="更多"
                          aria-label="更多群聊操作"
                        >
                          <Ellipsis size={18} aria-hidden />
                          {hasMoreBadge && <span className="gc-more-dot" aria-hidden="true" />}
                        </button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content align="end" sideOffset={8} className="oc-popover gc-settings">
                          <DropdownMenu.Item onSelect={() => changeView("messages")}>
                            <MessageSquareText size={15} />
                            <span className="flex-1">消息</span>
                            {groupView === "messages" && <Check size={14} className="text-accent" />}
                          </DropdownMenu.Item>
                          <DropdownMenu.Item onSelect={() => changeView("board")}>
                            <Kanban size={15} />
                            <span className="flex-1">任务板</span>
                            {threadBoardTasks.length > 0 && (
                              <span className="text-[11px] text-fg-faint tabular-nums">{threadBoardTasks.length}</span>
                            )}
                            {groupView === "board" && <Check size={14} className="text-accent" />}
                          </DropdownMenu.Item>
                          <DropdownMenu.Item onSelect={() => changeView("visual")}>
                            <Activity size={15} />
                            <span className="flex-1">协作</span>
                            {groupView === "visual" && <Check size={14} className="text-accent" />}
                          </DropdownMenu.Item>
                          <DropdownMenu.Item onSelect={() => changeView("changes")}>
                            <FileDiff size={15} />
                            <span className="flex-1">变更</span>
                            {groupChangeCount > 0 && (
                              <span className="rounded-full bg-active px-1.5 py-px text-[10.5px] text-fg-muted tabular-nums">
                                {groupChangeCount}
                              </span>
                            )}
                            {groupView === "changes" && <Check size={14} className="text-accent" />}
                          </DropdownMenu.Item>

                          <DropdownMenu.Separator className="my-1 h-px bg-border" />

                          <DropdownMenu.Item
                            disabled={groupWorkers.length === 0}
                            onSelect={() => requestAnimationFrame(() => setWorkersOpen(true))}
                          >
                            <Cpu size={15} />
                            <span className="flex-1">
                              {active.isolation === "worktree" ? "成员工作树" : "执行记录"}
                            </span>
                            {groupWorkers.length > 0 && (
                              <span className="text-[11px] text-fg-faint tabular-nums">{groupWorkers.length}</span>
                            )}
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            onSelect={() => requestAnimationFrame(() => openGroupInfo(moreMenuTriggerRef.current))}
                          >
                            <Users size={15} />群信息
                          </DropdownMenu.Item>
                          <DropdownMenu.Item disabled={disabled} onSelect={() => requestAnimationFrame(() => setHandoff({ groupId: active.id }))}>
                            <FileText size={15} />群交接文档
                          </DropdownMenu.Item>
                          <DropdownMenu.Item disabled={disabled} onSelect={() => requestAnimationFrame(() => setSoulDialogOpen(true))}>
                            <BookText size={15} />群规范与总控
                          </DropdownMenu.Item>
                          <DropdownMenu.Item disabled={disabled} onSelect={() => requestAnimationFrame(() => setProjectsEditOpen(true))}>
                            <FolderGit2 size={15} />关联项目
                          </DropdownMenu.Item>

                          <DropdownMenu.Separator className="my-1 h-px bg-border" />

                          <DropdownMenu.CheckboxItem checked={desktopLayout} onCheckedChange={value => {
                            const next = value === true;
                            setDesktopLayout(next);
                            try { localStorage.setItem(GROUP_LAYOUT_KEY, next ? "desktop" : "chat"); }
                            catch { /* 无本地存储时仅记住本次选择。 */ }
                          }}>
                            <Check size={15} className={desktopLayout ? "" : "invisible"} />跟随桌面布局与配色
                          </DropdownMenu.CheckboxItem>
                          <DropdownMenu.CheckboxItem checked={showProgress} onCheckedChange={value => setShowProgress(value === true)}>
                            <Check size={15} className={showProgress ? "" : "invisible"} />显示进度消息
                          </DropdownMenu.CheckboxItem>

                          <DropdownMenu.Separator className="my-1 h-px bg-border" />

                          <DropdownMenu.Item
                            disabled={disabled}
                            onSelect={() => requestAnimationFrame(() => openGroupInfo(moreMenuTriggerRef.current, true))}
                          >
                            <Pencil size={15} />重命名群聊
                          </DropdownMenu.Item>
                          <DropdownMenu.Item className="text-red" disabled={disabled} onSelect={async () => {
                            if (!await confirmAction({ title: `删除群聊「${active.name}」？`,
                              description: "将删除群消息、群交接和群内单聊。Bot 与历史任务会保留。",
                              confirmLabel: "删除群聊", cancelLabel: "取消", tone: "danger" })) return;
                            const deletingId = active.id;
                            void collab.deleteGroup(deletingId)
                              .then(() => {
                                clearLastThreadForGroup(deletingId, accountKey);
                                clearReadCursorsForGroup(deletingId, accountKey);
                                setReadCursors(loadReadCursorMap(accountKey));
                                setActiveId((current) => current === deletingId ? null : current);
                              })
                              .catch((error) => setSendError(error instanceof Error ? error.message : String(error)));
                          }}>
                            <Trash2 size={15} />删除群聊
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>

                    {workersOpen && groupWorkers.length > 0 && (
                      <div className="absolute top-full right-0 z-30 mt-1.5 w-[280px] oc-popover rounded-2xl p-1.5">
                        <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-medium text-fg-faint">
                          <span>{active.isolation === "worktree" ? "成员独立工作树（点击查看过程与变更）" : "成员执行记录（点击查看过程与变更）"}</span>
                          <button type="button" aria-label="关闭执行记录" className="rounded p-0.5 hover:bg-hover" onClick={() => setWorkersOpen(false)}>
                            <X size={12} aria-hidden />
                          </button>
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
                  {toolbar}
                </div>

                {soulDialogOpen && (
                  <GroupSoulDialog
                    key={`soul-${active.id}`}
                    groupId={active.id}
                    groupName={active.name}
                    members={activeBots}
                    coordinatorSetting={active.coordinatorSetting}
                    initialContent={active.groupSoul ?? ""}
                    onSave={collab.saveGroupSoul}
                    onClose={() => setSoulDialogOpen(false)}
                  />
                )}

                {handoff?.groupId === active.id && (
                  <GroupHandoffDialog
                    key={`handoff-${active.id}`}
                    groupId={active.id}
                    bots={botOf}
                    messages={messages}
                    initial={handoff.initial}
                    onClose={() => setHandoff(undefined)}
                  />
                )}
              </header>
              <div className="gc-body flex min-h-0 flex-1">
                <div className="gc-main flex min-h-0 min-w-0 flex-1 flex-col">
                  {subviewLabel && (
                    <div className="gc-subview-bar">
                      <button
                        type="button"
                        className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium text-fg-muted hover:bg-hover hover:text-fg"
                        onClick={() => changeView("messages")}
                      >
                        <ArrowLeft size={14} aria-hidden />
                        <span>返回消息</span>
                      </button>
                      <span className="text-xs font-medium text-fg">{subviewLabel}</span>
                    </div>
                  )}
                  {groupView === "messages" && openDecision && (
                    <button type="button" className="gc-decision-link" onClick={openDecision}>
                      <FileText size={14} aria-hidden />
                      <span className="truncate">{pendingGate ? pendingGate.question : "查看待选方案"}</span>
                    </button>
                  )}
              {/* 消息流 / 协作可视化视图 / 任务板 / 集中变更文件 */}
              {groupView === "changes" ? (
                active.isolation === "local" ? (
                  <div className="flex min-h-0 flex-1 flex-col">
                    {groupChanges.activeSummary.totalFiles > 0 && (
                      <div className="flex shrink-0 items-center gap-1.5 px-4 pt-2 pb-1 text-xs">
                        <button
                          type="button"
                          onClick={() => setLocalChangesView("local")}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition-colors ${
                            localChangesView === "local" ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                          }`}
                        >
                          <Monitor size={12} />
                          <span>当前本地分支（{localChanges.changes?.files.length ?? 0}）</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setLocalChangesView("worktrees")}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition-colors ${
                            localChangesView === "worktrees" ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                          }`}
                        >
                          <GitBranch size={12} />
                          <span>历史遗留工作树（{groupChanges.activeSummary.totalFiles}）</span>
                        </button>
                      </div>
                    )}
                    {localChangesView === "worktrees" && groupChanges.activeSummary.totalFiles > 0 ? (
                      <GroupChangesPanel
                        snapshots={groupChanges.snapshots}
                        loading={groupChanges.loading}
                        bots={botOf}
                        disabled={disabled}
                        onRefresh={groupChanges.refresh}
                        onInspectSandbox={(botId, workerId) => inspectBot(botId, { workerId })}
                        onOpenTask={onOpenTask}
                        onRefreshWorkers={() => collab.refreshWorkers(active.id)}
                        onOpenGitCenter={onOpenGitCenter}
                        onInstructWorker={async (workerId, prompt) => {
                          await collab.instructWorker(workerId, prompt);
                        }}
                      />
                    ) : (
                      <ChangesWorkspace
                        controller={localChanges}
                        source={localChangesSource}
                        connected={!disabled}
                        onFollowUp={async () => {}}
                      />
                    )}
                  </div>
                ) : (
                <GroupChangesPanel
                  snapshots={groupChanges.snapshots}
                  loading={groupChanges.loading}
                  bots={botOf}
                  disabled={disabled}
                  onRefresh={groupChanges.refresh}
                  onInspectSandbox={(botId, workerId) => inspectBot(botId, { workerId })}
                  onOpenTask={onOpenTask}
                  onRefreshWorkers={() => collab.refreshWorkers(active.id)}
                  onOpenGitCenter={onOpenGitCenter}
                  onInstructWorker={async (workerId, prompt) => {
                    await collab.instructWorker(workerId, prompt);
                  }}
                />
                )
              ) : groupView === "visual" ? (
                <GroupVisualBoard
                  key={`${active.id}:${resolvedThreadId ?? ""}`}
                  threadId={resolvedThreadId}
                  currentPlanId={planId || undefined}
                  streams={groupTaskStreams}
                  approvalTaskIds={pendingApprovalTaskIds}
                  focusBotId={workFocus?.groupId === active.id ? workFocus.botId : undefined}
                  onOpenAssignment={boardId => {
                    setWorkFocus({ groupId: active.id, boardId });
                    setGroupView("board");
                  }}
                  group={active}
                  bots={collab.bots}
                  statuses={threadStatuses}
                  workers={threadWorkers}
                  messages={messages}
                  boardTasks={threadBoardTasks}
                  discussions={streamingList}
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
                  streams={groupTaskStreams}
                  approvalTaskIds={pendingApprovalTaskIds}
                  statuses={threadStatuses}
                  focusBoardId={workFocus?.groupId === active.id ? workFocus.boardId : undefined}
                  onOpenMember={botId => {
                    setWorkFocus({ groupId: active.id, botId });
                    setGroupView("visual");
                  }}
                  key={active.id}
                  tasks={threadBoardTasks}
                  bots={activeBots}
                  disabled={disabled}
                  onCreate={async (tasks) => {
                    await collab.createBoardTasks(active.id, tasks, resolvedThreadId ?? undefined);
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
                  onDispatch={async () => {
                    const content = "请从群任务板认领一条与你职责最匹配的任务，执行并在群里汇报进展。";
                    const key = JSON.stringify([content, "board", resolvedThreadId]);
                    const pending = pendingGroupSends.current.get(active.id);
                    const requestId = pending?.key === key ? pending.requestId : globalThis.crypto.randomUUID();
                    pendingGroupSends.current.set(active.id, { key, requestId });
                    setSendNotice(null);
                    setSendError(null);
                    try {
                      const result = await collab.sendGroupMessage(active.id, content, {
                        threadId: resolvedThreadId ?? undefined,
                        mode: "board",
                        requestId
                      });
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
                      void collab.openGroup(active.id, resolvedThreadId ?? undefined).catch(() => undefined);
                    }
                  }}
                  onOpenTask={onOpenTask}
                />
              ) : (
                <div className="relative flex min-h-0 flex-1 flex-col">
                  <GroupTimeline
                    groupId={active.id}
                    threadId={resolvedThreadId}
                    count={messages.length + streamingList.length}
                    dockOpen={dockOpen}
                    jumpRef={jumpRef}
                    timelineRef={timelineRef}
                  >
                  {visibleMessages.length === 0 && isThreadLoading && (
                    <div className="gc-skeleton" role="status" aria-label="正在加载对话消息">
                      <div className="gc-skeleton-line w-2/3" />
                      <div className="gc-skeleton-line w-4/5" />
                      <div className="gc-skeleton-line w-1/2" />
                    </div>
                  )}
                  {visibleMessages.length === 0 && !isThreadLoading && threadLoadError && (
                    <div role="alert" className="m-auto flex flex-col items-center gap-2.5 text-center text-fg-muted">
                      <p className="m-0 text-sm text-fg">加载失败，请重试</p>
                      <p className="m-0 max-w-[360px] text-xs text-fg-faint">{threadLoadError}</p>
                      <button
                        type="button"
                        className={SECONDARY_BTN}
                        onClick={() => resolvedThreadId && loadThreadMessages(active.id, resolvedThreadId)}
                      >
                        加载失败，重试
                      </button>
                    </div>
                  )}
                  {visibleMessages.length === 0 && !isThreadLoading && !threadLoadError && (
                    <div className="m-auto flex flex-col items-center gap-2.5 text-center text-fg-faint">
                      <GroupAvatar groupName={active.name} members={activeBots} size={48} decorative />
                      <h3 className="m-0 text-base font-semibold text-fg">
                        {activeThread && !activeThread.isDefault ? "新对话已就绪" : "群聊已就绪"}
                      </h3>
                      <p className="m-0 max-w-[420px] text-[12px] leading-[1.7]">
                        {activeThread && !activeThread.isDefault
                          ? "本对话的上下文与计划独立，将共享本群成员、群规范与群交接。"
                          : coordinator
                            ? "说出要做的事，总控会分工并验收。讨论后发「开始」即可开工。"
                            : "输入 @ 指定成员，或直接说出要做的事。"}
                      </p>
                    </div>
                  )}
                  {visibleMessages.map((item, index) => "streamId" in item ? (
                      <GroupStreamingMessageCard
                        key={item.streamId}
                        groupId={resolvedThreadId ?? active.id} store={collab.streams}
                        item={item}
                        bot={botOf.get(item.botId)}
                        onInspectBot={() => inspectBot(item.botId, { focus: { streamId: item.streamId, replyToId: item.replyToId } })}
                      />
                    ) : (
                    <div
                      key={item.id}
                      data-message-id={item.id}
                      data-search-highlight={highlightedMessageId === item.id ? "true" : undefined}
                      className="gc-msg-anchor"
                    >
                      {messageLayouts.get(item.id)?.showTimeDivider && (
                        <div role="separator" className="mb-3 text-center text-[11px] text-fg-faint">{messageTimeLabel(item.createdAt)}</div>
                      )}
                      {renderMessage(item, index > 0 && "streamId" in visibleMessages[index - 1])}
                    </div>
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
                  </GroupTimeline>
                  <ComputerUseMiniWindow key={`${active.id}:${resolvedThreadId ?? ""}`} tasks={[
                    ...threadStatuses.flatMap(row => row.taskId ?
                      [{ id: row.taskId, status: row.status, label: botOf.get(row.botId)?.name }] : []),
                    ...threadWorkers.flatMap(worker => worker.taskId && worker.botId && worker.state !== "released" ?
                      [{ id: worker.taskId, status: worker.state, label: botOf.get(worker.botId)?.name }] : [])
                  ]} />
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
                      void collab.openGroup(active.id, resolvedThreadId ?? undefined).catch(() => {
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
                <div ref={decisionRef} tabIndex={-1} className={`gc-decision mx-auto w-[calc(100%-40px)] ${chatColumnMax(dockOpen)}`}>
                  {pendingPlanOptions && dismissedPlanMsgId !== pendingPlanOptions.messageId && (
                    <GroupPlanOptionsCard
                      key={pendingPlanOptions.messageId}
                      pending={pendingPlanOptions}
                      expandRequest={expandPlan}
                      authorName={(pendingPlanOptions.botId ? botOf.get(pendingPlanOptions.botId)?.name : undefined) ?? "成员"}
                      members={dispatchMembers}
                      selectedTargets={dispatchTargets}
                      isolation={active.isolation}
                      busy={sending}
                      disabled={disabled}
                      onDispatchOption={(option, targetBotIds, note) => void sendSelectedPlanOption(option, "task", note, targetBotIds)}
                      onReplyOption={(option, note) => void sendSelectedPlanOption(option, "chat", note, pendingPlanOptions.botId ? [pendingPlanOptions.botId] : undefined)}
                      onDismiss={() => setDismissedPlanMsgId(pendingPlanOptions.messageId)}
                    />
                  )}
                  <DecisionCard key={`${active.id}:${resolvedThreadId ?? ""}`} tasks={[
                    ...threadRequests.flatMap(({ request, label }) => isDockApproval(request)
                      ? [{ id: request.taskId, status: "waiting_approval", label, round: request.payload.round }] : []),
                    ...threadStatuses.flatMap(row => row.taskId
                      ? [{ id: row.taskId, status: row.status, label: botOf.get(row.botId)?.name }] : []),
                    ...threadWorkers.flatMap(worker => worker.taskId && worker.botId && worker.state !== "released"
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

                {(coordinator || runningBots.length > 0) && (
                  <div className="mb-1.5 flex items-center gap-2.5 px-2 text-[11.5px] text-fg-muted">
                    {coordinator && (
                      <button type="button" className="truncate rounded-md px-1 py-0.5 hover:bg-hover hover:text-fg" title="群总控与群规范" onClick={() => setSoulDialogOpen(true)} disabled={disabled}>
                        {coordinator.name.trim() === "总控" ? "总控" : "总控 · " + coordinator.name}{!coordinator.enabled && "（已暂停）"}
                      </button>
                    )}
                    {runningBots.length > 0 && (
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-fg" title="发送消息可调整执行中的任务">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-green" />
                        <span>{runningBots.length} 人执行中</span>
                      </span>
                    )}
                    {(plan.length > 0 || currentPlan) && (
                      <button type="button" className="ml-auto truncate rounded-md px-1.5 py-0.5 tabular-nums hover:bg-hover hover:text-fg"
                        onClick={() => setGroupView("board")} title="查看任务顺序与交付记录。在群内发送「暂停计划」「继续」或「取消计划」可控制后续派发。">
                        {decisionNeeded ? "待决定" : reviewBlocked ? "验收未通过" : planState === "completed" ? "验收通过" :
                          planState === "reviewing" ? "验收中" : planState === "cancelled" ? "已取消" :
                          !plan.length ? planState === "paused" ? "已暂停" : "执行中" :
                          `${planState === "paused" ? "已暂停" : "任务板"} · ${plan.filter(t => t.status === "completed").length}/${plan.length}`}
                      </button>
                    )}
                  </div>
                )}

                <div
                  className="gc-composer"
                  data-dragging={composerDragOver || undefined}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes("Files")) {
                      e.preventDefault();
                      setComposerDragOver(true);
                    }
                  }}
                  onDragLeave={() => setComposerDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setComposerDragOver(false);
                    const dropped = Array.from(e.dataTransfer.files ?? []);
                    if (dropped.length > 0) void appendImageFiles(dropped);
                  }}
                >
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept={GROUP_IMAGE_ACCEPT}
                    multiple
                    className="hidden"
                    aria-hidden="true"
                    tabIndex={-1}
                    onChange={(e) => {
                      const picked = Array.from(e.target.files ?? []);
                      if (picked.length > 0) void appendImageFiles(picked);
                      e.target.value = "";
                    }}
                  />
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
                      mode={autoMode.mode}
                      isolation={active.isolation}
                      coordinatorId={coordinator?.id}
                      disabled={disabled || sending || stoppingPlan}
                      onToggle={(botId) =>
                        setDispatchTargets((prev) => toggleDispatchTarget(prev, botId, dispatchMembers))
                      }
                      onToggleAll={() =>
                        setDispatchTargets((prev) => toggleAllDispatchTargets(prev, dispatchMembers))
                      }
                    />
                  )}
                  {replyTo && (
                    <div className="mb-2 flex items-center gap-2 rounded-xl bg-surface/85 px-2.5 py-1.5 text-[11.5px] text-fg-muted">
                      <Reply size={12} className="shrink-0 text-fg-faint" />
                      <span className="shrink-0 font-medium text-fg">回复 {replyTo.author}：</span>
                      <span className="min-w-0 flex-1 truncate">{replyTo.snippet}</span>
                      <button type="button" className={ICON_BTN} onClick={() => setReplyTo(null)}>
                        <X size={12} />
                      </button>
                    </div>
                  )}
                  <GroupAttachmentQueue
                    items={imageQueue}
                    notice={imageNotice}
                    disabled={disabled || sending || stoppingPlan}
                    onRemove={removeImageFromQueue}
                    onRetry={retryImageInQueue}
                    onDismissNotice={() =>
                      setImageNotices((prev) => {
                        if (!(groupDraftKey in prev)) return prev;
                        const rest = { ...prev };
                        delete rest[groupDraftKey];
                        return rest;
                      })
                    }
                  />

                  <PromptTextarea
                    fieldRef={textareaRef}
                    prediction={!reviewBlocked && !sending && !stoppingPlan && prefs.showSuggestedPrompts && sendMode === "chat" && !replyTo && !mentionQuery &&
                      !skillTrigger && !turnSkillIds.length && !imageQueue.length && !streamingList.length && !runningBots.length &&
                      !threadStatuses.some(row => ["running", "queued", "awaiting_approval", "waiting_input"].includes(row.status))
                        ? groupPrediction(active.id, messages.at(-1)) : null}
                    onAccept={(prompt) => { setText(prompt); setCursorPos(prompt.length); }}
                    rows={2}
                    className="max-h-[min(24vh,200px)] w-full resize-none oc-field-inner px-1 py-0.5 text-[14px] leading-[1.6] text-fg placeholder:text-fg-faint disabled:opacity-50"
                    placeholder={
                      runningBots.length > 0
                        ? (sendMode === "task"
                            ? "向运行中的成员追加新指令，或 @ 空闲成员并行开工…"
                            : "成员执行中，随时发送消息实时纠偏或调整后续方向…")
                        : reviewBlocked
                          ? decisionNeeded ? "请说明你的选择，例如「选 A，开始」…"
                            : !autoDispatchEnabled ? "开启自动派活后可继续处理剩余问题…"
                            : continuation === "verify" ? "发送「开始」只复测未通过项…"
                            : "发送「开始」处理剩余问题…"
                          : sendMode === "task"
                            ? "描述任务，@ 指定执行成员，可粘贴或添加图片…"
                            : coordinator
                              ? "输入需求，@ 指定成员，或直接粘贴截图/图片…"
                              : "输入消息，@ 提及成员，/ 调用技能，支持粘贴图片"
                    }
                    value={text}
                    disabled={disabled}
                    readOnly={sending || stoppingPlan}
                    onChange={(e) => {
                      setText(e.target.value);
                      setCursorPos(e.target.selectionStart ?? e.target.value.length);
                    }}
                    onPaste={handleComposerPaste}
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

                  <GroupComposerActions
                    task={sendMode === "task"} effectiveTask={autoMode.mode === "task"} autoSwitched={autoMode.autoSwitched}
                    coordinator={Boolean(coordinator)} automatic={autoDispatchEnabled}
                    saving={Boolean(daemonSettings.saving)} busy={sending} stoppingPlan={stoppingPlan} canStopPlan={canStopPlan}
                    disabled={disabled} empty={!submitState.canSend && !submitState.disabledReason}
                    sendDisabledReason={submitState.disabledReason}
                    imageCount={imageQueue.length}
                    imageMax={GROUP_IMAGE_MAX_COUNT}
                    uploadingImages={submitState.uploadingCount > 0}
                    canMention={activeBots.length > 0} canPick={dispatchMembers.filter(member => member.enabled).length > 1}
                    picking={targetsOpen || dispatchTargets.length > 0} selected={dispatchTargets.length}
                    onAttachImages={() => imageInputRef.current?.click()}
                    onMode={() => setSendMode(mode => mode === "task" ? "chat" : "task")}
                    onAuto={toggleAutoDispatch} onInsert={insertTrigger} onStopPlan={() => void stopPlan()} onSend={() => void submit()}
                    onPick={() => {
                      if (targetsOpen || dispatchTargets.length > 0) {
                        setTargetsOpen(false);
                        setDispatchTargets([]);
                      } else setTargetsOpen(true);
                    }}
                    permissions={permissions && <ExecutionPermissions {...permissions}
                      conversation={resolvedThreadId ? { kind: "groupThread", id: resolvedThreadId } : undefined}
                      disabled={permissions.disabled || sending || stoppingPlan} roots={activeProjectPaths} followUp={false} />}
                  />
                </div>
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
                先创建不同角色的 Bot，再把它们拉进同一个群聊：既可以随时轻量讨论方案，也能一键并行开工（默认直连当前分支，也支持按需开启 worktree 隔离）。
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
            } ${workspaceExpanded ? "inset-2" : "bottom-2 right-2 top-2 w-[min(480px,100%-1rem)] @min-[1020px]:static @min-[1020px]:m-2 @min-[1020px]:ml-0 @min-[1020px]:shrink-0"}`}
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
                    <div className="truncate text-[11px] text-fg-muted">{workspaceTab === "discussion" ? "群聊讨论" : selectedStatus?.label} · {workspaceTab === "work" && selectedStatus?.worker?.branchName || baseName(active.projectPath)}</div>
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
                  {(focusedTurn || workspaceTab === "discussion") && <button type="button" aria-pressed={workspaceTab === "discussion"}
                    onClick={() => { collab.closeWorker(); setWorkspaceTab("discussion"); }}
                    className={`rounded-lg px-2.5 py-1.5 ${workspaceTab === "discussion" ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover"}`}>群聊讨论</button>}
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
                {workspaceTab === "discussion" && (
                  <GroupDiscussionDetail key={`${focusedBot.id}:${focusedTurn?.replyToId ?? inspectedBot?.focus?.messageId}`}
                    groupId={resolvedThreadId ?? active.id} projectPath={active.projectPath} store={collab.streams} turn={focusedTurn}
                    onExpand={workspaceExpanded ? undefined : () => setWorkspaceExpanded(true)} />
                )}
                {workspaceTab === "work" && (
                  <BotSandboxDrawer
                    key={`${active.id}:${focusedBot.id}`}
                    embedded
                    bot={focusedBot}
                    collab={collab}
                    messages={messages}
                    botWorkers={groupWorkers.filter((worker) => worker.botId === focusedBot.id)}
                    initialWorkerId={inspectedBot?.workerId ?? selectedStatus?.worker?.id}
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
          initialProjectPath={creation.projectPath}
          projects={projects}
          onAddProject={onAddProject}
          onClose={() => setCreation(null)}
          onCreate={async ({ name, projectPath, projectPaths, isolation, memberIds }) => {
            const g = await collab.createGroup({ name, projectPath, projectPaths, isolation, memberIds });
            setCreation(null);
            setMode("chat");
            setGroupView("messages");
            setSendMode("chat");
            setActiveId(g.id);
          }}
        />
      )}

      {active && (
        <GroupProjectsDialog
          open={projectsEditOpen}
          mode="edit"
          groupName={active.name}
          projects={projects}
          initialPaths={activeProjectPaths}
          onAddProject={onAddProject}
          onClose={() => setProjectsEditOpen(false)}
          onConfirm={async (nextPaths) => {
            await collab.updateGroupProjects(active.id, nextPaths);
            setProjectsEditOpen(false);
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

      {active && (
        <GroupInfoPanel
          open={infoPanelOpen}
          group={active}
          members={activeBots}
          teamRows={teamRows}
          coordinatorId={coordinator?.id}
          projectPaths={activeProjectPaths}
          tasks={threadBoardTasks}
          plan={plan}
          reviewBlocked={reviewBlocked}
          decisionNeeded={decisionNeeded}
          decisionLabel={pendingGate ? pendingGate.question : undefined}
          changeCount={groupChangeCount}
          workerCount={groupWorkers.length}
          activeWorkerCount={activeWorkers.length}
          disabled={disabled}
          isolationBusy={isolationBusy}
          initialRenaming={infoPanelRenaming}
          onClose={closeGroupInfo}
          onRenameGroup={handleRenameGroup}
          onManageMembers={() => setMembersOpen(true)}
          onInspectMember={openMember}
          onOpenBoard={() => changeView("board")}
          onOpenChanges={() => changeView("changes")}
          onOpenDecision={openDecision}
          onOpenSoul={() => setSoulDialogOpen(true)}
          onOpenHandoff={() => setHandoff({ groupId: active.id })}
          onOpenProjects={() => setProjectsEditOpen(true)}
          onSwitchIsolation={handleSwitchIsolation}
          onOpenWorkers={() => setWorkersOpen(true)}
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
