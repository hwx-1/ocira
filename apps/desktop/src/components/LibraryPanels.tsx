import React from "react";
import { Bot, Brain, Check, Cpu, Loader2, Package, Pencil, Plus, RefreshCw, Shapes, Trash2, X } from "lucide-react";
import type { AddPersonalModelInput, ExpertConfig, LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import type { BotInfo, MemoryEntry, PluginInfo, ProjectInfo } from "../lib/workspace-types";
import { baseName } from "../lib/workspace-types";
import { MODEL_GROUPS, taskModelSummary } from "../lib/task-models";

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

const PERSONAL_PROVIDERS = {
  "openai-compatible": { label: "OpenAI 兼容", url: "https://api.openai.com/v1" },
  anthropic: { label: "Anthropic", url: "https://api.anthropic.com/v1" },
  google: { label: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta" }
};

export function ModelsPanel({ models, taskModels, onAddPersonal, onToggle, onClose, onRefresh }: PanelProps & {
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  onAddPersonal: (input: AddPersonalModelInput) => Promise<void>;
  onToggle: (id: string, enabled: boolean) => Promise<void>;
}) {
  const [adding, setAdding] = React.useState(false);
  const [draft, setDraft] = React.useState<AddPersonalModelInput>({
    providerType: "openai-compatible", baseUrl: PERSONAL_PROVIDERS["openai-compatible"].url,
    displayName: "", actualModelName: "", apiKey: "", vision: false
  });
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy("add");
    setError(null);
    setSuccess(null);
    try {
      await onAddPersonal(draft);
      setSuccess(`${draft.displayName} 已通过验证，可以在任务输入框中选择。`);
      setDraft((prev) => ({ ...prev, displayName: "", actualModelName: "", apiKey: "", vision: false }));
      setAdding(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (model: TaskModelOption) => {
    setBusy(model.id);
    setError(null);
    setSuccess(null);
    try {
      await onToggle(model.id, !model.enabled);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  if (taskModels !== null) {
    return (
      <ModalShell title="模型" icon={<Cpu size={16} />} onClose={onClose} onRefresh={onRefresh}>
        {error && <p className="settings-note err" role="alert">{error}</p>}
        {success && <p className="settings-note ok" role="status">{success}</p>}
        {MODEL_GROUPS.map(({ source, label }) => (
          <section className="model-settings-group" key={source}>
            <div className="model-settings-heading">
              <h3>{label}</h3>
              {source === "byok" && !adding && (
                <button type="button" className="btn" onClick={() => { setAdding(true); setError(null); setSuccess(null); }}>
                  <Plus size={13} /> 添加模型
                </button>
              )}
            </div>
            {source === "byok" && adding && (
              <form className="personal-model-form" onSubmit={(event) => void save(event)}>
                <fieldset disabled={busy !== null}>
                  <label>名称
                    <input className="dropdown-input" required maxLength={128} value={draft.displayName}
                      onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
                  </label>
                  <label>协议
                    <select className="dropdown-input" value={draft.providerType} onChange={(e) => {
                      const providerType = e.target.value as keyof typeof PERSONAL_PROVIDERS;
                      setDraft({ ...draft, providerType, baseUrl: PERSONAL_PROVIDERS[providerType].url });
                    }}>
                      {Object.entries(PERSONAL_PROVIDERS).map(([id, provider]) => <option key={id} value={id}>{provider.label}</option>)}
                    </select>
                  </label>
                  <label className="personal-model-wide">API 地址
                    <input className="dropdown-input" required type="url" value={draft.baseUrl}
                      onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })} />
                  </label>
                  <label>模型 ID
                    <input className="dropdown-input" required maxLength={256} value={draft.actualModelName}
                      onChange={(e) => setDraft({ ...draft, actualModelName: e.target.value })} />
                  </label>
                  <label>API Key
                    <input className="dropdown-input" required type="password" autoComplete="new-password" value={draft.apiKey}
                      onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })} />
                  </label>
                  <label className="personal-model-check personal-model-wide">
                    <input type="checkbox" checked={draft.vision} onChange={(e) => setDraft({ ...draft, vision: e.target.checked })} />
                    支持图片输入
                  </label>
                </fieldset>
                <div className="personal-model-actions">
                  <button type="button" className="btn" disabled={busy !== null} onClick={() => {
                    setAdding(false);
                    setDraft((prev) => ({ ...prev, apiKey: "" }));
                    setError(null);
                  }}>取消</button>
                  <button type="submit" className="btn btn-primary" disabled={busy !== null}>
                    {busy === "add" && <Loader2 size={13} className="spin" />}
                    {busy === "add" ? "正在验证模型" : "测试并添加"}
                  </button>
                </div>
              </form>
            )}
            {taskModels.filter((model) => model.source === source).map((model) => (
              <div className="model-settings-row" key={model.id}>
                <div>
                  <strong>{model.displayName}</strong>
                  <div className="lc-meta">{model.unavailableReason ?? taskModelSummary(model)}</div>
                </div>
                {source === "byok" && (
                  <button type="button" className="btn" disabled={busy !== null} onClick={() => void toggle(model)}
                    aria-label={`${model.enabled ? "停用" : "启用"} ${model.displayName}`}>
                    {model.enabled ? "停用" : "启用"}
                  </button>
                )}
              </div>
            ))}
            {!taskModels.some((model) => model.source === source) && (source === "official" || !adding) && (
              <p className="settings-note">{source === "official" ? "当前引擎没有同步到官方模型。" : "添加自己的 API Key 即可在任务中选择。"}</p>
            )}
          </section>
        ))}
      </ModalShell>
    );
  }

  return (
    <ModalShell title={`模型池（${models.length}）`} icon={<Cpu size={16} color="#5d5d5d" />} onClose={onClose} onRefresh={onRefresh}>
      {models.length === 0 && <p style={{ color: "#8f8f8f", fontSize: 12.5 }}>模型池为空：在「设置 → 模型」点「管理模型」添加自己的 Key，或登录云账号同步官方模型。</p>}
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

/** 插件面板：从引擎侧文件夹 / zip 安装专家技能包，支持覆盖安装与卸载 */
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
          placeholder="技能包路径：引擎侧文件夹或 .zip（内含专家 *.md，可选 plugin.json）"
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

/** 记忆面板：全局用户偏好 + 项目级约定 + 机器人岗位经验，自动注入任务与对话上下文 */
export function MemoryPanel({
  memories,
  projects,
  bots,
  onClose,
  onRefresh,
  onAdd,
  onUpdate,
  onDelete
}: PanelProps & {
  memories: MemoryEntry[];
  projects: ProjectInfo[];
  bots: BotInfo[];
  onAdd: (content: string, scope: "global" | "project" | "bot", projectPath?: string, botId?: string) => Promise<unknown>;
  onUpdate: (id: string, content: string) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
}) {
  const [draft, setDraft] = React.useState("");
  const [scope, setScope] = React.useState<"global" | "project" | "bot">("global");
  const [projectPath, setProjectPath] = React.useState(projects[0]?.path ?? "");
  const [botId, setBotId] = React.useState(bots[0]?.id ?? "");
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
    if (scope === "bot" && !botId) {
      setError("机器人级记忆需要选择机器人");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onAdd(draft.trim(), scope, scope === "project" ? projectPath : undefined, scope === "bot" ? botId : undefined);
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
          <select className="dropdown-input" value={scope} onChange={(e) => setScope(e.target.value as "global" | "project" | "bot")}>
            <option value="global">全局（跨项目）</option>
            <option value="project">项目级</option>
            <option value="bot">机器人级</option>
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
          {scope === "bot" && (
            <select className="dropdown-input" style={{ flex: 1 }} value={botId} onChange={(e) => setBotId(e.target.value)}>
              {bots.length === 0 && <option value="">先创建机器人</option>}
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.avatar} {b.name}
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
              {m.scope === "global" ? "全局" : m.scope === "bot" ? `${bots.find((b) => b.id === m.botId)?.avatar ?? "🤖"} ${bots.find((b) => b.id === m.botId)?.name ?? "机器人"}` : baseName(m.projectPath ?? "")}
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

const BOT_AVATARS = ["\u{1F916}", "\u{1F6E0}\u{FE0F}", "\u{1F9EA}", "\u{1F3A8}", "\u{1F6E1}\u{FE0F}", "\u{1F4DA}", "\u{1F427}", "\u{1F989}"];

/** 机器人面板：自定义持久身份（头像 + Soul 补充设定 + 专家基座 + 模型偏好），可拉入群聊并行工作 */
export function BotsPanel({
  bots,
  experts,
  models,
  onClose,
  onRefresh,
  onCreate,
  onUpdate,
  onDelete
}: PanelProps & {
  bots: BotInfo[];
  experts: ExpertConfig[];
  models: LogicalModel[];
  onCreate: (params: { name: string; avatar?: string; expertId: string; persona?: string; preferredModelId?: string }) => Promise<unknown>;
  onUpdate: (botId: string, patch: Partial<{ name: string; avatar: string; expertId: string; persona: string; preferredModelId: string | null }>) => Promise<unknown>;
  onDelete: (botId: string) => Promise<unknown>;
}) {
  const [name, setName] = React.useState("");
  const [avatar, setAvatar] = React.useState(BOT_AVATARS[0]);
  const [expertId, setExpertId] = React.useState(experts[0]?.id ?? "");
  const [persona, setPersona] = React.useState("");
  const [modelId, setModelId] = React.useState("");
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const reset = () => {
    setName("");
    setAvatar(BOT_AVATARS[0]);
    setExpertId(experts[0]?.id ?? "");
    setPersona("");
    setModelId("");
    setEditingId(null);
  };

  const save = async () => {
    if (!name.trim() || !expertId || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (editingId) {
        await onUpdate(editingId, { name: name.trim(), avatar, expertId, persona, preferredModelId: modelId || null });
      } else {
        await onCreate({ name: name.trim(), avatar, expertId, persona, preferredModelId: modelId || undefined });
      }
      reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title={`机器人（${bots.length}）`} icon={<Bot size={16} color="#5d5d5d" />} onClose={onClose} onRefresh={onRefresh}>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
        <div style={{ display: "flex", gap: 6 }}>
          <select className="dropdown-input" style={{ maxWidth: 76 }} value={avatar} onChange={(e) => setAvatar(e.target.value)} title="吉祥物头像">
            {BOT_AVATARS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
          <input className="dropdown-input" style={{ flex: 1 }} placeholder="机器人名称，如：前端审查官" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <select className="dropdown-input" style={{ flex: 1 }} value={expertId} onChange={(e) => setExpertId(e.target.value)} title="专家基座（Soul / 工具权限）">
            {experts.length === 0 && <option value="">先创建专家</option>}
            {experts.map((e) => (
              <option key={e.id} value={e.id}>{e.name}</option>
            ))}
          </select>
          <select className="dropdown-input" style={{ flex: 1 }} value={modelId} onChange={(e) => setModelId(e.target.value)} title="模型偏好（留空自动路由）">
            <option value="">自动路由</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.displayName}</option>
            ))}
          </select>
        </div>
        <textarea
          className="dropdown-input"
          rows={2}
          style={{ resize: "vertical" }}
          placeholder="岗位设定（Soul 补充）：职责边界、交接格式、禁区…例如：只负责代码审查，输出结构化评分，不改代码"
          value={persona}
          onChange={(e) => setPersona(e.target.value)}
        />
        {error && <div style={{ color: "var(--red)", fontSize: 12 }}>{error}</div>}
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="btn btn-primary" disabled={!name.trim() || !expertId || busy} onClick={() => void save()}>
            {busy ? <Loader2 size={13} className="spin" /> : editingId ? <Check size={13} /> : <Plus size={13} />}
            {editingId ? "保存修改" : "创建机器人"}
          </button>
          {editingId && (
            <button type="button" className="btn" onClick={reset}>取消编辑</button>
          )}
        </div>
      </div>
      {bots.length === 0 && (
        <p style={{ color: "#8f8f8f", fontSize: 12.5 }}>还没有机器人。创建后拉入群聊，即可多机器人同群并行工作。</p>
      )}
      {bots.map((b) => (
        <div className="list-card" key={b.id}>
          <div className="lc-title">
            <span className="group-avatar" style={{ fontSize: 16 }}>{b.avatar}</span>
            <span>{b.name}</span>
            <span className="chip chip-gray">{experts.find((e) => e.id === b.expertId)?.name ?? b.expertId}</span>
            {b.preferredModelId && <span className="chip chip-gray">{models.find((m) => m.id === b.preferredModelId)?.displayName ?? b.preferredModelId}</span>}
            <div className="spacer" />
            <button
              type="button"
              className="icon-btn"
              title="编辑"
              onClick={() => {
                setEditingId(b.id);
                setName(b.name);
                setAvatar(b.avatar);
                setExpertId(b.expertId);
                setPersona(b.persona);
                setModelId(b.preferredModelId ?? "");
              }}
            >
              <Pencil size={12} />
            </button>
            <button type="button" className="icon-btn" title="删除机器人（同时移出所有群聊）" onClick={() => void onDelete(b.id)}>
              <Trash2 size={12} />
            </button>
          </div>
          {b.persona && <div className="lc-sub" style={{ whiteSpace: "pre-wrap" }}>{b.persona}</div>}
        </div>
      ))}
    </ModalShell>
  );
}
