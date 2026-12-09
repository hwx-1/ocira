import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  LogOut,
  MessageSquare,
  Package,
  RefreshCw,
  Settings,
  Shapes,
  SquarePen,
  Users,
  X
} from "lucide-react";
import type { ConnectionState } from "../lib/daemon-rpc";
import { baseName, relativeTime, type ApprovalItem, type ProjectInfo, type TaskSummary } from "../lib/workspace-types";

interface SidebarProps {
  tasks: TaskSummary[];
  approvals: ApprovalItem[];
  projects: ProjectInfo[];
  selectedId: string | null;
  onSelect: (taskId: string) => void;
  onNewThread: () => void;
  onOpenExperts: () => void;
  onOpenModels: () => void;
  onOpenChat: () => void;
  onOpenGroups: () => void;
  onOpenFiles: () => void;
  onOpenBots: () => void;
  onOpenPlugins: () => void;
  onOpenMemory: () => void;
  onOpenSettings: () => void;
  onAddProject: (path: string) => Promise<unknown>;
  onRemoveProject: (path: string) => Promise<unknown>;
  chatActive: boolean;
  groupsActive: boolean;
  filesActive: boolean;
  /** 待审阅的引擎文件改动数量（编辑器角标） */
  filesBadge?: number;
  settingsActive: boolean;
  connState: ConnectionState;
  accountName: string;
  nickname: string;
  accountChip: string;
  busy: boolean;
  onLogout: () => void;
}

/** Codex 式左侧栏：新建任务 / 对话 / 专家 / 模型 / 插件 / 记忆 + 多项目分组任务线程 + 底部账户 */
export function Sidebar(props: SidebarProps) {
  const {
    tasks, approvals, projects, selectedId, onSelect, onNewThread, onOpenExperts, onOpenModels,
    onOpenChat, onOpenGroups, onOpenFiles, onOpenBots, onOpenPlugins, onOpenMemory, onOpenSettings, onAddProject, onRemoveProject, chatActive, groupsActive, filesActive, filesBadge, settingsActive,
    connState, accountName, nickname, accountChip, busy, onLogout
  } = props;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [addingProject, setAddingProject] = useState(false);
  const [projectDraft, setProjectDraft] = useState("");
  const [projectError, setProjectError] = useState<string | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (accountWrapRef.current && !accountWrapRef.current.contains(e.target as Node)) setAccountMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAccountMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [accountMenuOpen]);

  const groups = useMemo(() => {
    const map = new Map<string, TaskSummary[]>();
    // 注册项目即使还没有任务也占一个分组，方便多项目管理
    for (const p of projects) map.set(p.path, []);
    for (const t of tasks) {
      const list = map.get(t.workspacePath) ?? [];
      list.push(t);
      map.set(t.workspacePath, list);
    }
    return [...map.entries()];
  }, [tasks, projects]);

  const registeredPaths = useMemo(() => new Set(projects.map((p) => p.path)), [projects]);

  const approvalTaskIds = useMemo(() => new Set(approvals.map((a) => a.taskId)), [approvals]);

  const toggleGroup = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const renderStatus = (t: TaskSummary) => {
    if (approvalTaskIds.has(t.id)) {
      return <span className="status-dot" style={{ background: "#d97706" }} title="等待审批" />;
    }
    if (t.status === "running" || t.status === "queued") return <Loader2 size={12} className="spin" color="#8f8f8f" />;
    if (t.status === "failed") return <span className="status-dot" style={{ background: "#cf222e" }} title="执行失败" />;
    if (t.status === "cancelled") return <span className="status-dot" style={{ background: "#b8b8b8" }} title="已取消" />;
    if (t.status === "interrupted") return <span className="status-dot" style={{ background: "#b8b8b8" }} title="已中断" />;
    if (t.isolation === "worktree" && t.worktreeState === "active") {
      return (
        <span title={`隔离工作树: ${t.branchName ?? ""}`} style={{ display: "flex" }}>
          <GitBranch size={11} color="#8f8f8f" />
        </span>
      );
    }
    return null;
  };

  return (
    <aside className="sidebar">
      <nav className="sidebar-nav">
        <button type="button" className="nav-item" onClick={onNewThread}>
          <SquarePen size={15} />
          <span>新建任务</span>
        </button>
        <button type="button" className={`nav-item${chatActive ? " active" : ""}`} onClick={onOpenChat}>
          <MessageSquare size={15} />
          <span>对话</span>
        </button>
        <button type="button" className={`nav-item${groupsActive ? " active" : ""}`} onClick={onOpenGroups}>
          <Users size={15} />
          <span>群聊</span>
        </button>
        <button type="button" className={`nav-item${filesActive ? " active" : ""}`} onClick={onOpenFiles} title="编辑器：浏览 / 编辑本机文件与审阅 Agent 改动">
          <FolderOpen size={15} />
          <span>编辑器</span>
          {filesBadge ? <span className="nav-badge" title={`${filesBadge} 处 Agent 改动待审阅`}>{filesBadge}</span> : null}
        </button>
        <button type="button" className="nav-item" onClick={onOpenExperts}>
          <Shapes size={15} />
          <span>专家库</span>
        </button>
        <button type="button" className="nav-item" onClick={onOpenModels}>
          <Cpu size={15} />
          <span>模型池</span>
        </button>
        <button type="button" className="nav-item" onClick={onOpenPlugins}>
          <Package size={15} />
          <span>插件</span>
        </button>
        <button type="button" className="nav-item" onClick={onOpenBots}>
          <Bot size={15} />
          <span>机器人</span>
        </button>
        <button type="button" className="nav-item" onClick={onOpenMemory}>
          <Brain size={15} />
          <span>记忆</span>
        </button>
      </nav>

      <div className="sidebar-section-label">
        <span>项目</span>
        <button
          type="button"
          className="icon-btn"
          title="添加项目文件夹"
          onClick={() => {
            setAddingProject((v) => !v);
            setProjectError(null);
          }}
        >
          <FolderPlus size={13} />
        </button>
      </div>

      {addingProject && (
        <div style={{ padding: "0 10px 6px" }}>
          <input
            className="dropdown-input"
            autoFocus
            placeholder="/path/to/project（绝对路径）"
            value={projectDraft}
            onChange={(e) => setProjectDraft(e.target.value)}
            onKeyDown={async (e) => {
              if (e.key === "Enter" && projectDraft.trim()) {
                setProjectError(null);
                try {
                  await onAddProject(projectDraft.trim());
                  setProjectDraft("");
                  setAddingProject(false);
                } catch (err) {
                  setProjectError(err instanceof Error ? err.message : String(err));
                }
              }
              if (e.key === "Escape") setAddingProject(false);
            }}
          />
          {projectError && <div style={{ color: "var(--red)", fontSize: 11, marginTop: 4 }}>{projectError}</div>}
        </div>
      )}

      <div className="sidebar-scroll">
        {groups.length === 0 && (
          <div className="sidebar-empty">还没有项目。点击上方 + 添加本机项目目录，或直接在下方输入目录派发第一个工程任务。</div>
        )}
        {groups.map(([path, list]) => {
          const isCollapsed = collapsed.has(path);
          return (
            <div className="project-group" key={path}>
              <div className="project-header-row">
                <button type="button" className="project-header" onClick={() => toggleGroup(path)} title={path}>
                  {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  <Folder size={14} />
                  <span className="project-name">{baseName(path)}</span>
                </button>
                {registeredPaths.has(path) && (
                  <button
                    type="button"
                    className="icon-btn project-remove"
                    title="移除项目注册（不删除文件与任务）"
                    onClick={() => void onRemoveProject(path)}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
              {!isCollapsed && list.length === 0 && (
                <div className="sidebar-empty" style={{ padding: "2px 12px 6px 30px" }}>暂无任务</div>
              )}
              {!isCollapsed &&
                list.map((t) => (
                  <button
                    type="button"
                    key={t.id}
                    className={`thread-row${t.id === selectedId ? " active" : ""}`}
                    onClick={() => onSelect(t.id)}
                    title={t.isolation === "worktree" && t.branchName ? `${t.prompt}\n分支: ${t.branchName}` : t.prompt}
                  >
                    <span className="thread-status">{renderStatus(t)}</span>
                    <span className="thread-title">{t.prompt}</span>
                    <span className="thread-time">{relativeTime(t.createdAt)}</span>
                  </button>
                ))}
            </div>
          );
        })}
      </div>

      <div className="sidebar-footer">
        <div className="conn-row">
          <span
            className="status-dot"
            style={{ background: connState === "open" ? "#1a7f37" : "#cf222e" }}
          />
          <span>{connState === "open" ? "本机引擎已连接" : "本机引擎连接断开，重连中…"}</span>
        </div>
        <div className="account-wrap" ref={accountWrapRef}>
          {accountMenuOpen && (
            <div className="account-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                className={`account-menu-item${settingsActive ? " active" : ""}`}
                onClick={() => {
                  setAccountMenuOpen(false);
                  onOpenSettings();
                }}
              >
                <Settings size={14} />
                <span>个人设置</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="account-menu-item"
                onClick={() => {
                  setAccountMenuOpen(false);
                  window.dispatchEvent(new CustomEvent("myagent:check-update"));
                }}
              >
                <RefreshCw size={14} />
                <span>检查应用更新</span>
              </button>
              <div className="account-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="account-menu-item danger"
                disabled={busy}
                onClick={() => {
                  setAccountMenuOpen(false);
                  onLogout();
                }}
              >
                <LogOut size={14} />
                <span>退出登录</span>
              </button>
            </div>
          )}
          <button
            type="button"
            className="account-row account-button"
            title="账户与个人设置"
            onClick={() => setAccountMenuOpen((v) => !v)}
          >
            <span className="account-avatar">{(nickname || accountName || "M").slice(0, 1).toUpperCase()}</span>
            <span className="account-name" title={nickname || accountName}>
              {nickname || accountName || "云端账户"}
            </span>
            <span className="account-chip">{accountChip}</span>
            <ChevronUp size={13} className={accountMenuOpen ? "" : "account-chevron-closed"} />
          </button>
        </div>
      </div>
    </aside>
  );
}