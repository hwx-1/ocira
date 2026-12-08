import React from "react";
import { Brain, Check, Cpu, Loader2, Package, Pencil, Plus, RefreshCw, Shapes, Trash2, X } from "lucide-react";
import type { ExpertConfig, LogicalModel } from "@myagent/protocol-sdk";
import type { MemoryEntry, PluginInfo, ProjectInfo } from "../lib/workspace-types";
import { baseName } from "../lib/workspace-types";

interface PanelProps {
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

function ModalShell({
  title,
  icon,
  onClose,
  onRefresh,
  children
}: PanelProps & { title: string; icon: React.ReactNode; children: React.ReactNode }) {
  const [busy, setBusy] = React.useState(false);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          {icon}
          <span>{title}</span>
          <div className="spacer" />
          <button
            type="button"
            className="icon-btn"
            disabled={busy}
            title="刷新"
            onClick={async () => {
              setBusy(true);
              try {
                await onRefresh();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export function ExpertsPanel({ experts, onClose, onRefresh }: PanelProps & { experts: ExpertConfig[] }) {
  return (
    <ModalShell title={`专家库（${experts.length}）`} icon={<Shapes size={16} color="#5d5d5d" />} onClose={onClose} onRefresh={onRefresh}>
      {experts.length === 0 && <p style={{ color: "#8f8f8f", fontSize: 12.5 }}>Daemon 尚未加载任何 experts/*.md 专家配置。</p>}
      {experts.map((ex) => (
        <div className="list-card" key={ex.id}>
          <div className="lc-title">
            {ex.name}
            <span className="chip chip-gray">{ex.modelPreference?.tier ?? "coding"}</span>
          </div>
          <div className="lc-sub">{ex.description}</div>
          <div className="lc-meta">
            {ex.id} · 工具白名单: {ex.allowedTools.length > 0 ? ex.allowedTools.join(", ") : "无"}
          </div>
        </div>
      ))}
      <p style={{ color: "#8f8f8f", fontSize: 11.5, lineHeight: 1.7 }}>
        专家配置以 experts/*.md 落盘热加载，可在 Web 工作台在线新建；桌面端派发任务时可指定专家或交由主控自动路由。
      </p>
    </ModalShell>
  );
}

export function ModelsPanel({ models, onClose, onRefresh }: PanelProps & { models: LogicalModel[] }) {
  return (
    <ModalShell title={`模型池（${models.length}）`} icon={<Cpu size={16} color="#5d5d5d" />} onClose={onClose} onRefresh={onRefresh}>
      {models.length === 0 && <p style={{ color: "#8f8f8f", fontSize: 12.5 }}>模型池为空，请在 Web 工作台「模型池管理」中接入通道。</p>}
      {models.map((m) => (
        <div className="list-card" key={m.id}>
          <div className="lc-title">
            {m.displayName}
            {m.official && <span className="chip chip-green">官方推荐</span>}
            {m.builtIn && <span className="chip chip-gray">内置</span>}
          </div>
          {m.description && <div className="lc-sub">{m.description}</div>}
          <div className="lc-meta">
            {m.id} · {m.capabilities.join(" / ")} · ctx {Math.round(m.contextWindow / 1000)}k
            {m.fallbackIds.length > 0 && ` · 降级: ${m.fallbackIds.join(" → ")}`}
          </div>
        </div>
      ))}
      <p style={{ color: "#8f8f8f", fontSize: 11.5, lineHeight: 1.7 }}>
        逻辑模型与物理通道解耦：多 Key 加权轮询、连续失败熔断与自动降级由 Daemon 模型池网关统一执行。
      </p>
    </ModalShell>
  );
}

/** 插件面板：从本机文件夹 / zip 安装专家技能包，支持覆盖安装与卸载 */
export function PluginsPanel({
  plugins,
  onClose,
  onRefresh,
  onInstall,
  onUninstall
}: PanelProps & {
  plugins: PluginInfo[];
  onInstall: (source: string) => Promise<unknown>;
  onUninstall: (pluginId: string) => Promise<unknown>;
}) {
  const [source, setSource] = React.useState("");
  const [busy, setBusy] = React.useState<"install" | string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const install = async () => {
    if (!source.trim() || busy) return;
    setBusy("install");
    setError(null);
    try {
      await onInstall(source.trim());
      setSource("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <ModalShell title={`插件（${plugins.length}）`} icon={<Package size={16} color="#5d5d5d" />} onClose={onClose} onRefresh={onRefresh}>
      <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
        <input
          className="dropdown-input"
          style={{ flex: 1 }}
          placeholder="技能包路径：本机文件夹或 .zip（内含专家 *.md，可选 plugin.json）"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void install();
          }}
        />
        <button type="button" className="btn btn-primary" disabled={!source.trim() || busy === "install"} onClick={() => void install()}>
          {busy === "install" ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
          安装
        </button>
      </div>
      {error && <div style={{ color: "var(--red)", fontSize: 12, marginBottom: 8 }}>{error}</div>}
      {plugins.length === 0 && (
        <p style={{ color: "#8f8f8f", fontSize: 12.5 }}>
          还没有安装插件。技能包内的专家配置会热加载进专家库，派发任务时即可选用。
        </p>
      )}
      {plugins.map((p) => (
        <div className="list-card" key={p.id}>
          <div className="lc-title">
            {p.name}
            <span className="chip chip-gray">v{p.version}</span>
            <div className="spacer" />
            <button
              type="button"
              className="icon-btn"
              title="卸载插件（移除其专家配置）"
              disabled={busy === p.id}
              onClick={async () => {
                setBusy(p.id);
                setError(null);
                try {
                  await onUninstall(p.id);
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(null);
                }
              }}
            >
              {busy === p.id ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
            </button>
          </div>
          <div className="lc-sub">{p.description}</div>
          <div className="lc-meta">
            {p.id} · 专家: {p.expertIds.join(", ") || "无"} · 来源: {p.source}
          </div>
        </div>
      ))}
    </ModalShell>
  );
}

/** 记忆面板：全局用户偏好 + 项目级约定，自动注入任务与对话上下文 */
export function MemoryPanel({
  memories,
  projects,
  onClose,
  onRefresh,
  onAdd,
  onUpdate,
  onDelete
}: PanelProps & {
  memories: MemoryEntry[];
  projects: ProjectInfo[];
  onAdd: (content: string, scope: "global" | "project", projectPath?: string) => Promise<unknown>;
  onUpdate: (id: string, content: string) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
}) {
  const [draft, setDraft] = React.useState("");
  const [scope, setScope] = React.useState<"global" | "project">("global");
  const [projectPath, setProjectPath] = React.useState(projects[0]?.path ?? "");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editDraft, setEditDraft] = React.useState("");

  const add = async () => {
    if (!draft.trim() || busy) return;
    if (scope === "project" && !projectPath) {
      setError("项目级记忆需要选择项目");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onAdd(draft.trim(), scope, scope === "project" ? projectPath : undefined);
      setDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title={`记忆（${memories.length}）`} icon={<Brain size={16} color="#5d5d5d" />} onClose={onClose} onRefresh={onRefresh}>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
        <textarea
          className="dropdown-input"
          rows={2}
          style={{ resize: "vertical" }}
          placeholder="记一条长期约定，例如：回复用中文 / 本项目用 pnpm + Turborepo / 提交信息用约定式格式"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <select className="dropdown-input" value={scope} onChange={(e) => setScope(e.target.value as "global" | "project")}>
            <option value="global">全局（跨项目）</option>
            <option value="project">项目级</option>
          </select>
          {scope === "project" && (
            <select className="dropdown-input" style={{ flex: 1 }} value={projectPath} onChange={(e) => setProjectPath(e.target.value)}>
              {projects.length === 0 && <option value="">先添加项目</option>}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {baseName(p.path)}
                </option>
              ))}
            </select>
          )}
          <button type="button" className="btn btn-primary" disabled={!draft.trim() || busy} onClick={() => void add()}>
            {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            记住
          </button>
        </div>
      </div>
      {error && <div style={{ color: "var(--red)", fontSize: 12, marginBottom: 8 }}>{error}</div>}
      {memories.length === 0 && (
        <p style={{ color: "#8f8f8f", fontSize: 12.5 }}>还没有记忆。记忆会自动注入该范围的任务与对话上下文。</p>
      )}
      {memories.map((m) => (
        <div className="list-card" key={m.id}>
          <div className="lc-title">
            <span className={`chip ${m.scope === "global" ? "chip-green" : "chip-gray"}`}>
              {m.scope === "global" ? "全局" : baseName(m.projectPath ?? "")}
            </span>
            <div className="spacer" />
            {editingId === m.id ? (
              <button
                type="button"
                className="icon-btn"
                title="保存"
                onClick={async () => {
                  try {
                    await onUpdate(m.id, editDraft.trim() || m.content);
                    setEditingId(null);
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  }
                }}
              >
                <Check size={13} />
              </button>
            ) : (
              <button
                type="button"
                className="icon-btn"
                title="编辑"
                onClick={() => {
                  setEditingId(m.id);
                  setEditDraft(m.content);
                }}
              >
                <Pencil size={12} />
              </button>
            )}
            <button type="button" className="icon-btn" title="删除记忆" onClick={() => void onDelete(m.id)}>
              <Trash2 size={12} />
            </button>
          </div>
          {editingId === m.id ? (
            <textarea className="dropdown-input" rows={2} value={editDraft} onChange={(e) => setEditDraft(e.target.value)} />
          ) : (
            <div className="lc-sub" style={{ whiteSpace: "pre-wrap" }}>{m.content}</div>
          )}
        </div>
      ))}
    </ModalShell>
  );
}