import { useConfirmAction } from "../ConfirmAction";
import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import {
  Activity, Boxes, Braces, ChevronDown, ChevronRight, FileDiff, Kanban, Layers3,
  MessageSquare, MessageSquarePlus, MessageSquareText, MessagesSquare,
  Orbit, PanelLeftClose, PanelLeftOpen, Pencil, PenTool, Pin, Plus, Search,
  Telescope, Trash2, Workflow, X
} from "lucide-react";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import type { CollabApi } from "../../hooks/useCollab";
import { baseName, relativeTime, type BotInfo, type GroupThreadInfo } from "../../lib/workspace-types";
import { latestGroupPreview, messagePreview } from "../../lib/group-presentation";
import { resolveGroupProjectPaths } from "../GroupProjectsDialog";

const icons = [Layers3, Braces, Boxes, PenTool, Telescope, Orbit];
const pinKey = "ocira.groupChat.pinned";
function loadPins(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(pinKey) ?? "[]");
    if (Array.isArray(ids)) return ids.filter(id => typeof id === "string");
  } catch { /* Storage is optional. */ }
  return [];
}

function fallbackThreads(group: { id: string; defaultThreadId?: string; threads?: GroupThreadInfo[]; createdAt: number; updatedAt: number }): GroupThreadInfo[] {
  if (Array.isArray(group.threads) && group.threads.length > 0) return group.threads;
  return [{
    id: group.defaultThreadId ?? defaultGroupThreadId(group.id),
    groupId: group.id,
    title: "主对话",
    isDefault: true,
    messageCount: 0,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt
  }];
}

export function GroupNavigation({
  activity, collab, bots, activeId, activeThreadId, mode, collapsed,
  onToggle, onCreate, onSelect, onSelectThread, onCreateThread, onRenameThread, onDeleteThread, onMode
}: {
  activity?: React.ReactNode;
  collab: CollabApi;
  bots: Map<string, BotInfo>;
  activeId: string | null;
  activeThreadId: string | null;
  mode: "chat" | "runs";
  collapsed: boolean;
  onToggle: () => void;
  onCreate: () => void;
  onSelect: (id: string) => void;
  onSelectThread: (groupId: string, threadId: string) => void;
  onCreateThread: (groupId: string) => void;
  onRenameThread?: (groupId: string, threadId: string, title: string) => Promise<void> | void;
  onDeleteThread?: (groupId: string, threadId: string) => Promise<void> | void;
  onMode: (mode: "chat" | "runs") => void;
}) {
  const confirmAction = useConfirmAction(activeId);
  const [pins, setPins] = useState(loadPins);
  const [search, setSearch] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set(activeId ? [activeId] : []));
  const [editingThread, setEditingThread] = useState<{ groupId: string; threadId: string; draft: string } | null>(null);
  const messages = useStore(collab.streams, state => state.messages);
  const roster = useStore(collab.streams, state => state.roster);

  // 选中某个群时自动展开该群下的对话列表
  useEffect(() => {
    if (!activeId) return;
    setExpandedGroups((prev) => {
      if (prev.has(activeId)) return prev;
      const next = new Set(prev);
      next.add(activeId);
      return next;
    });
  }, [activeId]);

  const groups = useMemo(() => {
    const query = search.toLowerCase().trim();
    return collab.groups.flatMap(group => {
      const threads = collab.threads[group.id]?.length ? collab.threads[group.id]! : fallbackThreads(group);
      const projectPaths = resolveGroupProjectPaths(group);
      const members = group.memberIds.map(id => bots.get(id)?.name).join(" ");
      const byGroupMeta = !query || [group.name, ...projectPaths, members].some(s => s.toLowerCase().includes(query));

      const matchedThreads = threads.filter((thread) => {
        if (!query || byGroupMeta) return true;
        if (thread.title.toLowerCase().includes(query)) return true;
        if (thread.lastMessagePreview?.toLowerCase().includes(query)) return true;
        const threadHistory = messages[thread.id] ?? [];
        return Boolean(latestGroupPreview(threadHistory, query));
      });
      if (!byGroupMeta && matchedThreads.length === 0) return [];

      // 优先从最新活跃对话的已加载消息或服务端预览中取摘要
      const primaryThread = threads[0];
      const history = primaryThread ? (messages[primaryThread.id] ?? []) : [];
      const msg = latestGroupPreview(history, byGroupMeta ? "" : query);
      const speaker = msg?.sender === "user" ? "我" : msg?.botId && bots.get(msg.botId)?.name;
      const content = msg ? messagePreview(msg) : primaryThread?.lastMessagePreview;
      const projectSummary = projectPaths.length > 1
        ? `${baseName(projectPaths[0]!)} +${projectPaths.length - 1}`
        : baseName(group.projectPath);
      const latestTime = Math.max(
        group.updatedAt,
        ...threads.map((t) => Math.max(t.updatedAt, t.lastMessageAt ?? 0)),
        history.at(-1)?.createdAt ?? 0
      );
      return [{
        group,
        threads: query ? matchedThreads : threads,
        allThreadCount: threads.length,
        pinned: pins.includes(group.id),
        time: latestTime,
        preview: content
          ? (speaker ? speaker + "：" : "") + content.slice(0, 120)
          : projectSummary + " · " + group.memberIds.length + " 位成员"
      }];
    }).sort((a, b) => b.time - a.time);
  }, [collab.groups, collab.threads, bots, messages, pins, search]);

  const togglePin = (id: string) => {
    const next = pins.includes(id) ? pins.filter(key => key !== id) : [...pins, id];
    setPins(next);
    try { localStorage.setItem(pinKey, JSON.stringify(next)); } catch { /* Keep session pins. */ }
  };

  const toggleExpand = (id: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const commitThreadRename = async () => {
    if (!editingThread) return;
    const { groupId, threadId, draft } = editingThread;
    setEditingThread(null);
    const trimmed = draft.trim();
    if (!trimmed) return;
    await onRenameThread?.(groupId, threadId, trimmed);
  };

  const toggleLabel = collapsed ? "展开群聊列表" : "收起群聊列表";
  return <nav id="group-list-panel" className="gc-nav" data-collapsed={collapsed} aria-label="群聊列表">
    <div className="gc-nav-heading">
      {!collapsed && <strong className="text-fg">群聊</strong>}
      <button className="gc-icon" type="button" aria-label={toggleLabel} title={toggleLabel}
        aria-expanded={!collapsed} aria-controls="group-list-panel" onClick={() => { setSearch(""); onToggle(); }}>
        {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
      </button>
    </div>
    {!collapsed && <label className="gc-find">
      <Search size={15} />
      <input value={search} placeholder="搜索群聊、对话或消息" aria-label="搜索群聊、对话、成员和已加载的消息"
        title="搜索群聊、对话、项目、成员和已加载的消息" onChange={e => setSearch(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape") setSearch(""); }} />
      {search && <button type="button" aria-label="清空搜索" onClick={() => setSearch("")}><X size={14} /></button>}
    </label>}
    <div className="gc-mode">
      <button type="button" aria-pressed={mode === "chat"} title="群聊" onClick={() => onMode("chat")}>
        <MessagesSquare size={15} />{!collapsed && "群聊"}
      </button>
      <button type="button" aria-pressed={mode === "runs"} title="运行" onClick={() => onMode("runs")}>
        <Workflow size={15} />{!collapsed && "运行"}
      </button>
    </div>
    <div className="gc-nav-label">{!collapsed && (search ? "搜索结果" : pins.length > 0 ? "群聊列表" : "最近群聊")}
      <button
        type="button"
        className={collapsed ? "gc-icon" : "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg"}
        aria-label="新建群聊"
        title="新建群聊"
        onClick={onCreate}
      >
        <Plus size={14} />{!collapsed && <span>新建</span>}
      </button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {[true, false].map(pinned => {
        const rows = groups.filter(g => g.pinned === pinned);
        if (!rows.length) return null;
        return <div key={String(pinned)}>
          {!collapsed && pins.length > 0 && <div className="gc-nav-label">{pinned ? "置顶群聊" : "最近"}</div>}
          {rows.map(({ group, threads, allThreadCount, preview, time }) => {
            const status = collab.statuses[group.id] ?? [];
            const waiting = status.some(s => s.status === "awaiting_approval" || s.status === "waiting_input");
            const running = status.some(s => s.status === "running" || s.status === "queued")
              || threads.some((t) => (roster[t.id]?.length ?? 0) > 0);
            const icon = Array.from(group.id).reduce((n, char) => n + char.charCodeAt(0), 0) % icons.length;
            const Icon = icons[icon];
            const pinTitle = (pinned ? "取消置顶" : "置顶") + group.name;
            const isExpanded = !collapsed && (Boolean(search.trim()) || expandedGroups.has(group.id));
            return <div key={group.id}>
              <div className="gc-nav-row">
                <button type="button" className="gc-group" aria-label={group.name} title={group.name + " · " + preview}
                  aria-current={mode === "chat" && activeId === group.id && !isExpanded}
                  onClick={() => {
                    setSearch("");
                    onSelect(group.id);
                    setExpandedGroups((prev) => {
                      const next = new Set(prev);
                      next.add(group.id);
                      return next;
                    });
                  }}>
                  {!collapsed && (
                    <span
                      role="button"
                      tabIndex={-1}
                      className="gc-group-chevron"
                      title={isExpanded ? "收起群内对话" : "展开群内对话"}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleExpand(group.id);
                      }}
                    >
                      {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                  )}
                  <span className="gc-mark" data-tone={icon}><Icon size={16} />
                    {(waiting || running) && <i className={waiting ? "bg-amber" : "bg-green"} title={waiting ? "等待处理" : "工作中"} />}
                  </span>
                  {!collapsed && <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1">
                      <b className="min-w-0 flex-1 truncate">{group.name}</b>
                      {allThreadCount > 1 && (
                        <span className="shrink-0 text-[10.5px] font-normal text-fg-faint tabular-nums">
                          {allThreadCount}
                        </span>
                      )}
                      <time>{relativeTime(time)}</time>
                    </span>
                    <span className="mt-0.5 block truncate text-[11.5px] text-fg-faint">{preview}</span>
                  </span>}
                </button>
                {!collapsed && (
                  <div className="gc-group-actions">
                    <button
                      type="button"
                      className="gc-icon"
                      aria-label={`在${group.name}中新开对话`}
                      title="在此群聊中新开对话"
                      onClick={(e) => {
                        e.stopPropagation();
                        setExpandedGroups((prev) => new Set(prev).add(group.id));
                        onCreateThread(group.id);
                      }}
                    >
                      <MessageSquarePlus size={13} />
                    </button>
                    <button
                      className="gc-icon"
                      type="button"
                      aria-label={pinTitle}
                      title={pinTitle}
                      aria-pressed={pinned}
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePin(group.id);
                      }}
                    >
                      <Pin size={13} />
                    </button>
                  </div>
                )}
              </div>
              {isExpanded && (
                <div className="gc-threads" role="group" aria-label={`${group.name}的对话列表`}>
                  {threads.map((thread) => {
                    const isCurrent = mode === "chat" && activeId === group.id && activeThreadId === thread.id;
                    const isLive = (roster[thread.id]?.length ?? 0) > 0;
                    const isEditing = editingThread?.groupId === group.id && editingThread?.threadId === thread.id;
                    if (isEditing) {
                      return (
                        <div className="gc-thread-row px-1 py-0.5" key={thread.id}>
                          <input
                            aria-label="重命名群对话"
                            className="oc-field w-full rounded-md px-2 py-1 text-xs text-fg"
                            autoFocus
                            value={editingThread.draft}
                            onChange={(e) => setEditingThread({ ...editingThread, draft: e.target.value })}
                            onBlur={() => void commitThreadRename()}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void commitThreadRename();
                              if (e.key === "Escape") setEditingThread(null);
                            }}
                          />
                        </div>
                      );
                    }
                    return (
                      <div className="gc-thread-row" key={thread.id}>
                        <button
                          type="button"
                          className="gc-thread"
                          aria-current={isCurrent ? "true" : undefined}
                          title={thread.lastMessagePreview ? `${thread.title} · ${thread.lastMessagePreview}` : thread.title}
                          onClick={() => {
                            setSearch("");
                            onSelectThread(group.id, thread.id);
                          }}
                        >
                          <MessageSquare size={12} className="shrink-0 opacity-70" />
                          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                          {isLive && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-green" title="正在回复" />}
                          <time>{relativeTime(thread.lastMessageAt ?? thread.updatedAt)}</time>
                        </button>
                        <div className="gc-thread-actions">
                          {onRenameThread && (
                            <button
                              type="button"
                              aria-label={`重命名对话 ${thread.title}`}
                              title="重命名对话"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingThread({ groupId: group.id, threadId: thread.id, draft: thread.title });
                              }}
                            >
                              <Pencil size={11} />
                            </button>
                          )}
                          {onDeleteThread && !thread.isDefault && (
                            <button
                              type="button"
                              data-danger="true"
                              aria-label={`删除对话 ${thread.title}`}
                              title="删除对话"
                              onClick={async (e) => {
                                e.stopPropagation();
                                if (!await confirmAction({ title: `删除对话「${thread.title}」？`,
                                  description: "将删除该对话的消息和计划。群成员、群交接和任务板会保留。",
                                  confirmLabel: "删除对话", tone: "danger" })) return;
                                void onDeleteThread(group.id, thread.id);
                              }}
                            >
                              <Trash2 size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>;
          })}
        </div>;
      })}
      {!groups.length && !collapsed && <p className="px-3 text-xs text-fg-muted">{search ? "没有匹配的群聊或消息" : "新建群聊，邀请成员一起协作。"}</p>}
    </div>
    {activity}
  </nav>;
}

const views = [
  ["messages", "消息", MessageSquareText], ["visual", "协作", Activity],
  ["board", "任务板", Kanban], ["changes", "变更", FileDiff]
] as const;
export type GroupView = typeof views[number][0];

export function GroupTabs({ view, count, onChange }: { view: GroupView; count: number; onChange: (value: GroupView) => void }) {
  return <nav aria-label="群聊视图" className="gc-tabs">
    {views.map(([value, label, Icon]) => <button type="button" key={value} aria-pressed={value === view}
      aria-label={value === "changes" ? "变更文件" : label} onClick={() => onChange(value)}>
      <Icon size={16} />{label}{value === "changes" && count > 0 && <small>{count}</small>}
    </button>)}
    <i style={{ transform: "translateX(" + views.findIndex(([key]) => key === view) * 100 + "%)" }} />
  </nav>;
}
