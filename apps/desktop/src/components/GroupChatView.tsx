import React, { useEffect, useMemo, useRef, useState } from "react";
import { AtSign, Bot, Check, GitBranch, LayoutGrid, Loader2, MessageSquare, Plus, Send, Trash2, Users, X } from "lucide-react";
import type { CollabApi } from "../hooks/useCollab";
import { usePrefs } from "../hooks/usePrefs";
import { shouldSendPrompt } from "../lib/shortcuts";
import { WorkerDrawer } from "./WorkerDrawer";
import { RunsPanel } from "./RunsPanel";
import { GroupVisualBoard } from "./visual/GroupVisualBoard";
import {
  baseName,
  relativeTime,
  type ApprovalItem,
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
  projects: ProjectInfo[];
  approvals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onOpenTask: (taskId: string) => void;
  disabled: boolean;
}

/** Orca Bot Group 式群聊：多机器人同群并行开工，进度/结果/审批自动同步进群消息流 */
export function GroupChatView({ collab, projects, approvals, approvalBusy, onResolve, onOpenTask, disabled }: GroupChatViewProps) {
  const { prefs } = usePrefs();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mode, setMode] = useState<"chat" | "runs">("chat");
  const [groupView, setGroupView] = useState<"messages" | "visual">("messages");
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftProject, setDraftProject] = useState(projects[0]?.path ?? "");
  const [draftMembers, setDraftMembers] = useState<string[]>([]);
  const [createError, setCreateError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [addingMember, setAddingMember] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  const active = collab.groups.find((g) => g.id === activeId) ?? null;
  const messages = activeId ? collab.messages[activeId] ?? [] : [];
  const statuses = activeId ? collab.statuses[activeId] ?? [] : [];
  const groupWorkers = useMemo(
    () => (activeId ? collab.workers.filter((w) => w.groupId === activeId) : []),
    [collab.workers, activeId]
  );
  const botOf = useMemo(() => new Map(collab.bots.map((b) => [b.id, b])), [collab.bots]);
  const pendingApprovalIds = useMemo(() => new Set(approvals.map((a) => a.approvalId)), [approvals]);

  useEffect(() => {
    if (!activeId && collab.groups.length > 0) setActiveId(collab.groups[0].id);
  }, [collab.groups, activeId]);

  useEffect(() => {
    if (activeId) {
      void collab.openGroup(activeId).catch(() => undefined);
      void collab.refreshWorkers().catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, activeId]);

  const createGroup = async () => {
    if (!draftName.trim() || !draftProject) return;
    setCreateError(null);
    try {
      // worker 一律独立 worktree：群派发不再提供 local 隔离选项
      const g = await collab.createGroup({
        name: draftName.trim(),
        projectPath: draftProject,
        isolation: "worktree",
        memberIds: draftMembers
      });
      setCreating(false);
      setDraftName("");
      setDraftMembers([]);
      setActiveId(g.id);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    }
  };

  const submit = async () => {
    if (!activeId || !text.trim() || sending || disabled) return;
    setSending(true);
    setSendError(null);
    try {
      await collab.sendGroupMessage(activeId, text.trim());
      setText("");
      void collab.refreshWorkers().catch(() => undefined);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const renderMessage = (m: GroupMessageView) => {
    const bot = m.botId ? botOf.get(m.botId) : undefined;
    if (m.kind === "text" && m.sender === "user") {
      return (
        <div className="mx-auto flex w-full max-w-[760px] flex-col items-end gap-1.5" key={m.id}>
          <div className="rounded-[14px] border border-line bg-hover px-3.5 py-2.5 text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap">
            {m.content}
          </div>
        </div>
      );
    }
    if (m.kind === "text" && m.sender === "system") {
      return (
        <div className="mx-auto my-1.5 max-w-[80%] rounded-full bg-active px-3 py-1 text-center text-[11.5px] text-fg-faint" key={m.id}>
          {m.content}
        </div>
      );
    }
    if (m.kind === "progress") {
      return (
        <div className="my-0.5 flex items-center gap-1.5 rounded-lg bg-subtle px-2.5 py-1 text-xs text-fg-muted" key={m.id}>
          <span className={AVATAR} title={bot?.name}>{bot?.avatar ?? "🤖"}</span>
          <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
          <span className="min-w-0 flex-1 truncate">{m.content}</span>
          <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
      );
    }
    if (m.kind === "result") {
      const status = (m.meta?.status as GroupMemberState) ?? "completed";
      const result = typeof m.meta?.result === "string" ? m.meta.result : undefined;
      return (
        <div className="my-1.5 rounded-[10px] border border-line bg-surface px-2.5 py-2 text-[12.5px]" key={m.id}>
          <div className="flex items-center gap-1.5">
            <span className={AVATAR} title={bot?.name}>{bot?.avatar ?? "🤖"}</span>
            <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
            <span className={`${CHIP} ${STATE_CHIP[status] ?? STATE_CHIP.completed}`}>{STATE_LABEL[status] ?? status}</span>
            {!result && <span className="min-w-0 flex-1 truncate text-fg-muted">{m.content}</span>}
            {m.taskId && (
              <button
                type="button"
                className="ml-auto flex shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-fg-muted hover:bg-hover"
                onClick={() => onOpenTask(m.taskId!)}
              >
                查看任务
              </button>
            )}
          </div>
          {result && <p className="mt-2 max-h-52 overflow-y-auto leading-6 break-words whitespace-pre-wrap text-fg">{result}</p>}
        </div>
      );
    }
    // approval 卡片
    const approvalId = String(m.meta?.approvalId ?? "");
    const pending = pendingApprovalIds.has(approvalId);
    const busy = approvalBusy[approvalId];
    return (
      <div className="my-1.5 rounded-[10px] border border-amber-border bg-amber-bg p-3" key={m.id}>
        <div className="mb-1.5 flex items-center gap-1.5">
          <span className={AVATAR}>{bot?.avatar ?? "🤖"}</span>
          <span className="flex-none font-semibold text-fg">{bot?.name ?? "机器人"}</span>
          <span className={`${CHIP} bg-surface text-amber`}>等待人工审批</span>
          <div className="flex-1" />
          <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
        </div>
        <div className="text-xs leading-[1.6] whitespace-pre-wrap text-fg-muted">{m.content}</div>
        {m.meta?.command && <code className="mt-1.5 block rounded-md border border-line bg-surface px-2 py-1 font-code text-[11.5px] text-fg-muted">$ {m.meta.command}</code>}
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
      <div className="flex w-[230px] shrink-0 flex-col border-r border-line bg-sidebar max-[900px]:w-[180px]">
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
        <button type="button" className={`${PRIMARY_BTN} mx-2.5 mt-2.5`} onClick={() => setCreating((v) => !v)}>
          <Plus size={14} />
          新建群聊
        </button>
        )}
        {creating && (
          <div className="flex flex-col gap-1.5 px-2.5 pt-2 pb-2.5">
            <input className={INPUT} placeholder="群聊名称，如：登录页攻坚群" value={draftName} onChange={(e) => setDraftName(e.target.value)} />
            <select className={INPUT} value={draftProject} onChange={(e) => setDraftProject(e.target.value)}>
              {projects.length === 0 && <option value="">先添加项目</option>}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>{baseName(p.path)}</option>
              ))}
            </select>
            <div className="rounded-lg border border-line bg-subtle px-2 py-1.5 text-[11px] leading-[1.6] text-fg-faint">
              每个机器人一个 worker，独立工作树并行开工（不共享、不落主工作区）
            </div>
            <div className="flex max-h-[132px] flex-col gap-1 overflow-y-auto">
              {collab.bots.length === 0 && <span className="text-xs text-fg-faint">还没有机器人，先到「机器人」面板创建</span>}
              {collab.bots.map((b) => (
                <label key={b.id} className="flex items-center gap-1.5 text-[12.5px] text-fg-muted">
                  <input
                    type="checkbox"
                    checked={draftMembers.includes(b.id)}
                    onChange={(e) =>
                      setDraftMembers((prev) => (e.target.checked ? [...prev, b.id] : prev.filter((id) => id !== b.id)))
                    }
                  />
                  <span>{b.avatar}</span>
                  <span className="min-w-0 truncate">{b.name}</span>
                </label>
              ))}
            </div>
            {createError && <div className="text-[11px] text-red">{createError}</div>}
            <button type="button" className={PRIMARY_BTN} disabled={!draftName.trim() || !draftProject} onClick={() => void createGroup()}>
              创建
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-2.5">
          {collab.groups.length === 0 && !creating && (
            <div className="px-2 py-1.5 text-xs leading-[1.7] text-fg-faint">还没有群聊。创建群并拉入机器人，一条消息全员并行开工。</div>
          )}
          {collab.groups.map((g) => {
            const gs = collab.statuses[g.id] ?? [];
            const working = gs.some((s) => s.status === "running" || s.status === "queued");
            const waiting = gs.some((s) => s.status === "awaiting_approval");
            return (
              <button
                type="button"
                key={g.id}
                className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] ${
                  g.id === activeId ? "bg-hover font-semibold text-fg" : "text-fg hover:bg-hover"
                }`}
                onClick={() => setActiveId(g.id)}
              >
                <Users size={14} className="shrink-0 text-fg-faint" />
                <span className="min-w-0 flex-1 truncate" title={g.name}>{g.name}</span>
                {waiting ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber" title="有待审批" />
                ) : working ? (
                  <Loader2 size={12} className="shrink-0 animate-spin text-fg-faint" />
                ) : null}
                <span className="shrink-0 text-[11px] font-normal text-fg-faint">{g.memberIds.length} bot</span>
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
            <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <Users size={15} className="shrink-0 text-fg-muted" />
              <span className="min-w-0 truncate text-[13.5px] font-semibold text-fg">{active.name}</span>
              <span className={`${CHIP} bg-active text-fg-muted`}>{baseName(active.projectPath)}</span>
              {active.isolation === "worktree" && (
                <span className={`${CHIP} bg-active text-fg-muted`}>
                  <GitBranch size={11} /> 工作树隔离
                </span>
              )}
              <div className="flex-1" />
              <div className="inline-flex shrink-0 items-center rounded-lg border border-line bg-subtle p-0.5 text-[11.5px]">
                <button
                  type="button"
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                    groupView === "messages" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                  }`}
                  onClick={() => setGroupView("messages")}
                >
                  <MessageSquare size={11} />
                  <span>消息</span>
                </button>
                <button
                  type="button"
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
                    groupView === "visual" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                  }`}
                  onClick={() => setGroupView("visual")}
                >
                  <LayoutGrid size={11} />
                  <span>协作视图</span>
                </button>
              </div>
              <select
                className={`${INPUT} max-w-[150px]`}
                value={addingMember}
                onChange={(e) => {
                  const botId = e.target.value;
                  setAddingMember("");
                  if (botId) void collab.addMember(active.id, botId).catch(() => undefined);
                }}
              >
                <option value="">+ 拉机器人进群</option>
                {collab.bots.filter((b) => !active.memberIds.includes(b.id)).map((b) => (
                  <option key={b.id} value={b.id}>{b.avatar} {b.name}</option>
                ))}
              </select>
              <button
                type="button"
                className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
                title="删除群聊（不删除机器人与任务）"
                onClick={() => {
                  void collab.deleteGroup(active.id);
                  setActiveId(null);
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5 border-b border-line bg-subtle px-4 py-2">
              {active.memberIds.length === 0 && <span className="text-xs text-fg-faint">群内还没有机器人，用右上角「拉机器人进群」添加成员</span>}
              {active.memberIds.map((id) => {
                const bot = botOf.get(id);
                const st = statuses.find((s) => s.botId === id);
                const state = st?.status ?? "idle";
                return (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-2 py-1 text-xs text-fg-muted" key={id} title={bot?.persona || bot?.name}>
                    <span className={AVATAR}>{bot?.avatar ?? "🤖"}</span>
                    <span className="max-w-[140px] truncate">{bot?.name ?? id}</span>
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATE_DOT[state]}`} />
                    <span className="text-[11px] text-fg-faint">{STATE_LABEL[state]}</span>
                    {st?.taskId && (state === "running" || state === "awaiting_approval") && (
                      <button type="button" className={ICON_BTN} title="打开该机器人当前任务" onClick={() => onOpenTask(st.taskId!)}>
                        <Send size={10} />
                      </button>
                    )}
                    <button type="button" className={ICON_BTN} title="移出群聊" onClick={() => void collab.removeMember(active.id, id)}>
                      <X size={10} />
                    </button>
                  </span>
                );
              })}
            </div>
            {groupWorkers.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-4 py-2">
                <span className="text-[11px] text-fg-faint">worker（点击打开详情：读取 / 追加 / 覆盖）</span>
                {groupWorkers.map((w) => {
                  const bot = w.botId ? botOf.get(w.botId) : undefined;
                  const selected = w.id === collab.openWorkerId;
                  return (
                    <button
                      type="button"
                      key={w.id}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-1 text-xs ${
                        selected ? "border-amber-border bg-amber-bg text-fg" : "border-line bg-surface text-fg-muted hover:bg-hover"
                      }`}
                      title={`${w.id} · 第 ${w.round} 轮 · 排队 ${w.queuedInstructions}${w.paused ? " · 队列已暂停" : ""}`}
                      onClick={() => void collab.openWorker(w.id)}
                    >
                      <span className={AVATAR}>{bot?.avatar ?? "🤖"}</span>
                      <span className="max-w-[120px] truncate">{bot?.name ?? w.id}</span>
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${WORKER_STATE_DOT[w.state]}`} />
                      <span className="text-[11px] text-fg-faint">{WORKER_STATE_LABEL[w.state]}</span>
                      {w.queuedInstructions > 0 && <span className="text-[11px] text-fg-faint">+{w.queuedInstructions}</span>}
                    </button>
                  );
                })}
              </div>
            )}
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
            ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 pt-6 pb-3" ref={scrollRef}>
              {messages.length === 0 && (
                <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
                  <Bot size={28} />
                  <h3 className="m-0 text-[19px] font-semibold text-fg">群聊已就绪</h3>
                  <p className="m-0 max-w-[380px] text-[12.5px] leading-[1.7]">发一条消息全员并行开工；用 @机器人名称 定向接力。每个机器人的进度、结果与审批会自动同步到群里。</p>
                </div>
              )}
              {messages.map(renderMessage)}
            </div>
            )}
            {sendError && (
              <div className="mx-auto w-full max-w-[760px] rounded-[10px] border border-red/30 bg-red-bg px-3 py-2 text-[12.5px] text-red">
                {sendError}
              </div>
            )}
            <div className="mx-auto mt-2 mb-4 w-[calc(100%-44px)] max-w-[760px] rounded-[20px] border border-line-strong bg-surface px-3 pt-2.5 pb-2 shadow-[0_2px_10px_rgba(0,0,0,0.04)] focus-within:border-fg-faint">
              <textarea
                rows={2}
                className="max-h-[200px] w-full resize-none border-0 bg-transparent px-1 py-0.5 text-[13px] leading-[1.6] text-fg outline-none placeholder:text-fg-faint disabled:opacity-50"
                placeholder="向群里派活，或用 @ 指定机器人…"
                value={text}
                disabled={disabled}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (shouldSendPrompt(e.nativeEvent, prefs.sendShortcut, text)) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              <div className="mt-1.5 flex flex-wrap items-center gap-1">
                {active.memberIds.map((id) => {
                  const bot = botOf.get(id);
                  if (!bot) return null;
                  return (
                    <button
                      type="button"
                      key={id}
                      className="flex h-7 min-w-0 max-w-[220px] items-center gap-1.5 rounded-full px-2 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
                      title={`定向派给 ${bot.name}`}
                      disabled={disabled}
                      onClick={() => setText((v) => `${v}${v && !v.endsWith(" ") ? " " : ""}@${bot.name} `)}
                    >
                      <AtSign size={12} />
                      <span className="truncate">{bot.name}</span>
                    </button>
                  );
                })}
                <div className="flex-1" />
                <button
                  type="button"
                  className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90 disabled:bg-active disabled:text-fg-faint"
                  disabled={!text.trim() || sending || disabled}
                  title="发送（Enter）"
                  onClick={() => void submit()}
                >
                  {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
            <Users size={28} />
            <h3 className="m-0 text-[19px] font-semibold text-fg">组建你的机器人小分队</h3>
            <p className="m-0 max-w-[380px] text-[12.5px] leading-[1.7]">先在「机器人」面板自定义角色，再创建群聊拉入成员；群内一条消息即可让所有机器人并行工作。</p>
          </div>
        )}
      </div>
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
