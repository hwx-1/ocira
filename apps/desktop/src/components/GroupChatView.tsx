import React, { useEffect, useMemo, useRef, useState } from "react";
import { AtSign, Bot, Check, GitBranch, Loader2, Plus, Send, Trash2, Users, X } from "lucide-react";
import type { CollabApi } from "../hooks/useCollab";
import {
  baseName,
  relativeTime,
  type ApprovalItem,
  type BotInfo,
  type GroupMemberState,
  type GroupMessageView,
  type ProjectInfo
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

const STATE_COLOR: Record<GroupMemberState, string> = {
  idle: "#b8b8b8",
  queued: "#8f8f8f",
  running: "#1a7f37",
  awaiting_approval: "#d97706",
  completed: "#1a7f37",
  failed: "#cf222e",
  cancelled: "#b8b8b8",
  interrupted: "#b8b8b8"
};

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
  const [activeId, setActiveId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftProject, setDraftProject] = useState(projects[0]?.path ?? "");
  const [draftIsolation, setDraftIsolation] = useState<"local" | "worktree">("worktree");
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
  const botOf = useMemo(() => new Map(collab.bots.map((b) => [b.id, b])), [collab.bots]);
  const pendingApprovalIds = useMemo(() => new Set(approvals.map((a) => a.approvalId)), [approvals]);

  useEffect(() => {
    if (!activeId && collab.groups.length > 0) setActiveId(collab.groups[0].id);
  }, [collab.groups, activeId]);

  useEffect(() => {
    if (activeId) void collab.openGroup(activeId).catch(() => undefined);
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
      const g = await collab.createGroup({
        name: draftName.trim(),
        projectPath: draftProject,
        isolation: draftIsolation,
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
        <div className="chat-msg user" key={m.id}>
          <div className="chat-bubble">{m.content}</div>
        </div>
      );
    }
    if (m.kind === "text" && m.sender === "system") {
      return (
        <div className="group-system" key={m.id}>
          {m.content}
        </div>
      );
    }
    if (m.kind === "progress") {
      return (
        <div className="group-progress" key={m.id}>
          <span className="group-avatar" title={bot?.name}>{bot?.avatar ?? "🤖"}</span>
          <span className="group-progress-name">{bot?.name ?? "机器人"}</span>
          <span className="group-progress-text">{m.content}</span>
          <span className="thread-time">{relativeTime(m.createdAt)}</span>
        </div>
      );
    }
    if (m.kind === "result") {
      const status = (m.meta?.status as GroupMemberState) ?? "completed";
      return (
        <div className="group-result" key={m.id}>
          <span className="group-avatar" title={bot?.name}>{bot?.avatar ?? "🤖"}</span>
          <span className="group-progress-name">{bot?.name ?? "机器人"}</span>
          <span className="chip" style={{ background: `${STATE_COLOR[status]}1a`, color: STATE_COLOR[status] }}>
            {STATE_LABEL[status] ?? status}
          </span>
          <span className="group-progress-text">{m.content}</span>
          {m.taskId && (
            <button type="button" className="btn" style={{ marginLeft: "auto" }} onClick={() => onOpenTask(m.taskId!)}>
              查看任务
            </button>
          )}
        </div>
      );
    }
    // approval 卡片
    const approvalId = String(m.meta?.approvalId ?? "");
    const pending = pendingApprovalIds.has(approvalId);
    const busy = approvalBusy[approvalId];
    return (
      <div className="group-approval" key={m.id}>
        <div className="group-approval-head">
          <span className="group-avatar">{bot?.avatar ?? "🤖"}</span>
          <span className="group-progress-name">{bot?.name ?? "机器人"}</span>
          <span className="chip chip-amber">等待人工审批</span>
          <div className="spacer" />
          <span className="thread-time">{relativeTime(m.createdAt)}</span>
        </div>
        <div className="lc-sub" style={{ whiteSpace: "pre-wrap" }}>{m.content}</div>
        {m.meta?.command && <code className="group-approval-cmd">$ {m.meta.command}</code>}
        {pending ? (
          <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
            <button type="button" className="btn btn-primary" disabled={Boolean(busy)} onClick={() => onResolve(approvalId, true)}>
              {busy === "approve" ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
              允许执行
            </button>
            <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => onResolve(approvalId, false)}>
              {busy === "reject" ? <Loader2 size={13} className="spin" /> : <X size={13} />}
              拒绝
            </button>
          </div>
        ) : (
          <div className="lc-sub" style={{ marginTop: 6 }}>审批已处理</div>
        )}
      </div>
    );
  };

  return (
    <div className="chat-view">
      <div className="chat-sessions">
        <button type="button" className="btn btn-primary" style={{ margin: 10 }} onClick={() => setCreating((v) => !v)}>
          <Plus size={14} />
          新建群聊
        </button>
        {creating && (
          <div className="group-create-form">
            <input className="dropdown-input" placeholder="群聊名称，如：登录页攻坚群" value={draftName} onChange={(e) => setDraftName(e.target.value)} />
            <select className="dropdown-input" value={draftProject} onChange={(e) => setDraftProject(e.target.value)}>
              {projects.length === 0 && <option value="">先添加项目</option>}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>{baseName(p.path)}</option>
              ))}
            </select>
            <select className="dropdown-input" value={draftIsolation} onChange={(e) => setDraftIsolation(e.target.value as "local" | "worktree")}>
              <option value="worktree">工作树隔离（推荐，并行互不踩踏）</option>
              <option value="local">直接在项目目录执行</option>
            </select>
            <div className="group-create-members">
              {collab.bots.length === 0 && <span className="lc-sub">还没有机器人，先到「机器人」面板创建</span>}
              {collab.bots.map((b) => (
                <label key={b.id} className="group-member-check">
                  <input
                    type="checkbox"
                    checked={draftMembers.includes(b.id)}
                    onChange={(e) =>
                      setDraftMembers((prev) => (e.target.checked ? [...prev, b.id] : prev.filter((id) => id !== b.id)))
                    }
                  />
                  <span>{b.avatar}</span>
                  <span>{b.name}</span>
                </label>
              ))}
            </div>
            {createError && <div style={{ color: "var(--red)", fontSize: 11 }}>{createError}</div>}
            <button type="button" className="btn btn-primary" disabled={!draftName.trim() || !draftProject} onClick={() => void createGroup()}>
              创建
            </button>
          </div>
        )}
        <div className="chat-session-list">
          {collab.groups.length === 0 && !creating && <div className="sidebar-empty">还没有群聊。创建群并拉入机器人，一条消息全员并行开工。</div>}
          {collab.groups.map((g) => {
            const gs = collab.statuses[g.id] ?? [];
            const working = gs.some((s) => s.status === "running" || s.status === "queued");
            const waiting = gs.some((s) => s.status === "awaiting_approval");
            return (
              <button
                type="button"
                key={g.id}
                className={`chat-session-row${g.id === activeId ? " active" : ""}`}
                onClick={() => setActiveId(g.id)}
              >
                <Users size={14} color="#8f8f8f" />
                <span className="chat-session-title" title={g.name}>{g.name}</span>
                {waiting ? (
                  <span className="status-dot" style={{ background: "#d97706" }} title="有待审批" />
                ) : working ? (
                  <Loader2 size={12} className="spin" color="#8f8f8f" />
                ) : null}
                <span className="thread-time">{g.memberIds.length} bot</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="chat-main">
        {active ? (
          <>
            <div className="group-header">
              <Users size={15} color="#5d5d5d" />
              <span className="group-title">{active.name}</span>
              <span className="chip chip-gray">{baseName(active.projectPath)}</span>
              {active.isolation === "worktree" && (
                <span className="chip chip-gray"><GitBranch size={11} /> 工作树隔离</span>
              )}
              <div className="spacer" />
              <select
                className="dropdown-input"
                style={{ maxWidth: 150 }}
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
                className="icon-btn"
                title="删除群聊（不删除机器人与任务）"
                onClick={() => {
                  void collab.deleteGroup(active.id);
                  setActiveId(null);
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
            <div className="group-members">
              {active.memberIds.length === 0 && <span className="lc-sub">群内还没有机器人，用右上角「拉机器人进群」添加成员</span>}
              {active.memberIds.map((id) => {
                const bot = botOf.get(id);
                const st = statuses.find((s) => s.botId === id);
                const state = st?.status ?? "idle";
                return (
                  <span className="group-member-pill" key={id} title={bot?.persona || bot?.name}>
                    <span className="group-avatar">{bot?.avatar ?? "🤖"}</span>
                    <span>{bot?.name ?? id}</span>
                    <span className="status-dot" style={{ background: STATE_COLOR[state] }} />
                    <span className="group-member-state">{STATE_LABEL[state]}</span>
                    {st?.taskId && (state === "running" || state === "awaiting_approval") && (
                      <button type="button" className="icon-btn" title="打开该机器人当前任务" onClick={() => onOpenTask(st.taskId!)}>
                        <Send size={10} />
                      </button>
                    )}
                    <button type="button" className="icon-btn" title="移出群聊" onClick={() => void collab.removeMember(active.id, id)}>
                      <X size={10} />
                    </button>
                  </span>
                );
              })}
            </div>
            <div className="chat-scroll" ref={scrollRef}>
              {messages.length === 0 && (
                <div className="chat-empty">
                  <Bot size={28} color="#b8b8b8" />
                  <h3>群聊已就绪</h3>
                  <p>发一条消息全员并行开工；用 @机器人名称 定向接力。每个机器人的进度、结果与审批会自动同步到群里。</p>
                </div>
              )}
              {messages.map(renderMessage)}
            </div>
            {sendError && <div className="chat-error">{sendError}</div>}
            <div className="composer chat-composer">
              <textarea
                rows={2}
                placeholder="向群里派活（Enter 发送）；@机器人名称 定向接力，不 @ 则全员并行…"
                value={text}
                disabled={disabled}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              <div className="composer-bar">
                {active.memberIds.map((id) => {
                  const bot = botOf.get(id);
                  if (!bot) return null;
                  return (
                    <button
                      type="button"
                      key={id}
                      className="picker-btn"
                      title={`定向派给 ${bot.name}`}
                      disabled={disabled}
                      onClick={() => setText((v) => `${v}${v && !v.endsWith(" ") ? " " : ""}@${bot.name} `)}
                    >
                      <AtSign size={12} />
                      {bot.name}
                    </button>
                  );
                })}
                <div className="spacer" />
                <button type="button" className="send-btn" disabled={!text.trim() || sending || disabled} title="发送（Enter）" onClick={() => void submit()}>
                  {sending ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="chat-empty">
            <Users size={28} color="#b8b8b8" />
            <h3>组建你的机器人小分队</h3>
            <p>先在「机器人」面板自定义角色，再创建群聊拉入成员；群内一条消息即可让所有机器人并行工作。</p>
          </div>
        )}
      </div>
    </div>
  );
}