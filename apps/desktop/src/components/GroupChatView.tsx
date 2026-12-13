import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleX,
  Cpu,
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
  Terminal,
  Trash2,
  UserPlus,
  Users,
  X,
  Zap
} from "lucide-react";
import type { LocalSkillView } from "@myagent/protocol-sdk";
import type { CollabApi, GroupChatStreamItem, GroupTaskStepItem, GroupTaskStreamItem } from "../hooks/useCollab";
import { extractStructuredSteps, useTaskDetailStream } from "../hooks/useTaskDetailStream";
import { usePrefs } from "../hooks/usePrefs";
import { shouldSendPrompt } from "../lib/shortcuts";
import { detectSummonTrigger, rankSummonSkills, resolveInlineSummons, stripSummonTrigger } from "../lib/summon-invocation";
import { SummonMenu, TurnSkillBadges } from "./SummonMenu";
import { ActivityLog } from "./thread/ActivityLog";
import { splitFinalAnswer } from "./thread/activity-model";
import { Markdown } from "./thread/Markdown";
import { ThinkingRow, WorkingIndicator } from "./thread/ThreadPrimitives";
import { BotSandboxDrawer } from "./BotSandboxDrawer";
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

const ORCHESTRATOR_MARKER_RE =
  /^\s*(?:🧠\s*\[主控强模型\]|📋\s*\[计划生成完毕\]|🧭\s*\[路由纠正\]|▶\s*\[启动节点\s|✅\s*\[节点完成\s|🏁\s*\[DAG 编排流水线|⚠️\s*(?:\[验证未通过\]|前置依赖节点执行失败)|⏹\s*(?:\[节点已取消\s|\[任务已取消\]|任务已取消)|❌\s*(?:\[节点执行异常\s|\[编排器异常\]|\[本轮全部节点失败\])|🔄\s*\[触发自动修复闭环\]|🛑\s*(?:\[自愈终止\]|\[无法自动修复\])|⏸\s*\[计划已驳回).*$/;

/** 清洗群聊总结内容：剔除内部编排协议行与冗长工具异常前缀，保留干净可读的 Markdown 结论 */
function cleanGroupSummary(raw: string): string {
  if (!raw) return "";
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !ORCHESTRATOR_MARKER_RE.test(line))
    .map((line) =>
      line.replace(/^AI_ToolExecutionError:\s*Error executing tool\s+([\w.-]+):\s*/i, "工具 `$1` 执行异常：")
    );
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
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
  const shown = useTypewriter(item.content, true);
  const waiting = !item.content;
  return (
    <div className="group mx-auto flex w-full max-w-[780px] items-start gap-2.5">
      <button
        type="button"
        className="mt-0.5 shrink-0 rounded-lg transition-transform hover:scale-105"
        title="点击查看该 Bot 的思考过程与独立沙箱"
        onClick={onInspectBot}
      >
        <BotAvatar avatar={bot?.avatar} size="md" />
      </button>
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="text-xs font-semibold text-fg hover:text-accent hover:underline"
            title="点击查看该 Bot 的思考过程与独立沙箱"
            onClick={onInspectBot}
          >
            {bot?.name ?? "机器人"}
          </button>
          {item.modelId && (
            <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
              {item.modelId}
            </span>
          )}
          <span className="inline-flex items-center gap-1 rounded-full bg-green-bg px-1.5 py-px text-[10px] font-medium text-green">
            <Loader2 size={10} className="animate-spin" />
            {item.thinking && waiting ? "思考中" : "生成结论中"}
          </span>
          {item.thinking && onInspectBot && (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-px text-[10.5px] text-fg-muted hover:bg-hover hover:text-fg"
              onClick={onInspectBot}
            >
              <Brain size={10} />
              <span>查看思考过程</span>
            </button>
          )}
        </div>
        {item.thinking && (
          <div className="mb-1.5">
            <ThinkingRow
              text={item.thinking}
              live={waiting}
              durationMs={waiting ? undefined : item.thinkingDurationMs}
              defaultOpen={false}
            />
          </div>
        )}
        {waiting && (
          <WorkingIndicator label={item.thinking ? "正在思考，点击上方标题可展开思考过程" : "正在整理总结回复"} startedAt={item.startedAt} />
        )}
        {shown && (
          <div className="rounded-2xl border border-line/60 bg-surface px-4 py-3 shadow-2xs">
            <Markdown
              text={shown}
              className="text-[13.5px] leading-[1.7] text-fg"
              trailing={<span className="inline-block h-[14px] w-[2px] animate-pulse bg-fg/70 align-middle" />}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function deriveTaskSteps(
  stream: GroupTaskStreamItem | undefined,
  progressMsgs: GroupMessageView[]
): GroupTaskStepItem[] {
  if (stream?.steps && stream.steps.length > 0) return stream.steps;
  const planMsg = [...progressMsgs].reverse().find((m) => m.meta?.kind === "plan" && Array.isArray(m.meta?.steps));
  if (!planMsg) return [];
  const rawSteps = planMsg.meta?.steps as Array<{ id?: string; title?: string }>;
  const nodeStates = new Map<string, GroupTaskStepItem["status"]>();
  for (const pm of progressMsgs) {
    const nid = typeof pm.meta?.nodeId === "string" ? pm.meta.nodeId : "";
    const st = typeof pm.meta?.status === "string" ? pm.meta.status : "";
    if (nid && (st === "running" || st === "completed" || st === "failed")) {
      nodeStates.set(nid, st);
    }
  }
  return rawSteps.map((s) => {
    const id = String(s.id ?? "");
    return {
      id,
      title: String(s.title ?? id),
      status: nodeStates.get(id) ?? "pending"
    };
  });
}

function GroupTaskSessionCard({
  dispatch,
  bot,
  stream,
  taskMessages,
  onInspectSandbox,
  onReply
}: {
  dispatch: { botId: string; botName: string; workerId: string; taskId: string; status: string };
  bot?: BotInfo;
  stream?: GroupTaskStreamItem;
  taskMessages: GroupMessageView[];
  onInspectSandbox: () => void;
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
  const errorDetail = typeof resultMsg?.meta?.error === "string" ? resultMsg.meta.error : undefined;
  const displayOutput = cleanGroupSummary(finalResult ?? stream?.output ?? "");
  const shownOutput = useTypewriter(displayOutput, isRunning && Boolean(stream?.output));
  const branchMsg = [...progressMsgs].reverse().find((m) => typeof m.meta?.branch === "string");
  const branch = stream?.branch ?? (branchMsg?.meta?.branch as string | undefined);
  const changedFiles = typeof branchMsg?.meta?.changedFiles === "number" ? branchMsg.meta.changedFiles : undefined;
  const name = bot?.name ?? dispatch.botName;
  const steps = useMemo(() => deriveTaskSteps(stream, progressMsgs), [stream, progressMsgs]);
  const completedSteps = steps.filter((s) => s.status === "completed").length;
  const runningStep = steps.find((s) => s.status === "running");
  const taskDetail = useTaskDetailStream(dispatch.taskId);
  const structured = useMemo(() => extractStructuredSteps(taskDetail), [taskDetail]);
  const splitSteps = useMemo(() => splitFinalAnswer(structured.steps), [structured.steps]);
  const codexSteps = isRunning ? structured.steps : splitSteps.processSteps;
  const effectiveSummary = shownOutput || cleanGroupSummary(splitSteps.finalText);

  return (
    <div className="rounded-xl border border-line/70 bg-surface p-3.5 shadow-2xs">
      {/* 卡片头部：点击 Bot 或右侧按钮查看该 Bot 独立沙箱的运行与思考过程 */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-md text-left hover:text-accent"
          title="点击查看该 Bot 独立沙箱的运行过程、思考过程与代码变更"
          onClick={onInspectSandbox}
        >
          <BotAvatar avatar={bot?.avatar} size="sm" title={name} />
          <span className="text-xs font-semibold text-fg hover:text-accent">{name}</span>
        </button>
        <span className={`${CHIP} ${STATE_CHIP[status] ?? STATE_CHIP.running}`}>
          {isRunning && <Loader2 size={10} className="mr-1 inline animate-spin" />}
          {status === "running" ? "沙箱执行中" : STATE_LABEL[status] ?? status}
        </span>
        {steps.length > 0 && (
          <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] font-medium text-fg-muted">
            步骤 {completedSteps}/{steps.length}
          </span>
        )}
        {branch && (
          <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 font-code text-[10px] text-fg-faint">
            <GitBranch size={10} />
            {branch}
            {typeof changedFiles === "number" && changedFiles > 0 ? ` · ${changedFiles} 文件` : ""}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {resultMsg && (
            <button
              type="button"
              className="inline-flex items-center gap-0.5 rounded-full bg-subtle px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
              onClick={() => onReply(name, (displayOutput || errorDetail || resultMsg.content).slice(0, 120), resultMsg.id)}
            >
              <Reply size={11} /> 引用接力
            </button>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-full bg-subtle px-2.5 py-0.5 text-[11px] font-medium text-fg-muted hover:bg-hover hover:text-fg"
            onClick={onInspectSandbox}
          >
            <Terminal size={11} />
            <span>沙箱过程与思考</span>
          </button>
        </div>
      </div>

      {/* Codex 风格过程流：阶段说明与默认折叠的执行指令组（点击展开查看命令/读取/编辑明细） */}
      {codexSteps.length > 0 && (
        <div className="mt-2.5 border-l-2 border-line/70 pl-3">
          <ActivityLog
            steps={codexSteps}
            live={isRunning}
            mode="codex"
            keyPrefix={dispatch.taskId}
            onOpenChanges={onInspectSandbox}
          />
        </div>
      )}

      {/* 运行中且尚未产生结构化步骤时：显示精简单行阶段提示 */}
      {isRunning && codexSteps.length === 0 && (
        <div className="mt-2 flex items-center gap-2 rounded-lg bg-subtle/60 px-2.5 py-1.5 text-[11.5px] text-fg-muted">
          <Loader2 size={12} className="shrink-0 animate-spin text-green" />
          <span className="min-w-0 flex-1 truncate">
            {runningStep?.title
              ? `正在执行：${runningStep.title}`
              : stream?.phase
                ? `${stream.nodeTitle ? `${stream.nodeTitle} · ` : ""}${stream.phase}`
                : latestProgress?.content || "正在独立沙箱中分析并执行任务…"}
          </span>
          <button
            type="button"
            className="shrink-0 text-[11px] text-accent hover:underline"
            onClick={onInspectSandbox}
          >
            实时查看
          </button>
        </div>
      )}

      {/* 群聊展示干净排版后的总结答案（Markdown 渲染） */}
      {effectiveSummary && (
        <div className="mt-2.5 max-h-[360px] overflow-y-auto rounded-xl bg-subtle/40 px-3.5 py-2.5">
          <Markdown
            text={effectiveSummary}
            className="text-[13px] leading-[1.7] text-fg"
            trailing={isRunning ? <span className="inline-block h-[13px] w-[2px] animate-pulse bg-fg/70 align-middle" /> : undefined}
          />
        </div>
      )}

      {/* 失败时只展示精简原因 + 引导点开沙箱排障 */}
      {!effectiveSummary && resultMsg && status === "failed" && (
        <div className="mt-2.5 flex items-center gap-2 rounded-lg bg-red-bg/60 px-3 py-2 text-[12px] text-red">
          <CircleX size={14} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {cleanGroupSummary(errorDetail || resultMsg.content).split("\n")[0] || "沙箱任务执行失败"}
          </span>
          <button
            type="button"
            className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-red hover:bg-hover"
            onClick={onInspectSandbox}
          >
            查看沙箱日志
          </button>
        </div>
      )}
    </div>
  );
}

/** Orca Bot Group 式群聊：支持「轻量多 Bot 并发讨论」与「独立 worktree 并行派活」双模式 */
export function GroupChatView({ collab, skills = [], onRefreshSkills, creation, setCreation, projects, approvals, approvalBusy, onResolve, onOpenTask, disabled }: GroupChatViewProps) {
  const { prefs } = usePrefs();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mode, setMode] = useState<"chat" | "runs">("chat");
  const [groupView, setGroupView] = useState<"messages" | "visual" | "board">("messages");
  const [sendMode, setSendMode] = useState<"chat" | "task" | "board">("chat");
  const [showProgress, setShowProgress] = useState(true);
  const [progressExpanded, setProgressExpanded] = useState(true);
  const [workersOpen, setWorkersOpen] = useState(false);
  const [inspectedBot, setInspectedBot] = useState<{ botId: string; workerId?: string | null; messageId?: number | null } | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [replyTo, setReplyTo] = useState<{ id: number; author: string; snippet: string } | null>(null);

  const [text, setText] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [skillIdx, setSkillIdx] = useState(0);
  const [turnSkillIds, setTurnSkillIds] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const workersMenuRef = useRef<HTMLDivElement>(null);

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
    setReplyTo(null);
    setRenaming(false);
    setSendError(null);
    setInspectedBot(null);
    if (activeId) {
      void collab.openGroup(activeId).catch(() => undefined);
      void collab.refreshWorkers().catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const inspectBot = (botId: string, opts?: { workerId?: string | null; messageId?: number | null }) => {
    collab.closeWorker();
    setInspectedBot({ botId, workerId: opts?.workerId ?? null, messageId: opts?.messageId ?? null });
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streamingList.length, activeId, runningBots.length]);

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
      const inline = resolveInlineSummons(text.trim(), { skills });
      const effectiveSkillIds = [...new Set([...turnSkillIds, ...inline.skills.map((s) => s.id)])];
      const contentToSend = inline.skills.length > 0 ? inline.cleanedText : text.trim();
      await collab.sendGroupMessage(activeId, contentToSend, {
        mode: sendMode,
        replyToId: replyTo?.id,
        skillIds: effectiveSkillIds
      });
      setText("");
      setTurnSkillIds([]);
      setReplyTo(null);
      if (sendMode !== "chat") void collab.refreshWorkers().catch(() => undefined);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const { batchedTaskIds, taskMessagesMap, latestBatch } = useMemo(() => {
    const taskIds = new Set<string>();
    const map = new Map<string, GroupMessageView[]>();
    let latest: {
      id: number;
      prompt: string;
      createdAt: number;
      dispatches: Array<{ botId: string; botName: string; workerId: string; taskId: string; status: string }>;
    } | null = null;
    for (const m of messages) {
      if (m.meta?.taskSessionBatch === true && Array.isArray(m.meta.dispatches)) {
        const dispatches = m.meta.dispatches as Array<{ botId: string; botName: string; workerId: string; taskId: string; status: string }>;
        for (const d of dispatches) {
          if (d?.taskId) taskIds.add(d.taskId);
        }
        latest = {
          id: m.id,
          prompt: typeof m.meta.prompt === "string" ? m.meta.prompt : "",
          createdAt: m.createdAt,
          dispatches
        };
      }
      if (m.taskId && (m.kind === "progress" || m.kind === "result")) {
        const list = map.get(m.taskId) ?? [];
        list.push(m);
        map.set(m.taskId, list);
      }
    }
    return { batchedTaskIds: taskIds, taskMessagesMap: map, latestBatch: latest };
  }, [messages]);

  /** 实时编排进度汇总（优先展示正在进行的批处理或运行中的成员） */
  const liveProgressSummary = useMemo(() => {
    if (!latestBatch && runningBots.length === 0) return null;
    const items = (latestBatch?.dispatches ?? []).map((d) => {
      const bot = botOf.get(d.botId);
      const tMsgs = taskMessagesMap.get(d.taskId) ?? [];
      const resultMsg = [...tMsgs].reverse().find((m) => m.kind === "result");
      const progressMsgs = tMsgs.filter((m) => m.kind === "progress");
      const stream = collab.groupTaskStreams[d.taskId];
      const status: GroupMemberState = resultMsg
        ? ((resultMsg.meta?.status as GroupMemberState) ?? "completed")
        : stream?.status ?? (d.status === "failed" ? "failed" : "running");
      const steps = deriveTaskSteps(stream, progressMsgs);
      const completedSteps = steps.filter((s) => s.status === "completed").length;
      const runningStep = steps.find((s) => s.status === "running");
      const latestMsg = progressMsgs.at(-1)?.content;
      const errorDetail = typeof resultMsg?.meta?.error === "string" ? resultMsg.meta.error : undefined;
      return {
        botId: d.botId,
        name: bot?.name ?? d.botName,
        avatar: bot?.avatar,
        taskId: d.taskId,
        status,
        steps,
        completedSteps,
        currentLabel:
          status === "completed"
            ? "已完成"
            : status === "failed"
              ? errorDetail?.split("\n")[0] || resultMsg?.content || "执行失败"
              : runningStep?.title || stream?.phase || stream?.nodeTitle || latestMsg || "正在执行…"
      };
    });
    const total = items.length;
    const completed = items.filter((i) => i.status === "completed").length;
    const failed = items.filter((i) => i.status === "failed" || i.status === "cancelled").length;
    const running = items.filter((i) => i.status === "running" || i.status === "queued" || i.status === "awaiting_approval").length;
    const percent = total > 0 ? Math.round(((completed + failed) / total) * 100) : 0;
    return {
      prompt: latestBatch?.prompt ?? "",
      items,
      total,
      completed,
      failed,
      running,
      percent
    };
  }, [latestBatch, runningBots.length, botOf, taskMessagesMap, collab.groupTaskStreams]);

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
      const msgSkills = Array.isArray(m.meta?.skills)
        ? (m.meta.skills as Array<{ id?: string; name?: string }>).filter((s) => typeof s?.name === "string")
        : [];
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
            <span>{relativeTime(m.createdAt)}</span>
          </div>
        </div>
      );
    }

    if (m.kind === "text" && m.sender === "bot") {
      const modelId = typeof m.meta?.modelId === "string" ? m.meta.modelId : "";
      const thinkingText = typeof m.meta?.thinking === "string" ? m.meta.thinking : "";
      const thinkingDurationMs = typeof m.meta?.thinkingDurationMs === "number" ? m.meta.thinkingDurationMs : undefined;
      const openThisBot = () => bot && inspectBot(bot.id, { messageId: m.id });
      return (
        <div className="group mx-auto flex w-full max-w-[780px] items-start gap-2.5" key={m.id}>
          <button
            type="button"
            className="mt-0.5 shrink-0 rounded-lg transition-transform hover:scale-105"
            title="点击查看该 Bot 的独立沙箱运行过程与思考过程"
            onClick={openThisBot}
          >
            <BotAvatar avatar={bot?.avatar} size="md" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="text-xs font-semibold text-fg hover:text-accent hover:underline"
                title="点击查看该 Bot 的独立沙箱与思考过程"
                onClick={openThisBot}
              >
                {bot?.name ?? "机器人"}
              </button>
              {modelId && (
                <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
                  {modelId}
                </span>
              )}
              {thinkingText && bot && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-px text-[10.5px] text-fg-muted hover:bg-hover hover:text-fg"
                  title="点击在右侧沙箱面板中查看完整思考过程"
                  onClick={openThisBot}
                >
                  <Brain size={10} className="text-accent" />
                  <span>
                    思考过程{typeof thinkingDurationMs === "number" ? ` (${(thinkingDurationMs / 1000).toFixed(1)}s)` : ""}
                  </span>
                </button>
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
                <ThinkingRow text={thinkingText} live={false} durationMs={thinkingDurationMs} defaultOpen={false} />
              </div>
            )}
            <div className="rounded-2xl border border-line/60 bg-surface px-4 py-3 shadow-2xs">
              <Markdown text={cleanGroupSummary(m.content) || m.content} className="text-[13.5px] leading-[1.7] text-fg" />
            </div>
          </div>
        </div>
      );
    }

    if (m.kind === "text" && m.sender === "system" && m.meta?.taskSessionBatch === true && Array.isArray(m.meta.dispatches)) {
      const dispatches = m.meta.dispatches as Array<{ botId: string; botName: string; workerId: string; taskId: string; status: string }>;
      const batchPrompt = typeof m.meta.prompt === "string" ? m.meta.prompt : "";
      let doneCount = 0;
      let failCount = 0;
      let runCount = 0;
      for (const d of dispatches) {
        const tMsgs = taskMessagesMap.get(d.taskId) ?? [];
        const res = [...tMsgs].reverse().find((tm) => tm.kind === "result");
        const st: GroupMemberState = res
          ? ((res.meta?.status as GroupMemberState) ?? "completed")
          : collab.groupTaskStreams[d.taskId]?.status ?? (d.status === "failed" ? "failed" : "running");
        if (st === "completed") doneCount++;
        else if (st === "failed" || st === "cancelled") failCount++;
        else runCount++;
      }
      const total = dispatches.length || 1;
      const pct = Math.round(((doneCount + failCount) / total) * 100);
      return (
        <div className="mx-auto my-2 w-full max-w-[780px] rounded-2xl border border-line bg-subtle/45 p-3.5" key={m.id}>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2.5 py-0.5 text-[11px] font-semibold text-fg">
              <Zap size={12} className="text-amber" />
              并行任务编排
            </span>
            <span className="text-[11px] text-fg-muted">
              {runCount > 0
                ? `进行中 ${runCount} · 已完成 ${doneCount}/${total}`
                : failCount > 0
                  ? `已完成 ${doneCount}/${total} · 失败 ${failCount}`
                  : `全部完成 ${doneCount}/${total}`}
            </span>
            <span className="rounded-full bg-surface px-2 py-0.5 text-[10.5px] font-medium text-fg-muted">{pct}%</span>
            <span className="ml-auto text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
          </div>
          {/* 批次总进度条 */}
          <div className="mb-2.5 h-1.5 w-full overflow-hidden rounded-full bg-active">
            <div className="flex h-full w-full">
              {doneCount > 0 && (
                <div
                  className="h-full bg-green transition-all duration-300"
                  style={{ width: `${(doneCount / total) * 100}%` }}
                />
              )}
              {failCount > 0 && (
                <div
                  className="h-full bg-red transition-all duration-300"
                  style={{ width: `${(failCount / total) * 100}%` }}
                />
              )}
              {runCount > 0 && (
                <div
                  className="h-full animate-pulse bg-accent/60 transition-all duration-300"
                  style={{ width: `${(runCount / total) * 100}%` }}
                />
              )}
            </div>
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
                onInspectSandbox={() => inspectBot(d.botId, { workerId: d.workerId })}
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
              <div className="mt-1.5 max-h-48 overflow-y-auto rounded-lg bg-surface/80 px-2.5 py-1.5">
                <Markdown text={cleanGroupSummary(output) || output} className="text-[12.5px] leading-6 text-fg" />
              </div>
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
          {result && (
            <div className="mt-2 max-h-72 overflow-y-auto rounded-lg bg-surface/80 px-3 py-2">
              <Markdown text={cleanGroupSummary(result) || result} className="text-[13px] leading-6 text-fg" />
            </div>
          )}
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
                <span className={`${CHIP} hidden bg-active text-fg-muted sm:inline-flex`}>{baseName(active.projectPath)}</span>
                {active.isolation === "worktree" && (
                  <span className={`${CHIP} hidden bg-active text-fg-muted lg:inline-flex`}>
                    <GitBranch size={11} /> worktree
                  </span>
                )}
                <div className="flex-1" />
                <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-subtle p-0.5 text-[11.5px] whitespace-nowrap">
                  <button
                    type="button"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 whitespace-nowrap transition-colors ${
                      groupView === "messages" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                    }`}
                    onClick={() => setGroupView("messages")}
                  >
                    <MessageSquare size={11} />
                    <span>消息</span>
                  </button>
                  <button
                    type="button"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 whitespace-nowrap transition-colors ${
                      groupView === "visual" ? "bg-surface font-medium text-fg" : "text-fg-muted hover:text-fg"
                    }`}
                    onClick={() => setGroupView("visual")}
                  >
                    <LayoutGrid size={11} />
                    <span>协作视图</span>
                  </button>
                  <button
                    type="button"
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 whitespace-nowrap transition-colors ${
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
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-subtle px-2.5 text-[11.5px] font-medium whitespace-nowrap text-fg-muted hover:bg-hover hover:text-fg"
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

              {/* 紧凑单行状态栏（成员快速 @ + Worker 抽屉入口 + 进度开关） */}
              <div className="flex items-center gap-2 border-b border-line px-4 py-1.5">
                <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                  {active.memberIds.length === 0 && (
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1 text-xs text-accent hover:underline"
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
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-subtle px-2 py-0.5 text-[11.5px] whitespace-nowrap text-fg-muted"
                        key={id}
                        title={bot?.persona || bot?.name}
                      >
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 hover:text-fg"
                          title={`点击查看 ${bot?.name ?? id} 的独立沙箱与思考过程`}
                          onClick={() => bot && inspectBot(bot.id)}
                        >
                          <BotAvatar avatar={bot?.avatar} size="sm" />
                          <span className="max-w-[100px] truncate">{bot?.name ?? id}</span>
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

                <div className="flex shrink-0 items-center gap-1.5">
                  {groupWorkers.length > 0 && (
                    <div className="relative" ref={workersMenuRef}>
                      <button
                        type="button"
                        className={`inline-flex h-6 items-center gap-1.5 rounded-full border px-2 text-[11px] whitespace-nowrap transition-colors ${
                          activeWorkers.length > 0
                            ? "border-green/40 bg-green-bg/60 text-green"
                            : "border-line bg-surface text-fg-muted hover:bg-hover hover:text-fg"
                        }`}
                        onClick={() => setWorkersOpen((v) => !v)}
                        title="查看各 Bot 的独立沙箱执行体"
                      >
                        <Cpu size={11} />
                        <span>
                          {activeWorkers.length > 0
                            ? `沙箱 · ${activeWorkers.length} 运行中`
                            : `沙箱 (${groupWorkers.length})`}
                        </span>
                        <ChevronDown size={11} />
                      </button>
                      {workersOpen && (
                        <div className="absolute top-full right-0 z-30 mt-1.5 w-[280px] rounded-xl border border-line bg-surface p-1.5 shadow-[0_12px_36px_rgba(0,0,0,0.18)]">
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
                                  <BotAvatar avatar={bot?.avatar} size="sm" />
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate font-medium text-fg">{bot?.name ?? w.id}</div>
                                    <div className="truncate text-[10px] text-fg-faint">
                                      第 {w.round} 轮 · {w.id}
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
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-subtle px-2 text-[11px] whitespace-nowrap text-fg-muted hover:bg-hover hover:text-fg"
                    title={showProgress ? "隐藏任务中间进度条" : "显示任务中间进度条"}
                    onClick={() => setShowProgress((v) => !v)}
                  >
                    {showProgress ? <Eye size={11} /> : <EyeOff size={11} />}
                    <span>{showProgress ? "进度" : "已隐藏"}</span>
                  </button>
                </div>
              </div>

              {/* 实时编排进度总览条（在消息视图中置顶展示当前进展与各成员步骤） */}
              {groupView === "messages" && liveProgressSummary && liveProgressSummary.total > 0 && (
                <div className="border-b border-line bg-subtle/40 px-4 py-2">
                  <div className="mx-auto flex w-full max-w-[780px] flex-col gap-1.5">
                    <div className="flex items-center gap-2 text-xs">
                      {liveProgressSummary.running > 0 ? (
                        <Loader2 size={13} className="shrink-0 animate-spin text-green" />
                      ) : liveProgressSummary.failed > 0 ? (
                        <CircleX size={13} className="shrink-0 text-red" />
                      ) : (
                        <CheckCircle2 size={13} className="shrink-0 text-green" />
                      )}
                      <span className="font-semibold text-fg">
                        {liveProgressSummary.running > 0
                          ? `正在编排执行（${liveProgressSummary.running} 进行中 · ${liveProgressSummary.completed}/${liveProgressSummary.total} 已完成）`
                          : liveProgressSummary.failed > 0
                            ? `执行结束（完成 ${liveProgressSummary.completed}/${liveProgressSummary.total} · 失败 ${liveProgressSummary.failed}）`
                            : `全部执行完成（${liveProgressSummary.completed}/${liveProgressSummary.total}）`}
                      </span>
                      <span className="rounded-full bg-surface px-2 py-px text-[10.5px] font-medium text-fg-muted">
                        {liveProgressSummary.percent}%
                      </span>
                      <button
                        type="button"
                        className="ml-auto inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
                        onClick={() => setProgressExpanded((v) => !v)}
                      >
                        {progressExpanded ? (
                          <>
                            <span>收起</span>
                            <ChevronUp size={12} />
                          </>
                        ) : (
                          <>
                            <span>展开明细</span>
                            <ChevronDown size={12} />
                          </>
                        )}
                      </button>
                    </div>
                    <div className="h-1 w-full overflow-hidden rounded-full bg-active">
                      <div className="flex h-full w-full">
                        {liveProgressSummary.completed > 0 && (
                          <div
                            className="h-full bg-green transition-all duration-300"
                            style={{ width: `${(liveProgressSummary.completed / liveProgressSummary.total) * 100}%` }}
                          />
                        )}
                        {liveProgressSummary.failed > 0 && (
                          <div
                            className="h-full bg-red transition-all duration-300"
                            style={{ width: `${(liveProgressSummary.failed / liveProgressSummary.total) * 100}%` }}
                          />
                        )}
                        {liveProgressSummary.running > 0 && (
                          <div
                            className="h-full animate-pulse bg-accent/70 transition-all duration-300"
                            style={{ width: `${(liveProgressSummary.running / liveProgressSummary.total) * 100}%` }}
                          />
                        )}
                      </div>
                    </div>
                    {progressExpanded && (
                      <div className="mt-0.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {liveProgressSummary.items.map((item) => (
                          <button
                            key={item.taskId}
                            type="button"
                            className="flex items-center gap-2 rounded-lg bg-surface/80 px-2.5 py-1.5 text-left text-[11.5px] hover:bg-hover"
                            onClick={() => inspectBot(item.botId)}
                            title="点击查看该 Bot 独立沙箱的运行过程与思考过程"
                          >
                            <BotAvatar avatar={item.avatar} size="sm" />
                            <span className="max-w-[110px] shrink-0 truncate font-medium text-fg">{item.name}</span>
                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATE_DOT[item.status]}`} />
                            <span className="min-w-0 flex-1 truncate text-fg-muted">
                              {item.steps.length > 0 ? `[${item.completedSteps}/${item.steps.length}] ` : ""}
                              {item.currentLabel}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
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
                    <GroupStreamingMessageCard
                      key={item.streamId}
                      item={item}
                      bot={botOf.get(item.botId)}
                      onInspectBot={() => inspectBot(item.botId)}
                    />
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

                <div className="rounded-[20px] border border-line bg-subtle/75 px-3 pt-2.5 pb-2 transition-colors focus-within:border-line-strong focus-within:bg-surface">
                  {turnSkills.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                      <TurnSkillBadges
                        skills={turnSkills}
                        onRemove={(id) => setTurnSkillIds((prev) => prev.filter((item) => item !== id))}
                      />
                    </div>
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

                  <textarea
                    ref={textareaRef}
                    rows={2}
                    className="max-h-[200px] w-full resize-none border-0 bg-transparent px-1 py-0.5 text-[13px] leading-[1.6] text-fg outline-none placeholder:text-fg-faint disabled:opacity-50"
                    placeholder={
                      sendMode === "chat"
                        ? "在群里发起讨论，输入 @ 召唤 Bot（如 @all），输入 / 召唤本机 Skill…"
                        : sendMode === "board"
                          ? "让群内 Bot 各自从任务板认领一条任务并执行（输入 / 可召唤本机 Skill）…"
                          : "向群里派发代码/命令任务（输入 @ 召唤 Bot，输入 / 召唤本机 Skill）…"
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

                  <div className="mt-1.5 flex items-center gap-1.5">
                    {/* 双模式切换胶囊 */}
                    <div className="inline-flex shrink-0 items-center rounded-full bg-hover/70 p-0.5 text-[11px] whitespace-nowrap">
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

                    {/* 快捷 @ 按钮（单行水平滚动，避免多行堆叠） */}
                    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                      {activeBots.slice(0, 5).map((bot) => (
                        <button
                          type="button"
                          key={bot.id}
                          className="flex h-6 shrink-0 max-w-[130px] items-center gap-1 rounded-full px-2 text-[11px] whitespace-nowrap text-fg-muted hover:bg-hover disabled:opacity-50"
                          title={`定向 @${bot.name}`}
                          disabled={disabled}
                          onClick={() => appendMention(bot.name)}
                        >
                          <AtSign size={11} />
                          <span className="truncate">{bot.name}</span>
                        </button>
                      ))}
                    </div>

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

      {inspectedBot && botOf.get(inspectedBot.botId) ? (
        <BotSandboxDrawer
          bot={botOf.get(inspectedBot.botId)!}
          collab={collab}
          messages={messages}
          streamingItem={streamingList.find((s) => s.botId === inspectedBot.botId)}
          botWorkers={groupWorkers.filter((w) => w.botId === inspectedBot.botId)}
          initialWorkerId={inspectedBot.workerId}
          focusedMessageId={inspectedBot.messageId}
          memberStatus={statuses.find((s) => s.botId === inspectedBot.botId)?.status}
          onClose={() => {
            setInspectedBot(null);
            collab.closeWorker();
          }}
          onOpenTask={onOpenTask}
        />
      ) : collab.openWorkerId ? (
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
