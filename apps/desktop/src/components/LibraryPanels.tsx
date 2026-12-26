import React from "react";
import { Brain, Cpu, Download, Loader2, Package, Pencil, Plus, RefreshCw, Search, Upload, X, Power } from "lucide-react";
import { type AddPersonalModelInput, type UpdatePersonalModelInput, type LogicalModel, type TaskModelOption } from "@myagent/protocol-sdk";
import type { PluginInfo } from "../lib/workspace-types";
import { MODEL_GROUPS, PRICE_TIER_LABEL, isPendingModel, taskModelName, taskModelSummary } from "../lib/task-models";
import { PluginsHarnessModal } from "./PluginsHarnessModal";
import { EvoseAccount } from "./EvoseAccount";
import { daemonRpc } from "../lib/daemon-rpc";
import { TaskModelIcon } from "./TaskModelPicker";
import { LocalAppsImportPanel } from "./LocalAppsImportPanel";
import { useDialogFocus } from "../lib/dialog-focus";
import { MemoryManager, type MemoryManagerProps } from "./MemoryManager";
import { useI18n } from "../lib/i18n";

interface PanelProps {
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

const INPUT =
  "oc-field w-full px-2.5 py-1.5 text-xs disabled:opacity-50";
const LIST_CARD = "py-3";
const LC_TITLE = "flex items-center gap-2 text-[13px] font-semibold text-fg";
const LC_SUB = "mt-1 text-xs leading-[1.6] text-fg-muted";
const LC_META = "mt-1 font-code text-[11px] text-fg-faint";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const CHIP_GRAY = `${CHIP} bg-active text-fg-muted`;
const CHIP_GREEN = `${CHIP} bg-green-bg text-green`;
const CHIP_AMBER = `${CHIP} bg-amber-bg text-amber`;
const ICON_BTN =
  "oc-button oc-button--icon size-7 shrink-0";
const BTN =
  "oc-button oc-button--subtle shrink-0 px-3 py-1.5 text-[12.5px]";
const PRIMARY_BTN =
  "oc-button oc-button--primary shrink-0 px-3.5 py-1.5 text-[12.5px]";
const HINT = "m-0 mb-2 text-[12.5px] text-fg-muted";
const HINT_SMALL = "m-0 mt-2 text-[11.5px] leading-[1.7] text-fg-faint";

function ModalShell({
  title,
  icon,
  onClose,
  onRefresh,
  editing,
  initialFocus,
  children
}: PanelProps & { title: string; icon: React.ReactNode; editing?: boolean; initialFocus?: string; children: React.ReactNode }) {
  const [busy, setBusy] = React.useState(false);
  const dialogRef = useDialogFocus({ onClose, initialFocus });
  return (
    <div className="oc-dialog-backdrop fixed inset-0 flex items-center justify-center z-[100]" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="oc-dialog-surface flex max-h-[min(640px,calc(100vh-48px))] w-[560px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-5 pt-4 pb-3 text-sm font-semibold text-fg">
          <span className="shrink-0 text-fg-muted">{icon}</span>
          <span className="min-w-0 truncate">{title}</span>
          <div className="flex-1" />
          {!editing && <button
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
          </button>}
          <button type="button" className={ICON_BTN} onClick={onClose} title="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4.5 pt-3 pb-4.5">{children}</div>
      </div>
    </div>
  );
}

const PERSONAL_PROVIDERS = {
  "openai-compatible": { label: "OpenAI 兼容", url: "https://api.openai.com/v1", protocol: "openai-compatible" },
  fluxlane: { label: "FluxLane", url: "https://run.fluxlane.ai/v1", protocol: "openai-compatible" },
  anthropic: { label: "Anthropic", url: "https://api.anthropic.com/v1", protocol: "anthropic" },
  google: { label: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta", protocol: "google" }
} as const;

export function ModelsPanel({ models, taskModels, onAddPersonal, onUpdatePersonal, onLoadRemoteModels, onToggle, onClose, onRefresh }: PanelProps & {
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  onAddPersonal: (input: AddPersonalModelInput) => Promise<void>;
  onUpdatePersonal: (input: UpdatePersonalModelInput) => Promise<void>;
  onLoadRemoteModels: (input: Pick<AddPersonalModelInput, "providerType" | "baseUrl" | "apiKey">) => Promise<string[]>;
  onToggle: (id: string, enabled: boolean) => Promise<void>;
}) {
  const [editing, setEditing] = React.useState<TaskModelOption | "add" | null>(null);
  const [query, setQuery] = React.useState("");
  const [showLocalScanner, setShowLocalScanner] = React.useState(false);
  const [draft, setDraft] = React.useState<Required<Omit<AddPersonalModelInput, "contextWindow">>>({
    providerType: "openai-compatible", baseUrl: PERSONAL_PROVIDERS["openai-compatible"].url,
    displayName: "", actualModelName: "", apiKey: "", vision: false
  });
  const [windowText, setWindowText] = React.useState("");
  const [remoteModels, setRemoteModels] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);

  const original = editing && editing !== "add" ? editing : null;
  const needsKey = !original || draft.providerType !== original.personal?.providerType ||
    draft.baseUrl.trim().replace(/\/+$/, "") !== original.personal?.baseUrl;
  const openEditor = (model?: TaskModelOption, preset?: { modelId: string; displayName: string }) => {
    if (busy || (model && !model.personal)) return;
    setDraft({
      providerType: model?.personal?.providerType ?? "openai-compatible",
      baseUrl: model?.personal?.baseUrl ?? PERSONAL_PROVIDERS["openai-compatible"].url,
      displayName: model?.displayName ?? preset?.displayName ?? "",
      actualModelName: model?.actualModelName ?? preset?.modelId ?? "",
      vision: model?.capabilities.includes("vision") ?? false,
      apiKey: ""
    });
    setWindowText(model?.personal?.contextWindow?.toString() ?? "");
    setEditing(model ?? "add");
    setRemoteModels(null);
    setError(null);
    setSuccess(null);
  };

  const closeEditor = () => {
    setEditing(null);
    setDraft((prev) => ({ ...prev, apiKey: "" }));
    setRemoteModels(null);
    setError(null);
  };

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
      const apiKey = draft.apiKey.trim();
      const actualModelName = draft.actualModelName.trim();
      if (!actualModelName) throw new Error("请输入模型 ID");
      if (needsKey && !apiKey) throw new Error("请输入 API Key");
      const contextWindow = windowText.trim() ? Number(windowText) : undefined;
      if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || contextWindow < 1024 || contextWindow > 10_000_000)) {
        throw new Error("上下文窗口请输入 1,024 到 10,000,000 之间的整数，或留空使用保守估算。");
      }
      if (original) {
        await onUpdatePersonal({ ...draft, contextWindow: contextWindow ?? null, actualModelName, displayName, endpointId: original.id, apiKey: apiKey || undefined });
        setSuccess(`${displayName} 已保存 · ${draft.vision ? "文本与图片" : "仅文本"}`);
      } else {
        await onAddPersonal({ ...draft, contextWindow, actualModelName, apiKey, displayName });
        setSuccess(`${displayName} 已通过验证，可以在任务输入框中选择。`);
      }
      setQuery("");
      closeEditor();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const testEvose = async (model: TaskModelOption) => {
    if (busy) return;
    setBusy(model.id);
    setError(null);
    setSuccess(null);
    try {
      const result = await daemonRpc.request<{ ok: boolean; message: string }>(
        "models.probeEndpoint", { endpointId: model.id }
      );
      (result.ok ? setSuccess : setError)(taskModelName(model) + " · " + result.message);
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

  if (editing) {
    return (
      <ModalShell key="editor" editing initialFocus="input" title={original ? `编辑模型 · ${taskModelName(original)}` : "添加模型"}
        icon={original ? <TaskModelIcon model={original} /> : <Plus size={16} />}
        onClose={() => { if (!busy) closeEditor(); }} onRefresh={onRefresh}>
        <form className="px-1" aria-label={original ? "编辑模型" : "添加模型"} onSubmit={(event) => void save(event)}>
          <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0 sm:grid-cols-2" disabled={busy !== null}>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">名称（选填）
              <input className={INPUT} maxLength={128} value={draft.displayName}
                onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">供应商或协议
              <select className={INPUT} value={draft.baseUrl.replace(/\/+$/, "") === PERSONAL_PROVIDERS.fluxlane.url
                && draft.providerType === "openai-compatible" ? "fluxlane" : draft.providerType} onChange={(e) => {
                const preset = PERSONAL_PROVIDERS[e.target.value as keyof typeof PERSONAL_PROVIDERS];
                setWindowText("");
                setDraft({ ...draft, providerType: preset.protocol, baseUrl: preset.url, apiKey: "" });
                setRemoteModels(null);
              }}>
                {Object.entries(PERSONAL_PROVIDERS).map(([id, provider]) => <option key={id} value={id}>{provider.label}</option>)}
              </select>
            </label>
            <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">API 地址
              <input className={INPUT} required type="url" value={draft.baseUrl}
                onChange={(e) => {
                  setWindowText("");
                  setDraft({ ...draft, baseUrl: e.target.value, apiKey: "" });
                  setRemoteModels(null);
                }} />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">模型 ID
              <input className={INPUT} required maxLength={256} value={draft.actualModelName}
                onChange={(e) => { setWindowText(""); setDraft({ ...draft, actualModelName: e.target.value }); }} />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">API Key
              <input className={INPUT} required={needsKey} placeholder={needsKey ? "请输入 API Key" : "留空保留原密钥"} type="password" autoComplete="new-password" value={draft.apiKey}
                onChange={(e) => {
                  setDraft({ ...draft, apiKey: e.target.value });
                  setRemoteModels(null);
                }} />
            </label>
            {original && needsKey && (
              <span className="col-span-full text-xs text-amber" role="status">地址或协议已变更，请重新输入密钥。原密钥不会发送到新地址。</span>
            )}
            <div className="col-span-full flex items-center gap-2">
              <button type="button" className={BTN} disabled={!draft.baseUrl.trim() || !draft.apiKey.trim()} onClick={() => void loadModels()}>
                {busy === "list" && <Loader2 size={13} className="animate-spin" />}
                {busy === "list" ? "正在读取型号" : "读取模型列表"}
              </button>
              {original && !draft.apiKey && !needsKey && <span className="text-[11px] text-fg-faint">仅重新读取型号时需要填写密钥</span>}
              {remoteModels?.length === 0 && <span role="status" className="text-xs text-fg-muted">当前 Key 暂无可用型号</span>}
            </div>
            {remoteModels && remoteModels.length > 0 && (
              <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">
                可用型号（{remoteModels.length}）
                <select className={INPUT} value={remoteModels.includes(draft.actualModelName) ? draft.actualModelName : ""}
                  onChange={(e) => { setWindowText(""); setDraft({ ...draft, actualModelName: e.target.value }); }}>
                  <option value="" disabled>选择完整型号</option>
                  {remoteModels.map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
              </label>
            )}
            <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">
              上下文窗口（tokens，选填）
              <input className={INPUT} type="number" inputMode="numeric" min={1024} max={10_000_000} step={1}
                aria-label="上下文窗口（tokens）" placeholder="留空按 8,192 估算" value={windowText}
                onChange={(e) => setWindowText(e.target.value)} />
              <span className="text-[11.5px] leading-relaxed">按当前接口的实际输入和输出总上限填写。切换地址、协议或型号后请重新确认。</span>
            </label>
            <label className="col-span-full flex cursor-pointer items-center gap-3 rounded-lg bg-subtle/50 px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-fg">图片识别</span>
                <span className="mt-0.5 block text-[11.5px] leading-relaxed text-fg-muted">
                  启用时用内置测试图验证图片输入，不会读取你的图片。
                </span>
              </span>
              <input type="checkbox" aria-label="图片识别" className="h-4 w-4 shrink-0 accent-accent" checked={draft.vision}
                onChange={(e) => setDraft({ ...draft, vision: e.target.checked })} />
            </label>
          </fieldset>
          {error && <p className="mt-3 mb-0 text-xs text-red" role="alert">{error}</p>}
          <div className="mt-4 flex items-center justify-end gap-2">
            <button type="button" className={BTN} disabled={busy !== null} onClick={closeEditor}>取消</button>
            <button type="submit" className={PRIMARY_BTN} disabled={busy !== null}>
              {busy === "add" && <Loader2 size={13} className="animate-spin" />}
              {busy === "add" ? "正在验证模型" : original ? "保存修改" : "测试并添加"}
            </button>
          </div>
        </form>
      </ModalShell>
    );
  }

  if (taskModels !== null) {
    const needle = query.trim().toLowerCase();
    const showEvose = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    const matches = taskModels.filter((m) => [m.displayName, m.actualModelName, ...(m.upstreamModelIds ?? [])]
      .some((name) => name.toLowerCase().includes(needle)));
    return (
      <ModalShell key="models" initialFocus="input[type=search]" title="模型管理" icon={<Cpu size={16} />} onClose={onClose} onRefresh={onRefresh}>
        <div className="mb-4 flex items-center gap-2">
          <label className="oc-field flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-fg-muted">
            <Search size={14} />
            <input type="search" className="oc-field-inner min-w-0 flex-1 text-xs"
              aria-label="搜索模型" value={query} placeholder="搜索名称或模型 ID" onChange={(e) => setQuery(e.target.value)} />
          </label>
          <button type="button" className={PRIMARY_BTN} disabled={Boolean(busy)} onClick={() => openEditor()}>
            <Plus size={13} /> 添加模型
          </button>
        </div>
        {error && <p className="m-0 mb-3 text-xs text-red" role="alert">{error}</p>}
        {success && <p className="m-0 mb-3 text-xs text-green" role="status">{success}</p>}
        {needle && !matches.length && !(showEvose && "evoseai".includes(needle)) && <p className={HINT}>没有匹配的模型。</p>}
        {[...MODEL_GROUPS].reverse().map(({ source, label }) => {
          const rows = matches.filter((m) => m.source === source);
          // Keep the account mounted while filtering to preserve login and avoid repeated quota requests.
          const noMatch = !!needle && !rows.length;
          if (source === "evose" ? !showEvose : noMatch) return null;
          return (
            <section className="mb-4 last:mb-0" key={source} aria-label={label} hidden={noMatch && !"evoseai".includes(needle)}>
              {source === "evose" ? <EvoseAccount count={rows.length} /> :
                <div className="mb-2 flex items-center gap-2">
                  <h3 className="m-0 text-[13px] font-semibold text-fg">{label}</h3>
                  <span className="text-xs text-fg-faint">{rows.length}</span>
                  {source === "local" && (
                    <button type="button" className={`${BTN} ml-auto`} onClick={() => setShowLocalScanner((v) => !v)}
                      aria-expanded={showLocalScanner}>{showLocalScanner ? "收起扫描" : "扫描本机"}</button>
                  )}
                </div>}
              {source === "local" && showLocalScanner && (
                <LocalAppsImportPanel compact onChanged={onRefresh} onConfigureByok={(preset) => openEditor(undefined, preset)} />
              )}
              {rows.map((model) => (
                <div className="flex items-center gap-2.5 border-t border-line py-2.5" key={model.id}>
                  <TaskModelIcon model={model} size={18} />
                  <div className="min-w-0 flex-1 break-words">
                    <div className="flex items-center gap-1.5">
                      <strong className="truncate text-[13px] font-medium text-fg" title={taskModelName(model)}>{taskModelName(model)}</strong>
                      {isPendingModel(model) && <span className={CHIP_AMBER}>待激活</span>}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-fg-muted" title={taskModelSummary(model)}>{taskModelSummary(model)}</div>
                    {model.unavailableReason && <div className="text-[11px] text-fg-faint">{model.unavailableReason}</div>}
                  </div>
                  {model.source === "evose" && (
                    <button type="button" className={BTN} disabled={busy !== null || !model.enabled}
                      title="向该模型发送一次简短测试请求，使用企业额度" aria-label={`测试调用 ${taskModelName(model)}`}
                      onClick={() => void testEvose(model)}>{busy === model.id ? "测试中…" : "测试调用"}</button>
                  )}
                  {model.personal && (
                    <button type="button" className={BTN} disabled={busy !== null} onClick={() => openEditor(model)}
                      aria-label={`编辑 ${taskModelName(model)}`}><Pencil size={12} /> 编辑</button>
                  )}
                  {!isPendingModel(model) && !model.providerId && model.source !== "official" && model.source !== "evose" && (
                    <button type="button" className={BTN} disabled={busy !== null} onClick={() => void toggle(model)}
                      aria-label={`${model.enabled ? "停用" : "启用"} ${taskModelName(model)}`}>
                      {model.enabled ? "停用" : "启用"}
                    </button>
                  )}
                </div>
              ))}
              {!rows.length && source !== "evose" && (
                <p className="m-0 mt-2 text-xs text-fg-muted">
                  {source === "official" ? "暂无官方模型。" : source === "local"
                    ? "可扫描并导入本机 AI 编辑器或模型服务。"
                    : "添加自己的模型后，可在这里修改名称、接口与图片识别能力。"}
                </p>
              )}
            </section>
          );
        })}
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

/** 插件面板：DeepSeek Harness 风格插件中心（内置插件拓扑 + 智能识别包名/GitHub URL/本地路径一键安装） */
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
  return (
    <PluginsHarnessModal
      plugins={plugins}
      onClose={onClose}
      onRefresh={onRefresh}
      onInstallLegacy={onInstall}
      onUninstallLegacy={onUninstall}
    />
  );
}

/** 快捷入口和设置页共用同一个记忆管理器及数据源。 */
export function MemoryPanel({ onClose, onOpenSettings, ...manager }: MemoryManagerProps & {
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  return (
    <ModalShell title={t("personalization.memories")} icon={<Brain size={16} />} onClose={onClose}
      onRefresh={manager.onRefresh} editing initialFocus='input[type="search"]'>
      <div className="mb-2 flex justify-end">
        <button type="button" onClick={onOpenSettings} className="text-xs text-blue underline-offset-2 hover:underline">
          {t("memory.settingsLink")}
        </button>
      </div>
      <MemoryManager {...manager} />
    </ModalShell>
  );
}
