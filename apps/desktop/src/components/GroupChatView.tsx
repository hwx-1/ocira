import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  Bot,
  Check,
  Eye,
  EyeOff,
  GitBranch,
  LayoutGrid,
  ListChecks,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Reply,
  Send,
  Trash2,
  UserPlus,
  Users,
  X,
  Zap
} from "lucide-react";
import type { CollabApi, GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";
import { usePrefs } from "../hooks/usePrefs";
import { shouldSendPrompt } from "../lib/shortcuts";
import { ThinkingRow, WorkingIndicator } from "./thread/ThreadPrimitives";
import { WorkerDrawer } from "./WorkerDrawer";
import { RunsPanel } from "./RunsPanel";
import { GroupVisualBoard } from "./visual/GroupVisualBoard";
import { GroupBoardPanel } from "./GroupBoardPanel";
import { GroupCreateDialog, GroupMembersDialog } from "./GroupDialogs";
import { BotAvatar } from "./BotAvatar";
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
  interrupted: "bg-active text-fg-muted"
};

/** worker 状态在群成员状态机之上多一个 released */
const WORKER_STATE_LABEL: Record<WorkerState, string> = { ...STATE_LABEL, released: "已释放" };
const WORKER_STATE_DOT: Record<WorkerState, string> = { ...STATE_DOT, released: "bg-fg-faint" };

const INPUT =
  "w-full rounded-lg border border-line-strong bg-surface px-2 py-1.5 text-xs text-fg outline-none focus:border-amber-border";
const ICON_BTN =
  "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const AVATAR = "inline-flex h-5 w-5 flex-none items-center justify-center rounded-md bg-active text-xs";
const PRIMARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const SECONDARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12.5px] font-medium text-fg-muted hover:bg-hover disabled:opacity-50";

interface GroupChatViewProps {
  collab: CollabApi;
  creation: { botId?: string } | null;
  setCreation: (options: { botId?: string } | null) => void;
  projects: ProjectInfo[];
  approvals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onOpenTask: (taskId: string) => void;
  disabled: boolean;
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

/** 流式输出平滑打字机揭示 */
function useTypewriter(text: string, animate: boolean) {
  const [shown, setShown] = useState(() => (animate ? "" : text));
  const textRef = useRef(text);
  const shownRef = useRef(shown);
  textRef.current = text;
  shownRef.current = shown;

  useEffect(() => {
    if (!animate) {
      setShown(text);
      return;
    }
    let frame = 0;
    const step = () => {
      const target = textRef.current;
      const cur = shownRef.current;
      if (cur.length < target.length) {
        const lag = target.length - cur.length;
        const nextLen = Math.min(target.length, cur.length + Math.max(1, Math.ceil(lag / 4)));
        const next = target.slice(0, nextLen);
        shownRef.current = next;
        setShown(next);
      } else if (cur !== target) {
        shownRef.current = target;
        setShown(target);
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [animate]);

  return animate ? shown : text;
}

function GroupStreamingMessageCard({
  item,
  bot
}: {
  item: GroupChatStreamItem;
  bot?: BotInfo;
}) {
  const shown = useTypewriter(item.content, true);
  const waiting = !item.content;
  return (
    <div className="group mx-auto flex w-full max-w-[780px] items-start gap-2.5">
      <BotAvatar avatar={bot?.avatar} size="md" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-2">
          <span className="text-xs font-semibold text-fg">{bot?.name ?? "机器人"}</span>
          {item.modelId && (
            <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
              {item.modelId}
            </span>
          )}
          <span className="inline-flex items-center gap-1 rounded-full bg-green-bg px-1.5 py-px text-[10px] font-medium text-green">
            <Loader2 size={10} className="animate-spin" />
            {item.thinking && waiting ? "思考中" : "回复中"}
          </span>
        </div>
        {item.thinking && (
          <div className="mb-1.5">
            <ThinkingRow text={item.thinking} live={waiting} durationMs={waiting ? undefined : item.thinkingDurationMs} />
          </div>
        )}
        {waiting && (
          <WorkingIndicator label={item.thinking ? "正在思考" : "正在生成回复"} startedAt={item.startedAt} />
        )}
        {shown && (
          <div className="text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap text-fg">
            {shown}
            <span className="ml-0.5 inline-block h-[14px] w-[2px] animate-pulse bg-fg/70 align-middle" />
          </div>
        )}
      </div>
    </div>
  );
}

function GroupTaskSessionCard({
  dispatch,
  bot,
  stream,
  taskMessages,
  onOpenTask,
  onReply
}: {
  dispatch: { botId: string; botName: string; workerId: string; taskId: string; status: string };
  bot?: BotInfo;
  stream?: GroupTaskStreamItem;
  taskMessages: GroupMessageView[];
  onOpenTask: (taskId: string) => void;
  onReply: (author: string, snippet: string, messageId: number) => void;
}) {
  const resultMsg = [...taskMessages].reverse().find((m) => m.kind === "result");
  const progressMsgs = taskMessages.filter((m) => m.kind === "progress");
  const latestProgress = progressMsgs.at(-1);
  const status: GroupMemberState = resultMsg
    ? ((resultMsg.meta?.status as GroupMemberState) ?? "completed")
    : stream?.status ?? (dispatch.status === "failed" ? "failed" : "running");
  const isRunning = status === "running" || status === "queued";
  const finalResult = typeof resultMsg?.meta?.result === "string" ? resultMsg.meta.result : undefined;
  const displayOutput = finalResult ?? stream?.output ?? "";
  const shownOutput = useTypewriter(displayOutput, isRunning && Boolean(stream?.output));
  const branch = stream?.branch ?? (progressMsgs.find((m) => typeof m.meta?.branch === "string")?.meta?.branch as string | undefined);
  const name = bot?.name ?? dispatch.botName;

  return (
    <div className="rounded-xl border border-line/70 bg-surface/90 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <BotAvatar avatar={bot?.avatar} size="sm" title={name} />
        <span className="text-xs font-semibold text-fg">{name}</span>
        <span className={`${CHIP} ${STATE_CHIP[status] ?? STATE_CHIP.running}`}>
          {isRunning && <Loader2 size={10} className="mr-1 inline animate-spin" />}
          {STATE_LABEL[status] ?? status}
        </span>
        {branch && (
          <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 font-code text-[10px] text-fg-faint">
            <GitBranch size={10} />
            {branch}
          </span>
        )}
        <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">{dispatch.taskId}</span>
        <div className="ml-auto flex items-center gap-1.5">
          {resultMsg && (
            <button
              type="button"
              className="inline-flex items-center gap-0.5 rounded-full bg-subtle px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
              onClick={() => onReply(name, (finalResult || resultMsg.content).slice(0, 120), resultMsg.id)}
            >
              <Reply size={11} /> 引用接力
            </button>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-full bg-subtle px-2.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
            onClick={() => onOpenTask(dispatch.taskId)}
          >
            查看详情
          </button>
        </div>
      </div>

      {stream?.phase && isRunning && (
        <div className="mt-1.5 text-[11.5px] text-fg-muted">
          {stream.nodeTitle ? `${stream.nodeTitle} · ` : ""}{stream.phase}
        </div>
      )}

      {stream?.thinking && (
        <div className="mt-2">
          <ThinkingRow
            text={stream.thinking}
            live={isRunning && !displayOutput}
            durationMs={isRunning && !displayOutput ? undefined : stream.thinkingDurationMs}
          />
        </div>
      )}

      {!stream?.thinking && isRunning && !displayOutput && (
        <div className="mt-2">
          <WorkingIndicator
            label={latestProgress?.content || "正在独立 worktree 中执行任务"}
            startedAt={stream?.thinkingStartedAt ?? undefined}
          />
        </div>
      )}

      {progressMsgs.length > 0 && (
        <div className="mt-2 flex flex-col gap-1 border-l-2 border-line pl-2.5 text-[11px] text-fg-muted">
          {progressMsgs.slice(-4).map((pm) => (
            <div key={pm.id} className="truncate">
              {pm.content}
            </div>
          ))}
        </div>
      )}

      {shownOutput && (
        <div className="mt-2 max-h-60 overflow-y-auto rounded-lg bg-subtle/60 px-3 py-2 text-[12.5px] leading-6 break-words whitespace-pre-wrap text-fg">
          {shownOutput}
          {isRunning && <span className="ml-0.5 inline-block h-[13px] w-[2px] animate-pulse bg-fg/70 align-middle" />}
        </div>
      )}

      {!shownOutput && resultMsg && status === "failed" && (
        <div className="mt-2 rounded-lg bg-red-bg/60 px-2.5 py-1.5 text-[11.5px] text-red">
          {resultMsg.content}
        </div>
      )}
    </div>
  );
}

/** Orca Bot Group 式群聊：支持「轻量多 Bot 并发讨论」与「独立 worktree 并行派活」双模式 */
export function GroupChatView({ collab, creation, setCreation, projects, approvals, approvalBusy, onResolve, onOpenTask, disabled }: GroupChatViewProps) {
  const { prefs } = usePrefs();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mode, setMode] = useState<"chat" | "runs">("chat");
  const [groupView, setGroupView] = useState<"messages" | "visual" | "board">("messages");
  const [sendMode, setSendMode] = useState<"chat" | "task" | "board">("chat");
  const [showProgress, setShowProgress] = useState(true);
  const [membersOpen, setMembersOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [replyTo, setReplyTo] = useState<{ id: number; author: string; snippet: string } | null>(null);

  const [text, setText] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const active = collab.groups.find((g) => g.id === activeId) ?? null;
  const messages = activeId ? collab.messages[activeId] ?? [] : [];
  const streamingList = activeId ? collab.streamingMessages[activeId] ?? [] : [];
  const statuses = activeId ? collab.statuses[activeId] ?? [] : [];
  const boardTasks = activeId ? collab.boardTasks[activeId] ?? [] : [];
  const groupWorkers = useMemo(
    () => (activeId ? collab.workers.filter((w) => w.groupId === activeId) : []),
    [collab.workers, activeId]
  );
  const botOf = useMemo(() => new Map(collab.bots.map((b) => [b.id, b])), [collab.bots]);
  const pendingApprovalIds = useMemo(() => new Set(approvals.map((a) => a.approvalId)), [approvals]);

  const activeBots = useMemo(
    () => (active ? active.memberIds.map((id) => botOf.get(id)).filter((b): b is BotInfo => Boolean(b)) : []),
    [active, botOf]
  );

  const runningBots = useMemo(
    () =>
      statuses
        .filter((s) => s.status === "running" || s.status === "queued")
        .map((s) => botOf.get(s.botId))
        .filter((b): b is BotInfo => Boolean(b)),
    [statuses, botOf]
  );

  // 解析光标前的 @xxx 触发自动补全
  const mentionQuery = useMemo(() => {
    const before = text.slice(0, cursorPos);
    const m = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (!m) return null;
    return { query: m[1], start: before.length - m[1].length - 1, end: cursorPos };
  }, [text, cursorPos]);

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
    if (!activeId && collab.groups.length > 0) setActiveId(collab.groups[0].id);
  }, [collab.groups, activeId]);

  useEffect(() => {
    setReplyTo(null);
    setRenaming(false);
    setSendError(null);
    if (activeId) {
      void collab.openGroup(activeId).catch(() => undefined);
      void collab.refreshWorkers().catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streamingList.length, activeId, runningBots.length]);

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

  const submit = async () => {
    if (!activeId || !text.trim() || sending || disabled) return;
    setSending(true);
    setSendError(null);
    try {
      await collab.sendGroupMessage(activeId, text.trim(), {
        mode: sendMode,
        replyToId: replyTo?.id
      });
      setText("");
      setReplyTo(null);
      if (sendMode !== "chat") void collab.refreshWorkers().catch(() => undefined);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const { batchedTaskIds, taskMessagesMap } = useMemo(() => {
    const taskIds = new Set<string>();
    const map = new Map<string, GroupMessageView[]>();
    for (const m of messages) {
      if (m.meta?.taskSessionBatch === true && Array.isArray(m.meta.dispatches)) {
        for (const d of m.meta.dispatches as Array<{ taskId?: string }>) {
          if (d?.taskId) taskIds.add(d.taskId);
        }
      }
      if (m.taskId && (m.kind === "progress" || m.kind === "result")) {
        const list = map.get(m.taskId) ?? [];
        list.push(m);
        map.set(m.taskId, list);
      }
    }
    return { batchedTaskIds: taskIds, taskMessagesMap: map };
  }, [messages]);

  const visibleMessages = useMemo(
    () =>
      messages.filter((m) => {
        if (m.taskId && batchedTaskIds.has(m.taskId) && (m.kind === "progress" || m.kind === "result")) {
          return false;
        }
        if (!showProgress && m.kind === "progress") return false;
        return true;
      }),
    [messages, showProgress, batchedTaskIds]
  );

  const renderMessage = (m: GroupMessageView) => {
    const bot = m.botId ? botOf.get(m.botId) : undefined;
    const authorName = m.sender === "user" ? "我" : bot?.name ?? "系统";
    const metaReply = m.meta?.replyTo as { id?: number; author?: string; snippet?: string } | undefined;

    if (m.kind === "text" && m.sender === "user") {
      const msgMode = m.meta?.mode === "chat" ? "chat" : m.meta?.mode === "task" ? "task" : m.meta?.mode === "board" ? "board" : null;
      return (
        <div className="group mx-auto flex w-full max-w-[780px] flex-col items-end gap-1" key={m.id}>
          {metaReply?.snippet && (
            <div className="max-w-[80%] rounded-lg border-l-2 border-accent/60 bg-subtle/70 px-2.5 py-1 text-[11px] text-fg-muted">
              <span className="font-medium text-fg">{metaReply.author ?? "引用"}：</span>
              <span className="line-clamp-1">{metaReply.snippet}</span>
            </div>
          )}
          <div className="flex items-end gap-1.5">
            <button
              type="button"
              className="mb-1 opacity-0 transition-opacity group-hover:opacity-100 rounded p-1 text-fg-faint hover:bg-hover hover:text-fg"
              title="引用回复"
              onClick={() => setReplyTo({ id: m.id, author: authorName, snippet: m.content.slice(0, 120) })}
            >
              <Reply size={12} />
            </button>
            <div className="rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap">
              {renderMentionText(m.content)}
            </div>
          </div>
          <div className="flex items-center gap-1.5 pr-1 text-[10.5px] text-fg-faint">
            {msgMode && (
              <span className="rounded-full bg-subtle px-1.5 py-px text-[10px]">
                {msgMode === "chat" ? "讨论" : msgMode === "board" ? "认领" : "派活"}
              </span>
            )}
            <span>{relativeTime(m.createdAt)}</span>
          </div>
        </div>
      );
    }

    if (m.kind === "text" && m.sender === "bot") {
      const modelId = typeof m.meta?.modelId === "string" ? m.meta.modelId : "";
      const thinkingText = typeof m.meta?.thinking === "string" ? m.meta.thinking : "";
      const thinkingDurationMs = typeof m.meta?.thinkingDurationMs === "number" ? m.meta.thinkingDurationMs : undefined;
      return (
        <div className="group mx-auto flex w-full max-w-[780px] items-start gap-2.5" key={m.id}>
          <BotAvatar avatar={bot?.avatar} size="md" className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex items-center gap-2">
              <span className="text-xs font-semibold text-fg">{bot?.name ?? "机器人"}</span>
              {modelId && (
                <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
                  {modelId}
                </span>
              )}
              <span className="text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
              <div className="ml-auto flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
                  onClick={() => setReplyTo({ id: m.id, author: bot?.name ?? "机器人", snippet: m.content.slice(0, 120) })}
                >
                  <Reply size={11} /> 回复
                </button>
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
            {thinkingText && (
              <div className="mb-1.5">
                <ThinkingRow text={thinkingText} live={false} durationMs={thinkingDurationMs} />
              </div>
            )}
            <div className="text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap text-fg">
              {renderMentionText(m.content)}
            </div>
          </div>
        </div>
      );
    }

    if (m.kind === "text" && m.sender === "system" && m.meta?.taskSessionBatch === true && Array.isArray(m.meta.dispatches)) {
      const dispatches = m.meta.dispatches as Array<{ botId: string; botName: string; workerId: string; taskId: string; status: string }>;
      const batchPrompt = typeof m.meta.prompt === "string" ? m.meta.prompt : "";
      return (
        <div className="mx-auto my-2 w-full max-w-[780px] rounded-2xl border border-line bg-subtle/45 p-3.5" key={m.id}>
          <div className="mb-2.5 flex items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2.5 py-0.5 text-[11px] font-semibold text-fg">
              <Zap size={12} className="text-amber" />
              群聊并发任务会话框
            </span>
            <span className="text-[11px] text-fg-muted">{dispatches.length} 位成员独立 worktree 并发执行</span>
            <span className="ml-auto text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
          </div>
          {batchPrompt && (
            <div className="mb-2.5 truncate rounded-lg bg-surface/70 px-2.5 py-1.5 text-[11.5px] text-fg-muted">
              任务目标：{batchPrompt}
            </div>
          )}
          <div className="flex flex-col gap-2">
            {dispatches.map((d) => (
              <GroupTaskSessionCard
                key={d.taskId}
                dispatch={d}
                bot={botOf.get(d.botId)}
                stream={collab.groupTaskStreams[d.taskId]}
                taskMessages={taskMessagesMap.get(d.taskId) ?? []}
                onOpenTask={onOpenTask}
                onReply={(author, snippet, messageId) => setReplyTo({ id: messageId, author, snippet })}
              />
            ))}
          </div>
        </div>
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
        <div className="mx-auto my-0.5 flex w-full max-w-[780px] items-center gap-1.5 rounded-lg bg-subtle/70 px-2.5 py-1 text-xs text-fg-muted" key={m.id}>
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
      const tone = action === "failed" || action === "cancelled" ? "text-red" : action === "completed" ? "text-green" : "text-fg-muted";
      return (
        <div className="mx-auto my-0.5 flex w-full max-w-[780px] items-start gap-1.5 rounded-lg border border-line bg-subtle/60 px-2.5 py-1.5 text-xs" key={m.id}>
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
            <div className="mt-0.5 whitespace-pre-wrap break-words text-fg-muted">{m.content}</div>
            {output && (
              <p className="mt-1 max-h-40 overflow-y-auto leading-6 whitespace-pre-wrap break-words text-fg">{output}</p>
            )}
          </div>
        </div>
      );
    }

    if (m.kind === "result") {
      const status = (m.meta?.status as GroupMemberState) ?? "completed";
      const result = typeof m.meta?.result === "string" ? m.meta.result : undefined;
      return (
        <div className="group mx-auto my-1.5 w-full max-w-[780px] rounded-xl bg-subtle/70 px-3.5 py-2.5 text-[12.5px]" key={m.id}>
          <div className="flex items-center gap-1.5">
            <BotAvatar avatar={bot?.avatar} size="sm" title={bot?.name} />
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
          {result && <p className="mt-2 max-h-60 overflow-y-auto leading-6 break-words whitespace-pre-wrap text-fg">{result}</p>}
        </div>
      );
    }

    // approval 块
    const approvalId = String(m.meta?.approvalId ?? "");
    const pending = pendingApprovalIds.has(approvalId);
    const busy = approvalBusy[approvalId];
    return (
      <div className="mx-auto my-1.5 w-full max-w-[780px] rounded-xl bg-amber-bg p-3.5" key={m.id}>
        <div className="mb-1.5 flex items-center gap-1.5">
          <BotAvatar avatar={bot?.avatar} size="sm" />
          <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
          <span className={`${CHIP} bg-surface text-amber`}>等待人工审批</span>
          <div className="flex-1" />
          <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
        <div className="text-xs leading-[1.6] whitespace-pre-wrap text-fg-muted">{m.content}</div>
        {m.meta?.command && <code className="mt-1.5 block rounded-md bg-surface/80 px-2 py-1 font-code text-[11.5px] text-fg-muted">$ {m.meta.command}</code>}
        {pending ? (
          <div className="mt-2 flex gap-1.5">
            <button type="button" className={PRIMARY_BTN} disabled={Boolean(busy)} onClick={() => onResolve(approvalId, true)}>
              {busy === "approve" ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              允许执行
            </button>
            <button type="button" className={SECONDARY_BTN} disabled={Boolean(busy)} onClick={() => onResolve(approvalId, false)}>
              {busy === "reject" ? <Loader2 size={13} className="animate-spin" /> : <X size={13} />}
              拒绝
            </button>
          </div>
        ) : (
          <div className="mt-1.5 text-xs text-fg-faint">审批已处理</div>
        )}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-surface">
      {/* 左侧群聊列表 */}
      <div className="flex w-[240px] shrink-0 flex-col border-r border-line bg-sidebar max-[900px]:w-[190px]">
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

      {mode === "runs" ? (
        <RunsPanel collab={collab} projects={projects} />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col">
          {active ? (
            <>
              {/* 顶部 Header */}
              <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
                <GroupFaces memberIds={active.memberIds} botOf={botOf} />
                {renaming ? (
                  <input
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
                <span className={`${CHIP} bg-active text-fg-muted`}>{baseName(active.projectPath)}</span>
                {active.isolation === "worktree" && (
                  <span className={`${CHIP} hidden bg-active text-fg-muted sm:inline-flex`}>
                    <GitBranch size={11} /> worktree
                  </span>
                )}
                <div className="flex-1" />
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-subtle px-2 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
                  title={showProgress ? "隐藏任务中间进度条" : "显示任务中间进度条"}
                  onClick={() => setShowProgress((v) => !v)}
                >
                  {showProgress ? <Eye size={12} /> : <EyeOff size={12} />}
                  <span className="hidden md:inline">{showProgress ? "进度" : "已隐藏进度"}</span>
                </button>
                <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-subtle p-0.5 text-[11.5px]">
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                      groupView === "messages" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                    }`}
                    onClick={() => setGroupView("messages")}
                  >
                    <MessageSquare size={11} />
                    <span>消息</span>
                  </button>
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                      groupView === "visual" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                    }`}
                    onClick={() => setGroupView("visual")}
                  >
                    <LayoutGrid size={11} />
                    <span>协作视图</span>
                  </button>
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                      groupView === "board" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                    }`}
                    onClick={() => setGroupView("board")}
                  >
                    <ListChecks size={11} />
                    <span>任务板</span>
                    {boardTasks.some((t) => t.status === "open") && (
                      <span className="rounded-full bg-accent/15 px-1 text-[10px] text-accent">
                        {boardTasks.filter((t) => t.status === "open").length}
                      </span>
                    )}
                  </button>
                </div>
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-subtle px-2.5 text-[11.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg"
                  onClick={() => setMembersOpen(true)}
                >
                  <UserPlus size={12} />
                  <span>成员 ({active.memberIds.length})</span>
                </button>
                <button
                  type="button"
                  className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-red"
                  title="删除群聊（不删除机器人与任务）"
                  onClick={() => {
                    if (!window.confirm(`确定删除群聊「${active.name}」吗？（不会删除 Bot 和历史任务）`)) return;
                    void collab.deleteGroup(active.id);
                    setActiveId(null);
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>

              {/* 成员实时状态栏（点击可快速 @TA） */}
              <div className="flex flex-wrap items-center gap-1.5 px-4 py-1.5">
                {active.memberIds.length === 0 && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
                    onClick={() => setMembersOpen(true)}
                  >
                    <Plus size={12} /> 群内还没有 Bot，点击添加成员
                  </button>
                )}
                {active.memberIds.map((id) => {
                  const bot = botOf.get(id);
                  const st = statuses.find((s) => s.botId === id);
                  const state = st?.status ?? "idle";
                  return (
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full bg-subtle px-2.5 py-0.5 text-xs text-fg-muted"
                      key={id}
                      title={bot?.persona || bot?.name}
                    >
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 hover:text-fg"
                        title={`点击 @${bot?.name ?? id}`}
                        onClick={() => bot && appendMention(bot.name)}
                      >
                        <BotAvatar avatar={bot?.avatar} size="sm" />
                        <span className="max-w-[120px] truncate">{bot?.name ?? id}</span>
                      </button>
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATE_DOT[state]}`} />
                      <span className="text-[10.5px] text-fg-faint">{STATE_LABEL[state]}</span>
                      {st?.taskId && (state === "running" || state === "awaiting_approval") && (
                        <button type="button" className={ICON_BTN} title="打开当前任务" onClick={() => onOpenTask(st.taskId!)}>
                          <Send size={10} />
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>

              {/* 活跃 Worker 条 */}
              {groupWorkers.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-4 py-1.5">
                  <span className="text-[11px] text-fg-faint">Worker（点击打开详情）：</span>
                  {groupWorkers.map((w) => {
                    const bot = w.botId ? botOf.get(w.botId) : undefined;
                    const selected = w.id === collab.openWorkerId;
                    return (
                      <button
                        type="button"
                        key={w.id}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs ${
                          selected ? "border-amber-border bg-amber-bg text-fg" : "border-line bg-surface text-fg-muted hover:bg-hover"
                        }`}
                        title={`${w.id} · 第 ${w.round} 轮 · 排队 ${w.queuedInstructions}${w.paused ? " · 队列已暂停" : ""}`}
                        onClick={() => void collab.openWorker(w.id)}
                      >
                        <BotAvatar avatar={bot?.avatar} size="sm" />
                        <span className="max-w-[120px] truncate">{bot?.name ?? w.id}</span>
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${WORKER_STATE_DOT[w.state]}`} />
                        <span className="text-[10.5px] text-fg-faint">{WORKER_STATE_LABEL[w.state]}</span>
                        {w.queuedInstructions > 0 && <span className="text-[10.5px] text-fg-faint">+{w.queuedInstructions}</span>}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* 消息流 / 协作可视化视图 / 任务板 */}
              {groupView === "visual" ? (
                <GroupVisualBoard
                  group={active}
                  bots={collab.bots}
                  statuses={statuses}
                  workers={collab.workers}
                  messages={messages}
                  openWorkerId={collab.openWorkerId}
                  onOpenWorker={(workerId) => void collab.openWorker(workerId)}
                  onOpenTask={onOpenTask}
                />
              ) : groupView === "board" ? (
                <GroupBoardPanel
                  tasks={boardTasks}
                  bots={collab.bots}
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
                  onDispatch={async () => {
                    await collab.sendGroupMessage(active.id, "请从群任务板认领一条与你职责最匹配的任务，执行并在群里汇报进展。", {
                      mode: "board"
                    });
                    void collab.refreshWorkers().catch(() => undefined);
                  }}
                  onOpenTask={onOpenTask}
                />
              ) : (
                <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-5 pb-3" ref={scrollRef}>
                  {visibleMessages.length === 0 && (
                    <div className="m-auto flex flex-col items-center gap-2.5 text-center text-fg-faint">
                      <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-active text-fg-muted">
                        <Bot size={24} />
                      </span>
                      <h3 className="m-0 text-base font-semibold text-fg">群聊已就绪</h3>
                      <p className="m-0 max-w-[420px] text-[12px] leading-[1.7]">
                        切换下方「群聊讨论」让多位 Bot 并发交流观点，或切到「并行派活」在独立 worktree 中并发写代码；输入 <code className="rounded bg-active px-1">@</code> 可随时自动补全定向接力。
                      </p>
                    </div>
                  )}
                  {visibleMessages.map(renderMessage)}
                  {streamingList.map((item) => (
                    <GroupStreamingMessageCard key={item.streamId} item={item} bot={botOf.get(item.botId)} />
                  ))}
                  {runningBots.length > 0 && streamingList.length === 0 && (
                    <div className="mx-auto flex w-full max-w-[780px] flex-wrap items-center gap-1.5 px-1 py-1 text-xs text-fg-muted">
                      <Loader2 size={13} className="shrink-0 animate-spin text-green" />
                      {runningBots.map((b) => (
                        <span key={b.id} className="inline-flex items-center gap-1">
                          <BotAvatar avatar={b.avatar} size="xs" />
                          <span>{b.name}</span>
                        </span>
                      ))}
                      <span>正在思考或工作中…</span>
                    </div>
                  )}
                </div>
              )}

              {sendError && (
                <div className="mx-auto mb-1 w-[calc(100%-44px)] max-w-[780px] rounded-[10px] border border-red/30 bg-red-bg px-3 py-2 text-[12px] text-red">
                  {sendError}
                </div>
              )}

              {/* 底部输入区：@ 自动补全浮层 + 引用回复条 + 双模式切换 */}
              <div className="relative mx-auto mt-1 mb-4 w-[calc(100%-44px)] max-w-[780px]">
                {/* @ 自动补全弹窗 */}
                {mentionQuery && mentionOptions.length > 0 && (
                  <div className="absolute right-0 bottom-full left-0 z-20 mb-1.5 max-h-[220px] overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-[0_12px_36px_rgba(0,0,0,0.18)]">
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

                <div className="rounded-[20px] border border-line bg-subtle/75 px-3 pt-2.5 pb-2 transition-colors focus-within:border-line-strong focus-within:bg-surface">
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

                  <textarea
                    ref={textareaRef}
                    rows={2}
                    className="max-h-[200px] w-full resize-none border-0 bg-transparent px-1 py-0.5 text-[13px] leading-[1.6] text-fg outline-none placeholder:text-fg-faint disabled:opacity-50"
                    placeholder={
                      sendMode === "chat"
                        ? "在群里发起讨论，输入 @ 指定成员（如 @all 或某个 Bot）…"
                        : sendMode === "board"
                          ? "让群内 Bot 各自从任务板认领一条任务并执行（先在「任务板」发布任务）…"
                          : "向群里派发代码/命令任务（每个 Bot 自动在独立 worktree 中并行开工）…"
                    }
                    value={text}
                    disabled={disabled}
                    onChange={(e) => {
                      setText(e.target.value);
                      setCursorPos(e.target.selectionStart ?? e.target.value.length);
                    }}
                    onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? text.length)}
                    onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? text.length)}
                    onKeyDown={(e) => {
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
                      if (shouldSendPrompt(e.nativeEvent, prefs.sendShortcut, text)) {
                        e.preventDefault();
                        void submit();
                      }
                    }}
                  />

                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    {/* 双模式切换胶囊 */}
                    <div className="inline-flex items-center rounded-full bg-hover/70 p-0.5 text-[11px]">
                      <button
                        type="button"
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium transition-colors ${
                          sendMode === "chat"
                            ? "bg-surface text-fg shadow-2xs"
                            : "text-fg-muted hover:text-fg"
                        }`}
                        title="轻量快速讨论：按顺序让群内 Bot 直接回复观点，不建 worktree"
                        onClick={() => setSendMode("chat")}
                      >
                        <MessageSquare size={11} />
                        <span>群聊讨论</span>
                      </button>
                      <button
                        type="button"
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium transition-colors ${
                          sendMode === "task"
                            ? "bg-surface text-fg shadow-2xs"
                            : "text-fg-muted hover:text-fg"
                        }`}
                        title="并行派活：每个目标 Bot 启动独立 Git worktree Worker 写代码/跑命令"
                        onClick={() => setSendMode("task")}
                      >
                        <Zap size={11} />
                        <span>并行派活</span>
                      </button>
                      <button
                        type="button"
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium transition-colors ${
                          sendMode === "board"
                            ? "bg-surface text-fg shadow-2xs"
                            : "text-fg-muted hover:text-fg"
                        }`}
                        title="任务板认领：每个目标 Bot 先从任务板认领一条任务（先到先得），再在独立 worktree 执行并向群里汇报"
                        onClick={() => setSendMode("board")}
                      >
                        <ListChecks size={11} />
                        <span>任务板认领</span>
                      </button>
                    </div>

                    {/* 快捷 @ 按钮 */}
                    {activeBots.slice(0, 5).map((bot) => (
                      <button
                        type="button"
                        key={bot.id}
                        className="flex h-6 min-w-0 max-w-[160px] items-center gap-1 rounded-full px-2 text-[11px] text-fg-muted hover:bg-hover disabled:opacity-50"
                        title={`定向 @${bot.name}`}
                        disabled={disabled}
                        onClick={() => appendMention(bot.name)}
                      >
                        <AtSign size={11} />
                        <span className="truncate">{bot.name}</span>
                      </button>
                    ))}

                    <div className="flex-1" />
                    <button
                      type="button"
                      className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90 disabled:bg-active disabled:text-fg-faint"
                      disabled={!text.trim() || sending || disabled}
                      title={
                        sendMode === "chat" ? "发送群聊讨论" : sendMode === "board" ? "让 Bot 认领任务板任务" : "派发并行任务"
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

      {collab.openWorkerId && (
        <WorkerDrawer
          collab={collab}
          workerId={collab.openWorkerId}
          onClose={collab.closeWorker}
          onOpenTask={onOpenTask}
        />
      )}
    </div>
  );
}
