import React from "react";
import { Bot, Brain, Check, Cpu, Loader2, Package, Pencil, Plus, RefreshCw, Shapes, Trash2, X } from "lucide-react";
import type { AddPersonalModelInput, ExpertConfig, LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import type { BotInfo, MemoryEntry, PluginInfo, ProjectInfo } from "../lib/workspace-types";
import { baseName } from "../lib/workspace-types";
import { MODEL_GROUPS, PRICE_TIER_LABEL, isPendingModel, taskModelName, taskModelSummary } from "../lib/task-models";

interface PanelProps {
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

const INPUT =
  "w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-fg outline-none focus:border-amber-border disabled:opacity-50";
const LIST_CARD = "mb-2 rounded-xl border border-line p-3";
const LC_TITLE = "flex items-center gap-2 text-[13px] font-semibold text-fg";
const LC_SUB = "mt-1 text-xs leading-[1.6] text-fg-muted";
const LC_META = "mt-1 font-code text-[11px] text-fg-faint";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const CHIP_GRAY = `${CHIP} bg-active text-fg-muted`;
const CHIP_GREEN = `${CHIP} bg-green-bg text-green`;
const CHIP_AMBER = `${CHIP} bg-amber-bg text-amber`;
const ICON_BTN =
  "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40";
const BTN =
  "flex shrink-0 items-center justify-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12.5px] font-medium text-fg-muted hover:bg-hover disabled:opacity-50";
const PRIMARY_BTN =
  "flex shrink-0 items-center justify-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const HINT = "m-0 mb-2 text-[12.5px] text-fg-muted";
const HINT_SMALL = "m-0 mt-2 text-[11.5px] leading-[1.7] text-fg-faint";

function ModalShell({
  title,
  icon,
  onClose,
  onRefresh,
  children
}: PanelProps & { title: string; icon: React.ReactNode; children: React.ReactNode }) {
  const [busy, setBusy] = React.useState(false);
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/25" onClick={onClose}>
      <div
        className="flex max-h-[min(640px,calc(100vh-80px))] w-[560px] max-w-[calc(100vw-48px)] flex-col overflow-hidden rounded-2xl bg-surface shadow-[0_20px_60px_rgba(0,0,0,0.2)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-line px-4.5 py-3.5 text-sm font-semibold text-fg">
          <span className="shrink-0 text-fg-muted">{icon}</span>
          <span className="min-w-0 truncate">{title}</span>
          <div className="flex-1" />
          <button
            type="button"
            className={ICON_BTN}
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
            {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          </button>
          <button type="button" className={ICON_BTN} onClick={onClose} title="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4.5 pt-3 pb-4.5">{children}</div>
      </div>
    </div>
  );
}

export function ExpertsPanel({ experts, onClose, onRefresh }: PanelProps & { experts: ExpertConfig[] }) {
  return (
    <ModalShell title={`专家库（${experts.length}）`} icon={<Shapes size={16} />} onClose={onClose} onRefresh={onRefresh}>
      {experts.length === 0 && <p className={HINT}>Daemon 尚未加载任何 experts/*.md 专家配置。</p>}
      {experts.map((ex) => (
        <div className={LIST_CARD} key={ex.id}>
          <div className={LC_TITLE}>
            {ex.name}
            <span className={CHIP_GRAY}>{ex.modelPreference?.tier ?? "coding"}</span>
          </div>
          <div className={LC_SUB}>{ex.description}</div>
          <div className={LC_META}>
            {ex.id} · 工具白名单: {ex.allowedTools.length > 0 ? ex.allowedTools.join(", ") : "无"}
          </div>
        </div>
      ))}
      <p className={HINT_SMALL}>
        专家配置以 experts/*.md 落盘热加载，可在 Web 工作台在线新建；桌面端派发任务时可指定专家或交由主控自动路由。
      </p>
    </ModalShell>
  );
}

const PERSONAL_PROVIDERS = {
  "openai-compatible": { label: "OpenAI 兼容", url: "https://api.openai.com/v1", protocol: "openai-compatible" },
  fluxlane: { label: "FluxLane", url: "https://run.fluxlane.ai/v1", protocol: "openai-compatible" },
  anthropic: { label: "Anthropic", url: "https://api.anthropic.com/v1", protocol: "anthropic" },
  google: { label: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta", protocol: "google" }
} as const;

export function ModelsPanel({ models, taskModels, onAddPersonal, onLoadRemoteModels, onToggle, onClose, onRefresh }: PanelProps & {
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  onAddPersonal: (input: AddPersonalModelInput) => Promise<void>;
  onLoadRemoteModels: (input: Pick<AddPersonalModelInput, "providerType" | "baseUrl" | "apiKey">) => Promise<string[]>;
  onToggle: (id: string, enabled: boolean) => Promise<void>;
}) {
  const [adding, setAdding] = React.useState(false);
  const [draft, setDraft] = React.useState<AddPersonalModelInput>({
    providerType: "openai-compatible", baseUrl: PERSONAL_PROVIDERS["openai-compatible"].url,
    displayName: "", actualModelName: "", apiKey: "", vision: false
  });
  const [remoteModels, setRemoteModels] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);

  const loadModels = async () => {
    if (busy) return;
    setBusy("list");
    setError(null);
    setRemoteModels(null);
    try {
      const { providerType, baseUrl, apiKey } = draft;
      setRemoteModels(await onLoadRemoteModels({ providerType, baseUrl, apiKey }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy("add");
    setError(null);
    setSuccess(null);
    try {
      const displayName = draft.displayName.trim() || draft.actualModelName.trim().slice(0, 128);
      await onAddPersonal({ ...draft, displayName });
      setSuccess(`${draft.actualModelName} 已通过验证，可以在任务输入框中选择。`);
      setDraft((prev) => ({ ...prev, displayName: "", actualModelName: "", apiKey: "", vision: false }));
      setRemoteModels(null);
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
        {error && <p className="m-0 mb-2 text-xs text-red" role="alert">{error}</p>}
        {success && <p className="m-0 mb-2 text-xs text-green" role="status">{success}</p>}
        {MODEL_GROUPS.map(({ source, label }, groupIndex) => (
          <section className={groupIndex > 0 ? "mt-4" : undefined} key={source}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="m-0 text-[13px] font-semibold text-fg">{label}</h3>
              {source === "byok" && !adding && (
                <button type="button" className={BTN} onClick={() => { setAdding(true); setError(null); setSuccess(null); }}>
                  <Plus size={13} /> 添加模型
                </button>
              )}
            </div>
            {source === "byok" && adding && (
              <form className="my-1.5 mb-3 rounded-lg border border-line p-3" onSubmit={(event) => void save(event)}>
                <fieldset className="m-0 grid min-w-0 grid-cols-2 gap-2.5 border-0 p-0" disabled={busy !== null}>
                  <label className="grid min-w-0 gap-1 text-xs text-fg-muted">名称（选填）
                    <input className={INPUT} maxLength={128} value={draft.displayName}
                      onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
                  </label>
                  <label className="grid min-w-0 gap-1 text-xs text-fg-muted">供应商或协议
                    <select className={INPUT} value={draft.baseUrl.replace(/\/+$/, "") === PERSONAL_PROVIDERS.fluxlane.url
                      && draft.providerType === "openai-compatible" ? "fluxlane" : draft.providerType} onChange={(e) => {
                      const preset = PERSONAL_PROVIDERS[e.target.value as keyof typeof PERSONAL_PROVIDERS];
                      setDraft({ ...draft, providerType: preset.protocol, baseUrl: preset.url });
                      setRemoteModels(null);
                    }}>
                      {Object.entries(PERSONAL_PROVIDERS).map(([id, provider]) => <option key={id} value={id}>{provider.label}</option>)}
                    </select>
                  </label>
                  <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">API 地址
                    <input className={INPUT} required type="url" value={draft.baseUrl}
                      onChange={(e) => {
                        setDraft({ ...draft, baseUrl: e.target.value });
                        setRemoteModels(null);
                      }} />
                  </label>
                  <label className="grid min-w-0 gap-1 text-xs text-fg-muted">模型 ID
                    <input className={INPUT} required maxLength={256} value={draft.actualModelName}
                      onChange={(e) => setDraft({ ...draft, actualModelName: e.target.value })} />
                  </label>
                  <label className="grid min-w-0 gap-1 text-xs text-fg-muted">API Key
                    <input className={INPUT} required type="password" autoComplete="new-password" value={draft.apiKey}
                      onChange={(e) => {
                        setDraft({ ...draft, apiKey: e.target.value });
                        setRemoteModels(null);
                      }} />
                  </label>
                  <div className="col-span-full flex items-center gap-2">
                    <button type="button" className={BTN} disabled={!draft.baseUrl.trim() || !draft.apiKey.trim()} onClick={() => void loadModels()}>
                      {busy === "list" && <Loader2 size={13} className="animate-spin" />}
                      {busy === "list" ? "正在读取型号" : "读取模型列表"}
                    </button>
                    {remoteModels?.length === 0 && <span role="status" className="text-xs text-fg-muted">当前 Key 暂无可用型号</span>}
                  </div>
                  {remoteModels && remoteModels.length > 0 && (
                    <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">
                      可用型号（{remoteModels.length}）
                      <select className={INPUT} value={remoteModels.includes(draft.actualModelName) ? draft.actualModelName : ""}
                        onChange={(e) => setDraft({ ...draft, actualModelName: e.target.value })}>
                        <option value="" disabled>选择完整型号</option>
                        {remoteModels.map((id) => <option key={id} value={id}>{id}</option>)}
                      </select>
                    </label>
                  )}
                  <label className="col-span-full flex items-center gap-1.5 text-xs text-fg-muted">
                    <input type="checkbox" checked={draft.vision} onChange={(e) => setDraft({ ...draft, vision: e.target.checked })} />
                    支持图片输入
                  </label>
                </fieldset>
                <div className="mt-3 flex items-center justify-end gap-2">
                  <button type="button" className={BTN} disabled={busy !== null} onClick={() => {
                    setAdding(false);
                    setDraft((prev) => ({ ...prev, apiKey: "" }));
                    setRemoteModels(null);
                    setError(null);
                  }}>取消</button>
                  <button type="submit" className={PRIMARY_BTN} disabled={busy !== null}>
                    {busy === "add" && <Loader2 size={13} className="animate-spin" />}
                    {busy === "add" ? "正在验证模型" : "测试并添加"}
                  </button>
                </div>
              </form>
            )}
            {taskModels.filter((model) => model.source === source).map((model) => (
              <div className="flex items-center justify-between gap-2.5 border-t border-line py-2.5" key={model.id}>
                <div className="min-w-0 break-words">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="font-code text-[13px] text-fg">{taskModelName(model)}</strong>
                    {model.priceTier && <span className={CHIP_GRAY}>{PRICE_TIER_LABEL[model.priceTier]}</span>}
                    {isPendingModel(model) && <span className={CHIP_AMBER}>待激活</span>}
                  </div>
                  <div className="text-[11px] text-fg-faint">{model.unavailableReason ?? taskModelSummary(model)}</div>
                </div>
                {!isPendingModel(model) && (
                  <button type="button" className={BTN} disabled={busy !== null} onClick={() => void toggle(model)}
                    aria-label={`${model.enabled ? "停用" : "启用"} ${taskModelName(model)}`}>
                    {model.enabled ? "停用" : "启用"}
                  </button>
                )}
              </div>
            ))}
            {!taskModels.some((model) => model.source === source) && (source === "official" || !adding) && (
              <p className="m-0 mt-2 text-xs text-fg-muted">
                {source === "official" ? "当前引擎没有内置官方模型目录。" : "添加自己的 API Key 即可在任务中选择。"}
              </p>
            )}
          </section>
        ))}
      </ModalShell>
    );
  }

  return (
    <ModalShell title={`模型池（${models.length}）`} icon={<Cpu size={16} />} onClose={onClose} onRefresh={onRefresh}>
      {models.length === 0 && (
        <p className={HINT}>模型池为空：在任务输入框的模型选择器里点「管理模型」添加自己的 Key，或登录云账号同步官方模型。</p>
      )}
      {(["official", "custom"] as const).map((group, groupIndex) => {
        const list = models.filter((m) => (group === "official" ? m.official : !m.official));
        if (list.length === 0) return null;
        return (
          <section className={groupIndex > 0 ? "mt-4" : undefined} key={group}>
            <h3 className="m-0 mb-2 text-[13px] font-semibold text-fg">
              {group === "official" ? "官方推荐" : "我的模型"}
            </h3>
            {list.map((m) => (
              <div className={LIST_CARD} key={m.id}>
                <div className={LC_TITLE}>
                  {m.displayName}
                  {m.official && <span className={CHIP_GREEN}>官方推荐</span>}
                  {m.builtIn && <span className={CHIP_GRAY}>内置</span>}
                  {m.priceTier && <span className={CHIP_GRAY}>{PRICE_TIER_LABEL[m.priceTier]}</span>}
                </div>
                {m.description && <div className={LC_SUB}>{m.description}</div>}
                <div className={LC_META}>
                  {m.id} · {m.capabilities.join(" / ")} · ctx {Math.round(m.contextWindow / 1000)}k
                  {m.fallbackIds.length > 0 && ` · 降级: ${m.fallbackIds.join(" → ")}`}
                </div>
              </div>
            ))}
          </section>
        );
      })}
      <p className={HINT_SMALL}>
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
    <ModalShell title={`插件（${plugins.length}）`} icon={<Package size={16} />} onClose={onClose} onRefresh={onRefresh}>
      <div className="mb-2.5 flex gap-1.5">
        <input
          className={INPUT}
          placeholder="技能包路径：引擎侧文件夹或 .zip（内含专家 *.md，可选 plugin.json）"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void install();
          }}
        />
        <button type="button" className={PRIMARY_BTN} disabled={!source.trim() || busy === "install"} onClick={() => void install()}>
          {busy === "install" ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
          安装
        </button>
      </div>
      {error && <div className="mb-2 text-xs text-red">{error}</div>}
      {plugins.length === 0 && (
        <p className={HINT}>
          还没有安装插件。技能包内的专家配置会热加载进专家库，派发任务时即可选用。
        </p>
      )}
      {plugins.map((p) => (
        <div className={LIST_CARD} key={p.id}>
          <div className={LC_TITLE}>
            {p.name}
            <span className={CHIP_GRAY}>v{p.version}</span>
            <div className="flex-1" />
            <button
              type="button"
              className={ICON_BTN}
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
              {busy === p.id ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
            </button>
          </div>
          <div className={LC_SUB}>{p.description}</div>
          <div className={LC_META}>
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
    <ModalShell title={`记忆（${memories.length}）`} icon={<Brain size={16} />} onClose={onClose} onRefresh={onRefresh}>
      <div className="mb-2.5 flex flex-col gap-1.5">
        <textarea
          className={`${INPUT} resize-y`}
          rows={2}
          placeholder="记一条长期约定，例如：回复用中文 / 本项目用 pnpm + Turborepo / 提交信息用约定式格式"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className="flex items-center gap-1.5">
          <select className={INPUT} value={scope} onChange={(e) => setScope(e.target.value as "global" | "project" | "bot")}>
            <option value="global">全局（跨项目）</option>
            <option value="project">项目级</option>
            <option value="bot">机器人级</option>
          </select>
          {scope === "project" && (
            <select className={INPUT} value={projectPath} onChange={(e) => setProjectPath(e.target.value)}>
              {projects.length === 0 && <option value="">先添加项目</option>}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {baseName(p.path)}
                </option>
              ))}
            </select>
          )}
          {scope === "bot" && (
            <select className={INPUT} value={botId} onChange={(e) => setBotId(e.target.value)}>
              {bots.length === 0 && <option value="">先创建机器人</option>}
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.avatar} {b.name}
                </option>
              ))}
            </select>
          )}
          <button type="button" className={PRIMARY_BTN} disabled={!draft.trim() || busy} onClick={() => void add()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
            记住
          </button>
        </div>
      </div>
      {error && <div className="mb-2 text-xs text-red">{error}</div>}
      {memories.length === 0 && (
        <p className={HINT}>还没有记忆。记忆会自动注入该范围的任务与对话上下文。</p>
      )}
      {memories.map((m) => (
        <div className={LIST_CARD} key={m.id}>
          <div className={LC_TITLE}>
            <span className={m.scope === "global" ? CHIP_GREEN : CHIP_GRAY}>
              {m.scope === "global" ? "全局" : m.scope === "bot" ? `${bots.find((b) => b.id === m.botId)?.avatar ?? "🤖"} ${bots.find((b) => b.id === m.botId)?.name ?? "机器人"}` : baseName(m.projectPath ?? "")}
            </span>
            <div className="flex-1" />
            {editingId === m.id ? (
              <button
                type="button"
                className={ICON_BTN}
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
                className={ICON_BTN}
                title="编辑"
                onClick={() => {
                  setEditingId(m.id);
                  setEditDraft(m.content);
                }}
              >
                <Pencil size={12} />
              </button>
            )}
            <button type="button" className={ICON_BTN} title="删除记忆" onClick={() => void onDelete(m.id)}>
              <Trash2 size={12} />
            </button>
          </div>
          {editingId === m.id ? (
            <textarea className={`${INPUT} mt-2`} rows={2} value={editDraft} onChange={(e) => setEditDraft(e.target.value)} />
          ) : (
            <div className={`${LC_SUB} whitespace-pre-wrap`}>{m.content}</div>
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
    <ModalShell title={`机器人（${bots.length}）`} icon={<Bot size={16} />} onClose={onClose} onRefresh={onRefresh}>
      <div className="mb-2.5 flex flex-col gap-1.5">
        <div className="flex gap-1.5">
          <select className={`${INPUT} max-w-[76px]`} value={avatar} onChange={(e) => setAvatar(e.target.value)} title="吉祥物头像">
            {BOT_AVATARS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
          <input className={INPUT} placeholder="机器人名称，如：前端审查官" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="flex gap-1.5">
          <select className={INPUT} value={expertId} onChange={(e) => setExpertId(e.target.value)} title="专家基座（Soul / 工具权限）">
            {experts.length === 0 && <option value="">先创建专家</option>}
            {experts.map((e) => (
              <option key={e.id} value={e.id}>{e.name}</option>
            ))}
          </select>
          <select className={INPUT} value={modelId} onChange={(e) => setModelId(e.target.value)} title="模型偏好（留空自动路由）">
            <option value="">自动路由</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.displayName}</option>
            ))}
          </select>
        </div>
        <textarea
          className={`${INPUT} resize-y`}
          rows={2}
          placeholder="岗位设定（Soul 补充）：职责边界、交接格式、禁区…例如：只负责代码审查，输出结构化评分，不改代码"
          value={persona}
          onChange={(e) => setPersona(e.target.value)}
        />
        {error && <div className="text-xs text-red">{error}</div>}
        <div className="flex gap-1.5">
          <button type="button" className={PRIMARY_BTN} disabled={!name.trim() || !expertId || busy} onClick={() => void save()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : editingId ? <Check size={13} /> : <Plus size={13} />}
            {editingId ? "保存修改" : "创建机器人"}
          </button>
          {editingId && (
            <button type="button" className={BTN} onClick={reset}>取消编辑</button>
          )}
        </div>
      </div>
      {bots.length === 0 && (
        <p className={HINT}>还没有机器人。创建后拉入群聊，即可多机器人同群并行工作。</p>
      )}
      {bots.map((b) => (
        <div className={LIST_CARD} key={b.id}>
          <div className={LC_TITLE}>
            <span className="inline-flex h-5 w-5 flex-none items-center justify-center rounded-md bg-active text-base">{b.avatar}</span>
            <span className="min-w-0 truncate">{b.name}</span>
            <span className={CHIP_GRAY}>{experts.find((e) => e.id === b.expertId)?.name ?? b.expertId}</span>
            {b.preferredModelId && <span className={CHIP_GRAY}>{models.find((m) => m.id === b.preferredModelId)?.displayName ?? b.preferredModelId}</span>}
            <div className="flex-1" />
            <button
              type="button"
              className={ICON_BTN}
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
            <button type="button" className={ICON_BTN} title="删除机器人（同时移出所有群聊）" onClick={() => void onDelete(b.id)}>
              <Trash2 size={12} />
            </button>
          </div>
          {b.persona && <div className={`${LC_SUB} whitespace-pre-wrap`}>{b.persona}</div>}
        </div>
      ))}
    </ModalShell>
  );
}
