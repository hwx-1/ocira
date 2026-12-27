import { useMemo, useState } from "react";
import { useStore } from "zustand";
import {
  Activity, Boxes, Braces, FileDiff, Kanban, Layers3, MessageSquareText, MessagesSquare,
  Orbit, PanelLeftClose, PanelLeftOpen, PenTool, Pin, Plus, Search, Telescope, Workflow, X
} from "lucide-react";
import type { CollabApi } from "../../hooks/useCollab";
import { baseName, relativeTime, type BotInfo } from "../../lib/workspace-types";
import { latestGroupPreview, messagePreview } from "../../lib/group-presentation";

const icons = [Layers3, Braces, Boxes, PenTool, Telescope, Orbit];
const pinKey = "ocira.groupChat.pinned";
function loadPins(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(pinKey) ?? "[]");
    if (Array.isArray(ids)) return ids.filter(id => typeof id === "string");
  } catch { /* Storage is optional. */ }
  return [];
}

export function GroupNavigation({ activity, collab, bots, activeId, mode, collapsed, onToggle, onCreate, onSelect, onMode }: {
  activity?: React.ReactNode;
  collab: CollabApi;
  bots: Map<string, BotInfo>;
  activeId: string | null;
  mode: "chat" | "runs";
  collapsed: boolean;
  onToggle: () => void;
  onCreate: () => void;
  onSelect: (id: string) => void;
  onMode: (mode: "chat" | "runs") => void;
}) {
  const [pins, setPins] = useState(loadPins);
  const [search, setSearch] = useState("");
  const messages = useStore(collab.streams, state => state.messages);
  const groups = useMemo(() => {
    const query = search.toLowerCase().trim();
    return collab.groups.flatMap(group => {
      const history = messages[group.id] ?? [];
      const members = group.memberIds.map(id => bots.get(id)?.name).join(" ");
      const byName = !query || [group.name, group.projectPath, members].some(s => s.toLowerCase().includes(query));
      const msg = latestGroupPreview(history, byName ? "" : query);
      if (!byName && !msg) return [];
      const speaker = msg?.sender === "user" ? "我" : msg?.botId && bots.get(msg.botId)?.name;
      const content = msg && messagePreview(msg);
      return [{
        group, pinned: pins.includes(group.id), time: Math.max(history.at(-1)?.createdAt ?? 0, group.updatedAt),
        preview: content ? (speaker ? speaker + "：" : "") + content.slice(0, 120)
          : baseName(group.projectPath) + " · " + group.memberIds.length + " 位成员"
      }];
    }).sort((a, b) => b.time - a.time);
  }, [collab.groups, bots, messages, pins, search]);

  const togglePin = (id: string) => {
    const next = pins.includes(id) ? pins.filter(key => key !== id) : [...pins, id];
    setPins(next);
    try { localStorage.setItem(pinKey, JSON.stringify(next)); } catch { /* Keep session pins. */ }
  };
  const toggleLabel = collapsed ? "展开群聊列表" : "收起群聊列表";
  return <nav id="group-list-panel" className="gc-nav" data-collapsed={collapsed} aria-label="群聊列表">
    <div className="gc-nav-heading">
      {!collapsed && <><MessagesSquare size={20} className="text-accent" /><strong>群聊</strong></>}
      <button className="gc-icon" type="button" aria-label={toggleLabel} title={toggleLabel}
        aria-expanded={!collapsed} aria-controls="group-list-panel" onClick={() => { setSearch(""); onToggle(); }}>
        {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
      </button>
    </div>
    {!collapsed && <label className="gc-find">
      <Search size={15} />
      <input value={search} placeholder="搜索群聊或消息" aria-label="搜索群聊、成员和已加载的消息"
        title="搜索群聊、项目、成员和已加载的消息" onChange={e => setSearch(e.target.value)}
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
    <div className="gc-nav-label">{!collapsed && (search ? "搜索结果" : pins.length > 0 ? "群聊列表" : "最近")}
      <button type="button" className="gc-icon" aria-label="新建群聊" title="新建群聊" onClick={onCreate}><Plus size={17} /></button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {[true, false].map(pinned => {
        const rows = groups.filter(g => g.pinned === pinned);
        if (!rows.length) return null;
        return <div key={String(pinned)}>
          {!collapsed && pins.length > 0 && <div className="gc-nav-label">{pinned ? "置顶群聊" : "最近"}</div>}
          {rows.map(({group, preview, time}) => {
            const status = collab.statuses[group.id] ?? [];
            const waiting = status.some(s => s.status === "awaiting_approval" || s.status === "waiting_input");
            const running = status.some(s => s.status === "running" || s.status === "queued");
            const icon = Array.from(group.id).reduce((n, char) => n + char.charCodeAt(0), 0) % icons.length;
            const Icon = icons[icon];
            const pinTitle = (pinned ? "取消置顶" : "置顶") + group.name;
            return <div className="gc-nav-row" key={group.id}>
              <button type="button" className="gc-group" aria-label={group.name} title={group.name + " · " + preview}
                aria-current={mode === "chat" && activeId === group.id} onClick={() => { setSearch(""); onSelect(group.id); }}>
                <span className="gc-mark" data-tone={icon}><Icon size={19} />
                  {(waiting || running) && <i className={waiting ? "bg-amber" : "bg-green"} title={waiting ? "等待处理" : "工作中"} />}
                </span>
                {!collapsed && <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1">
                    <b className="min-w-0 flex-1 truncate">{group.name}</b>
                    <time>{relativeTime(time)}</time>
                  </span>
                  <span className="mt-1 block truncate text-xs opacity-75">{preview}</span>
                </span>}
              </button>
              {!collapsed && <button className="gc-pin gc-icon" type="button" aria-label={pinTitle} title={pinTitle}
                aria-pressed={pinned} onClick={() => togglePin(group.id)}><Pin size={13} /></button>}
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
