import React, { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import {
  Activity,
  Ellipsis,
  FileDiff,
  Kanban,
  MessageSquareText,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  Search,
  Workflow,
  X
} from "lucide-react";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import type { CollabApi } from "../../hooks/useCollab";
import { baseName, relativeTime, type BotInfo, type GroupThreadInfo } from "../../lib/workspace-types";
import { latestGroupPreview, messagePreview } from "../../lib/group-presentation";
import { sortGroupThreads } from "../../lib/group-last-thread";
import { resolveGroupProjectPaths } from "../GroupProjectsDialog";
import { GroupAvatar } from "./GroupAvatar";

const pinKey = "ocira.groupChat.pinned";
function loadPins(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(pinKey) ?? "[]");
    if (Array.isArray(ids)) return ids.filter((id) => typeof id === "string");
  } catch {
    /* Storage is optional. */
  }
  return [];
}

function fallbackThreads(group: {
  id: string;
  defaultThreadId?: string;
  threads?: GroupThreadInfo[];
  createdAt: number;
  updatedAt: number;
}): GroupThreadInfo[] {
  if (Array.isArray(group.threads) && group.threads.length > 0) return group.threads;
  return [
    {
      id: group.defaultThreadId ?? defaultGroupThreadId(group.id),
      groupId: group.id,
      title: "主对话",
      isDefault: true,
      messageCount: 0,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt
    }
  ];
}

export function GroupNavigation({
  collab,
  bots,
  activeId,
  unreadGroupIds,
  mode,
  collapsed,
  narrowOverlay = false,
  searchInputRef,
  onToggle,
  onCreate,
  onSelect,
  onMode
}: {
  collab: CollabApi;
  bots: Map<string, BotInfo>;
  activeId: string | null;
  unreadGroupIds?: ReadonlySet<string>;
  mode: "chat" | "runs";
  collapsed: boolean;
  narrowOverlay?: boolean;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onToggle: () => void;
  onCreate: () => void;
  onSelect: (id: string) => void;
  onMode: (mode: "chat" | "runs") => void;
}) {
  const [pins, setPins] = useState(loadPins);
  const [search, setSearch] = useState("");
  const [menuGroupId, setMenuGroupId] = useState<string | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const messages = useStore(collab.streams, (state) => state.messages);
  const roster = useStore(collab.streams, (state) => state.roster);

  // Close row overflow menu on outside click
  useEffect(() => {
    if (!menuGroupId) return;
    const onDown = (event: MouseEvent) => {
      if (navRef.current && !navRef.current.contains(event.target as Node)) {
        setMenuGroupId(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuGroupId]);

  const groups = useMemo(() => {
    const query = search.toLowerCase().trim();
    return collab.groups
      .flatMap((group) => {
        const rawThreads = collab.threads[group.id]?.length ? collab.threads[group.id]! : fallbackThreads(group);
        const threads = sortGroupThreads(rawThreads);
        const projectPaths = resolveGroupProjectPaths(group);
        const groupMembers = group.memberIds
          .map((id) => bots.get(id))
          .filter((b): b is BotInfo => Boolean(b));
        const memberNames = groupMembers.map((b) => b.name).join(" ");
        const matches = !query || [group.name, ...projectPaths, memberNames].some((s) => s.toLowerCase().includes(query));
        if (!matches) return [];

        const primaryThread = threads[0];
        const history = primaryThread ? (messages[primaryThread.id] ?? []) : [];
        const msg = latestGroupPreview(history, "");
        const speaker = msg?.sender === "user" ? "我" : msg?.botId && bots.get(msg.botId)?.name;
        const content = msg ? messagePreview(msg) : primaryThread?.lastMessagePreview;
        const projectSummary =
          projectPaths.length > 1
            ? `${baseName(projectPaths[0]!)} +${projectPaths.length - 1}`
            : baseName(group.projectPath);
        const latestTime = Math.max(
          group.updatedAt,
          ...threads.map((t) => Math.max(t.updatedAt, t.lastMessageAt ?? 0)),
          history.at(-1)?.createdAt ?? 0
        );
        return [
          {
            group,
            threads,
            groupMembers,
            pinned: pins.includes(group.id),
            time: latestTime,
            preview: content
              ? (speaker ? `${speaker}：` : "") + content.slice(0, 120)
              : `${projectSummary} · ${group.memberIds.length} 名成员`
          }
        ];
      })
      .sort((a, b) => b.time - a.time);
  }, [collab.groups, collab.threads, bots, messages, pins, search]);

  const togglePin = (id: string) => {
    const next = pins.includes(id) ? pins.filter((key) => key !== id) : [...pins, id];
    setPins(next);
    try {
      localStorage.setItem(pinKey, JSON.stringify(next));
    } catch {
      /* Keep session pins. */
    }
  };

  const toggleLabel = collapsed ? "展开群聊列表" : "收起群聊列表";

  return (
    <>
      {narrowOverlay && !collapsed && (
        <div
          className="gc-nav-backdrop"
          role="presentation"
          onMouseDown={() => {
            setMenuGroupId(null);
            onToggle();
          }}
        />
      )}
      <nav
        ref={navRef}
        id="group-list-panel"
        className="gc-nav"
        data-collapsed={collapsed}
        data-narrow-overlay={narrowOverlay ? "true" : undefined}
        aria-label="群聊列表"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          if (menuGroupId) {
            event.preventDefault();
            event.stopPropagation();
            setMenuGroupId(null);
            return;
          }
          if (narrowOverlay && !collapsed) {
            event.preventDefault();
            event.stopPropagation();
            onToggle();
          }
        }}
      >
        <div className="gc-nav-heading">
          {!collapsed && <strong className="text-fg">群聊</strong>}
          <button
            className="gc-icon"
            type="button"
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-expanded={!collapsed}
            aria-controls="group-list-panel"
            onClick={() => {
              setSearch("");
              setMenuGroupId(null);
              onToggle();
            }}
          >
            {collapsed ? <PanelLeftOpen size={16} aria-hidden /> : <PanelLeftClose size={16} aria-hidden />}
          </button>
        </div>
        {!collapsed && (
          <label className="gc-find">
            <Search size={15} aria-hidden />
            <input
              ref={searchInputRef}
              value={search}
              placeholder="搜索群聊"
              aria-label="搜索群聊"
              title="按群名、关联项目或成员名称搜索群聊"
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && search) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearch("");
                }
              }}
            />
            {search && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setSearch("");
                  searchInputRef?.current?.focus({ preventScroll: true });
                }}
              >
                <X size={14} aria-hidden />
              </button>
            )}
          </label>
        )}
        <div className="gc-mode">
          <button type="button" aria-pressed={mode === "chat"} title="群聊" onClick={() => onMode("chat")}>
            <MessagesSquare size={15} aria-hidden />
            {!collapsed && "群聊"}
          </button>
          <button type="button" aria-pressed={mode === "runs"} title="运行" onClick={() => onMode("runs")}>
            <Workflow size={15} aria-hidden />
            {!collapsed && "运行"}
          </button>
        </div>
        <div className="gc-nav-label">
          {!collapsed && (search ? "搜索结果" : pins.length > 0 ? "群聊列表" : "最近群聊")}
          <button
            type="button"
            className={
              collapsed
                ? "gc-icon"
                : "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            }
            aria-label="新建群聊"
            title="新建群聊"
            onClick={onCreate}
          >
            <Plus size={14} aria-hidden />
            {!collapsed && <span>新建</span>}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {[true, false].map((pinned) => {
            const rows = groups.filter((g) => g.pinned === pinned);
            if (!rows.length) return null;
            return (
              <div key={String(pinned)}>
                {!collapsed && pins.length > 0 && <div className="gc-nav-label">{pinned ? "置顶群聊" : "最近"}</div>}
                {rows.map(({ group, threads, groupMembers, preview, time }) => {
                  const status = collab.statuses[group.id] ?? [];
                  const waiting = status.some((s) => s.status === "awaiting_approval" || s.status === "waiting_input");
                  const running =
                    status.some((s) => s.status === "running" || s.status === "queued") ||
                    threads.some((t) => (roster[t.id]?.length ?? 0) > 0);
                  const unread = Boolean(unreadGroupIds?.has(group.id));
                  const isCurrent = mode === "chat" && activeId === group.id;
                  const isMenuOpen = menuGroupId === group.id;
                  const statusLabel = waiting ? "等待处理" : running ? "工作中" : null;
                  const rowAriaLabel = [group.name, statusLabel, unread ? "有未读消息" : null].filter(Boolean).join("，");

                  return (
                    <div
                      key={group.id}
                      className="gc-nav-row"
                      data-active={isCurrent ? "true" : undefined}
                      data-menu-open={isMenuOpen ? "true" : undefined}
                    >
                      <button
                        type="button"
                        className="gc-group"
                        aria-label={rowAriaLabel}
                        title={`${group.name} · ${preview}`}
                        aria-current={isCurrent ? "true" : undefined}
                        onClick={() => {
                          setSearch("");
                          setMenuGroupId(null);
                          onSelect(group.id);
                        }}
                      >
                        <GroupAvatar groupName={group.name} members={groupMembers} size={36} decorative />
                        {!collapsed && (
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <b className="min-w-0 flex-1 truncate">{group.name}</b>
                              <time className="shrink-0">{relativeTime(time)}</time>
                            </span>
                            <span className="mt-1 flex items-center gap-1.5">
                              <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-faint">{preview}</span>
                              {statusLabel && (
                                <span
                                  className={`gc-status-dot ${waiting ? "bg-amber" : "bg-green"}`}
                                  title={statusLabel}
                                  aria-hidden="true"
                                />
                              )}
                              {unread && (
                                <span className="gc-unread-dot" title="有未读消息" aria-hidden="true" />
                              )}
                            </span>
                          </span>
                        )}
                      </button>

                      {!collapsed && (
                        <div className="gc-group-actions">
                          <button
                            type="button"
                            className="gc-touch-btn"
                            aria-label={`更多操作 ${group.name}`}
                            aria-haspopup="menu"
                            aria-expanded={isMenuOpen}
                            title="更多操作"
                            onClick={(e) => {
                              e.stopPropagation();
                              setMenuGroupId((cur) => (cur === group.id ? null : group.id));
                            }}
                          >
                            <Ellipsis size={15} aria-hidden />
                          </button>
                          {isMenuOpen && (
                            <div
                              role="menu"
                              aria-label={`${group.name} 快捷操作`}
                              className="oc-popover gc-row-menu"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                role="menuitem"
                                className="gc-row-menu-item"
                                onClick={() => {
                                  togglePin(group.id);
                                  setMenuGroupId(null);
                                }}
                              >
                                {pinned ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />}
                                <span>{pinned ? "取消置顶" : "置顶群聊"}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {!groups.length && !collapsed && (
            <p className="px-3 py-4 text-xs text-fg-muted">
              {search.trim() ? "没有匹配的群聊" : "还没有群聊，点击右上角新建"}
            </p>
          )}
        </div>
      </nav>
    </>
  );
}

const views = [
  ["messages", "消息", MessageSquareText],
  ["visual", "协作", Activity],
  ["board", "任务板", Kanban],
  ["changes", "变更", FileDiff]
] as const;
export type GroupView = (typeof views)[number][0];

export function GroupTabs({
  view,
  count,
  onChange
}: {
  view: GroupView;
  count: number;
  onChange: (value: GroupView) => void;
}) {
  return (
    <nav aria-label="群聊视图" className="gc-tabs">
      {views.map(([value, label, Icon]) => (
        <button
          type="button"
          key={value}
          aria-pressed={value === view}
          aria-label={value === "changes" ? "变更文件" : label}
          onClick={() => onChange(value)}
        >
          <Icon size={16} />
          {label}
          {value === "changes" && count > 0 && <small>{count}</small>}
        </button>
      ))}
      <i style={{ transform: "translateX(" + views.findIndex(([key]) => key === view) * 100 + "%)" }} />
    </nav>
  );
}
