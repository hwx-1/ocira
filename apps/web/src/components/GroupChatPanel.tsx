"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Check, Loader2, Plus, Send, Trash2, Users, X } from "lucide-react";
import type { ExpertConfig, GroupInfo, GroupMemberState, ProjectInfo } from "@myagent/protocol-sdk";
import type { CollabApi } from "@/lib/use-collab";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { relativeTime } from "@/lib/timeline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface GroupChatPanelProps {
  collab: CollabApi;
  experts: ExpertConfig[];
  projects: ProjectInfo[];
  connected: boolean;
  pendingApprovalIds: Set<string>;
  onResolveApproval: (approvalId: string, approved: boolean) => void;
}

const MEMBER_STATE_LABEL: Record<GroupMemberState, string> = {
  idle: "空闲",
  queued: "排队中",
  running: "执行中",
  awaiting_approval: "待审批",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断"
};

function memberStateVariant(state: GroupMemberState): "secondary" | "warning" | "success" | "destructive" {
  if (state === "running" || state === "queued" || state === "awaiting_approval") return "warning";
  if (state === "completed") return "success";
  if (state === "failed" || state === "interrupted") return "destructive";
  return "secondary";
}

/** 群聊协作：机器人 + 群房间 + 消息流（无 @ 全员并行，@某机器人定向接力） */
export function GroupChatPanel({
  collab,
  experts,
  projects,
  connected,
  pendingApprovalIds,
  onResolveApproval
}: GroupChatPanelProps) {
  const { bots, groups, messages, statuses, openGroup, createBot, deleteBot, createGroup, deleteGroup, addMember, removeMember, sendGroupMessage } =
    collab;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [showBotForm, setShowBotForm] = useState(false);
  const [botName, setBotName] = useState("");
  const [botAvatar, setBotAvatar] = useState("🤖");
  const [botExpert, setBotExpert] = useState("");
  const [botPersona, setBotPersona] = useState("");
  const [botBusy, setBotBusy] = useState(false);

  const [showGroupForm, setShowGroupForm] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupProject, setGroupProject] = useState("");
  const [groupIsolation, setGroupIsolation] = useState<"local" | "worktree">("worktree");
  const [groupMembers, setGroupMembers] = useState<string[]>([]);
  const [groupBusy, setGroupBusy] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);

  const selected: GroupInfo | null = useMemo(
    () => groups.find((g) => g.id === selectedId) ?? null,
    [groups, selectedId]
  );
  const groupMessages = selected ? (messages[selected.id] ?? []) : [];
  const memberStatuses = selected ? (statuses[selected.id] ?? []) : [];
  const botName_ = (id: string | null) => bots.find((b) => b.id === id)?.name ?? "机器人";

  useEffect(() => {
    if (!selectedId) return;
    void openGroup(selectedId).catch((err) => setError(rpcErrorMessage(err, "加载群消息失败")));
  }, [selectedId, openGroup]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [groupMessages.length, selectedId]);

  useEffect(() => {
    if (!groupProject && projects.length > 0) setGroupProject(projects[0].path);
  }, [projects, groupProject]);

  useEffect(() => {
    if (!botExpert && experts.length > 0) setBotExpert(experts[0].id);
  }, [experts, botExpert]);

  const send = async () => {
    const text = draft.trim();
    if (!selected || !text || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendGroupMessage(selected.id, text);
      setDraft("");
    } catch (err) {
      setError(rpcErrorMessage(err, "发送失败"));
    } finally {
      setSending(false);
    }
  };

  const submitBot = async () => {
    if (!botName.trim() || !botExpert || botBusy) return;
    setBotBusy(true);
    setError(null);
    try {
      await createBot({
        name: botName.trim(),
        avatar: botAvatar.trim() || "🤖",
        expertId: botExpert,
        persona: botPersona.trim() || undefined
      });
      setBotName("");
      setBotPersona("");
      setShowBotForm(false);
    } catch (err) {
      setError(rpcErrorMessage(err, "创建机器人失败"));
    } finally {
      setBotBusy(false);
    }
  };

  const submitGroup = async () => {
    if (!groupName.trim() || !groupProject.trim() || groupBusy) return;
    setGroupBusy(true);
    setError(null);
    try {
      const group = await createGroup({
        name: groupName.trim(),
        projectPath: groupProject.trim(),
        isolation: groupIsolation,
        memberIds: groupMembers
      });
      setGroupName("");
      setGroupMembers([]);
      setShowGroupForm(false);
      setSelectedId(group.id);
    } catch (err) {
      setError(rpcErrorMessage(err, "创建群失败"));
    } finally {
      setGroupBusy(false);
    }
  };

  return (
    <div className="flex flex-col md:h-full md:flex-row">
      {/* 群与机器人 */}
      <aside className="flex w-full shrink-0 flex-col border-b border-border md:w-64 md:border-b-0 md:border-r">
        <div className="flex items-center gap-2 px-3 py-2.5">
          <Users className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-medium">群聊</span>
          <span className="text-caption text-muted-foreground">{groups.length}</span>
          <div className="flex-1" />
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setShowGroupForm((v) => !v)}
            disabled={!connected}
            className="h-7 gap-1 px-2 text-caption"
          >
            <Plus className="h-3.5 w-3.5" />
            新建群
          </Button>
        </div>

        {showGroupForm && (
          <div className="space-y-2 border-b border-border bg-surface p-3">
            <Input
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="群名称"
              aria-label="群名称"
              className="h-8 text-caption"
            />
            <Input
              value={groupProject}
              onChange={(e) => setGroupProject(e.target.value)}
              placeholder="项目绝对路径"
              aria-label="群项目路径"
              className="h-8 text-caption"
            />
            <select
              value={groupIsolation}
              onChange={(e) => setGroupIsolation(e.target.value === "local" ? "local" : "worktree")}
              aria-label="隔离方式"
              className="h-8 w-full rounded-lg border border-input bg-background px-2 text-caption"
            >
              <option value="worktree">每个机器人独立工作树</option>
              <option value="local">共享项目目录</option>
            </select>
            {bots.length > 0 && (
              <div className="max-h-28 space-y-1 overflow-y-auto">
                {bots.map((b) => (
                  <label key={b.id} className="flex items-center gap-2 text-caption">
                    <input
                      type="checkbox"
                      checked={groupMembers.includes(b.id)}
                      onChange={(e) =>
                        setGroupMembers((prev) => (e.target.checked ? [...prev, b.id] : prev.filter((id) => id !== b.id)))
                      }
                    />
                    <span className="truncate">
                      {b.avatar} {b.name}
                    </span>
                  </label>
                ))}
              </div>
            )}
            <div className="flex gap-2">
              <Button size="sm" onClick={() => void submitGroup()} disabled={groupBusy} className="h-8 flex-1 text-caption">
                {groupBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "创建"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setShowGroupForm(false)} className="h-8 px-2 text-caption">
                取消
              </Button>
            </div>
          </div>
        )}

        <div className="flex gap-2 overflow-x-auto p-2 md:min-h-0 md:flex-1 md:flex-col md:overflow-y-auto">
          {groups.length === 0 ? (
            <p className="px-1 py-4 text-caption leading-relaxed text-muted-foreground">
              还没有群。先创建机器人，再建群把多个机器人放进同一项目并行协作。
            </p>
          ) : (
            groups.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => setSelectedId(g.id)}
                aria-current={g.id === selectedId ? "true" : undefined}
                className={`w-48 shrink-0 rounded-lg border px-2.5 py-2 text-left md:w-full ${
                  g.id === selectedId ? "border-border-strong bg-muted" : "border-transparent hover:bg-surface"
                }`}
              >
                <div className="truncate text-caption font-medium">{g.name}</div>
                <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                  {g.memberIds.length} 个机器人 · {g.isolation === "worktree" ? "独立工作树" : "共享目录"}
                </div>
              </button>
            ))
          )}
        </div>

        <div className="border-t border-border p-2">
          <div className="flex items-center gap-2 px-1 pb-1">
            <Bot className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="text-caption font-medium">机器人 ({bots.length})</span>
            <div className="flex-1" />
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setShowBotForm((v) => !v)}
              disabled={!connected}
              className="h-6 gap-1 px-1.5 text-[11px]"
            >
              <Plus className="h-3 w-3" />
              新建
            </Button>
          </div>

          {showBotForm && (
            <div className="mb-2 space-y-2 rounded-lg border border-border bg-surface p-2">
              <div className="flex gap-1.5">
                <Input
                  value={botAvatar}
                  onChange={(e) => setBotAvatar(e.target.value)}
                  aria-label="机器人头像"
                  className="h-8 w-12 text-center text-caption"
                />
                <Input
                  value={botName}
                  onChange={(e) => setBotName(e.target.value)}
                  placeholder="机器人名称"
                  aria-label="机器人名称"
                  className="h-8 flex-1 text-caption"
                />
              </div>
              <select
                value={botExpert}
                onChange={(e) => setBotExpert(e.target.value)}
                aria-label="专家基座"
                className="h-8 w-full rounded-lg border border-input bg-background px-2 text-caption"
              >
                {experts.map((ex) => (
                  <option key={ex.id} value={ex.id}>
                    {ex.name}
                  </option>
                ))}
              </select>
              <textarea
                value={botPersona}
                onChange={(e) => setBotPersona(e.target.value)}
                rows={2}
                placeholder="岗位设定（可选），例如：只负责前端组件与样式"
                aria-label="岗位设定"
                className="w-full resize-none rounded-lg border border-input bg-background p-2 text-caption focus:outline-none focus:ring-2 focus:ring-ring"
              />
              <div className="flex gap-2">
                <Button size="sm" onClick={() => void submitBot()} disabled={botBusy} className="h-7 flex-1 text-caption">
                  {botBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "创建"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setShowBotForm(false)} className="h-7 px-2 text-caption">
                  取消
                </Button>
              </div>
            </div>
          )}

          <div className="max-h-40 space-y-1 overflow-y-auto">
            {bots.map((b) => (
              <div key={b.id} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-caption hover:bg-surface">
                <span>{b.avatar}</span>
                <span className="min-w-0 flex-1 truncate">{b.name}</span>
                <button
                  type="button"
                  onClick={() => void deleteBot(b.id)}
                  aria-label={`删除机器人 ${b.name}`}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </aside>

      {/* 消息流 */}
      <div className="flex min-w-0 flex-1 flex-col">
        {error && <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-caption text-red-700">{error}</div>}

        {selected ? (
          <>
            <header className="flex items-center gap-2 border-b border-border px-4 py-2.5">
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{selected.name}</span>
              <span className="hidden truncate text-caption text-muted-foreground sm:inline">{selected.projectPath}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (!window.confirm(`删除群「${selected.name}」？群消息将一并删除。`)) return;
                  void deleteGroup(selected.id).then(() => setSelectedId(null));
                }}
                aria-label="删除群"
                className="h-7 w-7 p-0 text-destructive"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </header>

            <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
              <div className="mx-auto max-w-3xl space-y-3">
                {groupMessages.length === 0 && (
                  <p className="py-8 text-center text-caption text-muted-foreground">
                    群里还没有消息。直接发言 = 全员并行开工；@机器人名称 = 定向派给该机器人。
                  </p>
                )}
                {groupMessages.map((m) => {
                  if (m.sender === "user") {
                    return (
                      <div key={m.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl bg-muted px-3.5 py-2 text-sm leading-6">{m.content}</div>
                      </div>
                    );
                  }
                  if (m.sender === "system") {
                    return (
                      <p key={m.id} className="text-center text-caption text-muted-foreground">
                        {m.content}
                      </p>
                    );
                  }
                  const pendingApproval = m.kind === "approval" && m.meta?.approvalId && pendingApprovalIds.has(m.meta.approvalId);
                  return (
                    <div key={m.id} className="flex gap-2">
                      <span className="mt-0.5 shrink-0 text-base">{bots.find((b) => b.id === m.botId)?.avatar ?? "🤖"}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 text-caption text-muted-foreground">
                          <span className="font-medium text-foreground">{botName_(m.botId)}</span>
                          {m.meta?.nodeTitle && <span>· {m.meta.nodeTitle}</span>}
                          {m.meta?.status && <Badge variant="secondary">{m.meta.status}</Badge>}
                          <span className="ml-auto">{relativeTime(m.createdAt)}</span>
                        </div>
                        <div
                          className={`mt-1 rounded-lg border px-3 py-2 text-sm leading-6 ${
                            m.kind === "approval" ? "border-amber-200 bg-amber-50/50" : "border-border bg-surface"
                          }`}
                        >
                          {m.content}
                          {m.meta?.command && (
                            <pre className="mt-2 overflow-x-auto rounded-lg bg-[var(--gray-12)] p-2 text-caption text-[var(--gray-4)]">
                              $ {m.meta.command}
                            </pre>
                          )}
                          {m.meta?.error && <p className="mt-1 text-caption text-destructive">{m.meta.error}</p>}
                          {pendingApproval && m.meta?.approvalId && (
                            <div className="mt-2 flex gap-2">
                              <Button
                                size="sm"
                                variant="success"
                                onClick={() => onResolveApproval(m.meta!.approvalId!, true)}
                                className="h-7 gap-1 text-caption"
                              >
                                <Check className="h-3 w-3" />
                                允许执行
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                onClick={() => onResolveApproval(m.meta!.approvalId!, false)}
                                className="h-7 gap-1 text-caption"
                              >
                                <X className="h-3 w-3" />
                                拒绝
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="border-t border-border px-4 py-3">
              <div className="mx-auto flex max-w-3xl items-end gap-2">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  rows={2}
                  placeholder="在群里发言；@机器人名称 定向派发，不 @ 则全员并行开工"
                  aria-label="群消息"
                  disabled={!connected}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                  className="flex-1 resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm leading-6 focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
                />
                <Button onClick={() => void send()} disabled={!connected || !draft.trim() || sending} className="gap-1.5">
                  {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  发送
                </Button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <Users className="h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm font-medium">群聊协作</p>
            <p className="max-w-md text-caption leading-relaxed text-muted-foreground">
              选择或新建一个群：多个机器人在同一项目下并行工作，各自进度、结果与审批卡片实时回到群里。
            </p>
          </div>
        )}
      </div>

      {/* 成员状态 */}
      {selected && (
        <aside className="w-full shrink-0 border-t border-border p-3 lg:w-64 lg:border-l lg:border-t-0">
          <p className="mb-2 text-sm font-medium">成员 ({selected.memberIds.length})</p>
          <div className="space-y-1.5">
            {selected.memberIds.map((botId) => {
              const bot = bots.find((b) => b.id === botId);
              const st = memberStatuses.find((s) => s.botId === botId);
              return (
                <div key={botId} className="flex items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5">
                  <span>{bot?.avatar ?? "🤖"}</span>
                  <span className="min-w-0 flex-1 truncate text-caption">{bot?.name ?? botId}</span>
                  {st && <Badge variant={memberStateVariant(st.status)}>{MEMBER_STATE_LABEL[st.status]}</Badge>}
                  <button
                    type="button"
                    onClick={() => void removeMember(selected.id, botId)}
                    aria-label={`移出 ${bot?.name ?? botId}`}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>

          {bots.filter((b) => !selected.memberIds.includes(b.id)).length > 0 && (
            <div className="mt-3">
              <p className="mb-1.5 text-caption text-muted-foreground">添加成员</p>
              <div className="flex flex-wrap gap-1.5">
                {bots
                  .filter((b) => !selected.memberIds.includes(b.id))
                  .map((b) => (
                    <Button
                      key={b.id}
                      size="sm"
                      variant="secondary"
                      onClick={() => void addMember(selected.id, b.id)}
                      className="h-7 gap-1 px-2 text-caption"
                    >
                      <Plus className="h-3 w-3" />
                      {b.name}
                    </Button>
                  ))}
              </div>
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
