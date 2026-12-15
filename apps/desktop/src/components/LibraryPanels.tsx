import React from "react";
import { Brain, Check, Cpu, Download, Loader2, Package, Pencil, Plus, RefreshCw, Search, Shapes, Trash2, Upload, X, Copy, RotateCcw, Power, ChevronDown, ChevronRight } from "lucide-react";
import { EXPERT_CAPABILITIES, EXPERT_CAPABILITY_META, EXPERT_DOMAINS, EXPERT_DOMAIN_META, type AddPersonalModelInput, type ExpertCapability, type ExpertConfig, type ExpertDomain, type ExpertInvocationMode, type LogicalModel, type TaskModelOption } from "@myagent/protocol-sdk";
import { PERSONAL_PROVIDERS, isPersonalModelId, personalPresetOf, type PersonalProviderProtocol, type PersonalProviderPresetId } from "../lib/personal-model";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PersonalModelEditorModal } from "./PersonalModelEditorModal";
import { taskModelBrand } from "../lib/model-brand";
import type { BotInfo, MemoryEntry, PluginInfo, ProjectInfo } from "../lib/workspace-types";
import { baseName } from "../lib/workspace-types";
import { MODEL_GROUPS, PRICE_TIER_LABEL, isPendingModel, taskModelName, taskModelSummary } from "../lib/task-models";
import { expertCapabilityLabel, filterExperts, groupExpertsByDomain } from "../lib/expert-groups";
import { PluginsHarnessModal } from "./PluginsHarnessModal";
import { LocalAppsImportPanel } from "./LocalAppsImportPanel";

interface PanelProps {
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

const INPUT =
  "w-full rounded-lg bg-subtle px-2.5 py-1.5 text-xs text-fg outline-none focus:bg-surface focus:ring-1 focus:ring-line-strong disabled:opacity-50";
const LIST_CARD = "py-3";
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
  "flex shrink-0 items-center justify-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-[12.5px] font-medium text-fg hover:bg-hover disabled:opacity-50";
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
        <div className="flex items-center gap-2 px-5 pt-4 pb-3 text-sm font-semibold text-fg">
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

type ExpertEditorDraft = {
  id: string;
  name: string;
  description: string;
  domain: ExpertDomain;
  skillsText: string;
  capabilities: ExpertCapability[];
  verificationText: string;
  invocationMode: ExpertInvocationMode;
  systemPrompt: string;
  tier: "fast" | "coding" | "reasoning" | "vision" | "tool_use" | "structured_output";
  temperature: number;
  preferredModelId: string;
};

function expertDraft(expert?: ExpertConfig): ExpertEditorDraft {
  return {
    id: expert?.id ?? "",
    name: expert?.name ?? "",
    description: expert?.description ?? "",
    domain: expert?.domain ?? "engineering",
    skillsText: expert?.skills.join(", ") ?? "",
    capabilities: expert?.capabilities?.length ? expert.capabilities : ["read"],
    verificationText: expert?.verification.join("\n") ?? "",
    invocationMode: expert?.invocationMode ?? "manual",
    systemPrompt: expert?.systemPrompt ?? "",
    tier: expert?.modelPreference?.tier ?? "coding",
    temperature: expert?.modelPreference?.temperature ?? 0.2,
    preferredModelId: expert?.modelPreference?.preferredModelId ?? ""
  };
}

function splitLines(value: string): string[] {
  return value.split(/[\n,，]/).map((item) => item.trim()).filter(Boolean);
}

function downloadText(fileName: string, content: string, type = "text/markdown") {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function ExpertsPanel({
  experts,
  onClose,
  onRefresh,
  onSave,
  onDelete,
  onSetEnabled,
  onDuplicate,
  onResetBuiltin,
  onExport,
  onImport
}: PanelProps & {
  experts: ExpertConfig[];
  onSave: (input: unknown) => Promise<ExpertConfig>;
  onDelete: (id: string) => Promise<void>;
  onSetEnabled: (id: string, enabled: boolean) => Promise<void>;
  onDuplicate: (id: string) => Promise<ExpertConfig>;
  onResetBuiltin: (id: string) => Promise<ExpertConfig>;
  onExport: (ids?: string[]) => Promise<{ files: Array<{ fileName: string; content: string }> }>;
  onImport: (files: Array<{ fileName: string; content: string }>) => Promise<{ imported: string[]; skipped: Array<{ fileName: string; reason: string }> }>;
}) {
  const [query, setQuery] = React.useState("");
  const [domain, setDomain] = React.useState<ExpertDomain | "all">("all");
  const [editing, setEditing] = React.useState<{ original?: ExpertConfig; draft: ExpertEditorDraft; isNew: boolean } | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const fileRef = React.useRef<HTMLInputElement>(null);

  const visible = filterExperts(experts, query).filter((expert) => domain === "all" || expert.domain === domain);
  const groups = groupExpertsByDomain(visible);
  const enabledCount = experts.filter((expert) => expert.enabled).length;

  const run = async (id: string, action: () => Promise<unknown>, success?: string) => {
    setBusyId(id);
    setError(null);
    try {
      await action();
      if (success) setNotice(success);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const openEditor = (expert?: ExpertConfig, duplicate = false) => {
    setError(null);
    setNotice(null);
    setEditing({
      original: expert,
      draft: expertDraft(expert ? (duplicate ? { ...expert, id: `${expert.id}-copy`, name: `${expert.name} 副本` } : expert) : undefined),
      isNew: !expert || duplicate
    });
  };

  const save = async () => {
    if (!editing) return;
    const draft = editing.draft;
    if (!draft.name.trim() || !draft.id.trim() || !draft.systemPrompt.trim()) {
      setError("请填写专家 ID、名称和系统提示词");
      return;
    }
    await run("editor", async () => {
      const saved = await onSave({
        id: draft.id.trim(),
        name: draft.name.trim(),
        description: draft.description.trim(),
        domain: draft.domain,
        skills: splitLines(draft.skillsText),
        capabilities: draft.capabilities,
        verification: draft.verificationText.split("\n").map((item) => item.trim()).filter(Boolean),
        invocationMode: draft.invocationMode,
        systemPrompt: draft.systemPrompt,
        modelPreference: {
          tier: draft.tier,
          temperature: Number(draft.temperature),
          preferredModelId: draft.preferredModelId.trim() || undefined
        }
      });
      setEditing(null);
      setNotice(`已保存「${saved.name}」`);
    });
  };

  const exportAll = async () => {
    await run("export", async () => {
      const { files } = await onExport();
      if (files.length === 0) throw new Error("没有可导出的专家");
      if (files.length === 1) downloadText(files[0].fileName, files[0].content);
      else {
        const manifest = { format: "myagent-experts", version: 1, files };
        downloadText(`myagent-experts-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(manifest, null, 2), "application/json");
      }
      setNotice(`已导出 ${files.length} 个专家`);
    });
  };

  const handleImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    await run("import", async () => {
      const files: Array<{ fileName: string; content: string }> = [];
      for (const file of Array.from(fileList)) {
        const text = await file.text();
        if (file.name.endsWith(".json")) {
          const parsed = JSON.parse(text) as { files?: Array<{ fileName: string; content: string }> };
          if (!Array.isArray(parsed.files)) throw new Error("JSON 导入包缺少 files 数组");
          files.push(...parsed.files);
        } else files.push({ fileName: file.name, content: text });
      }
      const result = await onImport(files);
      setNotice(`已导入 ${result.imported.length} 个专家${result.skipped.length ? `，跳过 ${result.skipped.length} 个` : ""}`);
      if (result.skipped.length > 0) setError(result.skipped.map((item) => `${item.fileName}: ${item.reason}`).join("\n"));
    });
    if (fileRef.current) fileRef.current.value = "";
  };

  if (editing) {
    const draft = editing.draft;
    const update = <K extends keyof ExpertEditorDraft>(key: K, value: ExpertEditorDraft[K]) =>
      setEditing((current) => current ? { ...current, draft: { ...current.draft, [key]: value } } : current);
    return (
      <ModalShell
        title={editing.isNew ? (editing.original ? `复制专家 · ${editing.original.name}` : "新建专家") : `编辑 · ${editing.original?.name ?? draft.name}`}
        icon={<Pencil size={16} />}
        onClose={onClose}
        onRefresh={onRefresh}
      >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <label className="text-[11.5px] text-fg-muted">
              名称
              <input className={`${INPUT} mt-1`} value={draft.name} maxLength={80} onChange={(e) => update("name", e.target.value)} placeholder="例如：前端体验专家" />
            </label>
            <label className="text-[11.5px] text-fg-muted">
              专家 ID（创建后不可变）
              <input className={`${INPUT} mt-1 font-code`} value={draft.id} disabled={!editing.isNew} onChange={(e) => update("id", e.target.value)} placeholder="expert-my-specialist" />
            </label>
          </div>
          <label className="block text-[11.5px] text-fg-muted">
            一句话职责
            <input className={`${INPUT} mt-1`} value={draft.description} maxLength={1000} onChange={(e) => update("description", e.target.value)} placeholder="负责什么、适合什么任务" />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-[11.5px] text-fg-muted">
              领域
              <select className={`${INPUT} mt-1`} value={draft.domain} onChange={(e) => update("domain", e.target.value as ExpertDomain)}>
                {EXPERT_DOMAINS.map((value) => <option key={value} value={value}>{EXPERT_DOMAIN_META[value].label}</option>)}
              </select>
            </label>
            <label className="text-[11.5px] text-fg-muted">
              擅长关键词（逗号分隔，用于搜索与匹配）
              <input className={`${INPUT} mt-1`} value={draft.skillsText} onChange={(e) => update("skillsText", e.target.value)} placeholder="React, 性能, 无障碍" />
            </label>
          </div>
          <div>
            <div className="mb-1.5 text-[11.5px] text-fg-muted">调用方式</div>
            <div className="grid grid-cols-2 gap-2">
              {([
                { value: "manual", title: "仅手动调用（默认）", desc: "只有选中或 @ / 召唤时生效，平时不干扰普通对话与任务" },
                { value: "auto", title: "允许自动路由", desc: "未指定专家时，允许主控按任务语义自动调度此专家" }
              ] as const).map((option) => {
                const selected = draft.invocationMode === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    className={`rounded-xl border px-3 py-2 text-left transition-colors ${
                      selected ? "border-amber-border bg-amber-bg text-fg" : "border-line bg-surface text-fg-muted hover:bg-hover"
                    }`}
                    onClick={() => update("invocationMode", option.value)}
                  >
                    <div className={`text-[12px] font-medium ${selected ? "text-amber" : "text-fg"}`}>{option.title}</div>
                    <div className="mt-0.5 text-[11px] leading-[1.45] text-fg-muted">{option.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>
          <div>
            <div className="mb-1.5 text-[11.5px] text-fg-muted">能力包（替代逐项勾选底层工具）</div>
            <div className="flex flex-wrap gap-1.5">
              {EXPERT_CAPABILITIES.map((capability) => {
                const selected = draft.capabilities.includes(capability);
                return (
                  <button
                    key={capability}
                    type="button"
                    title={EXPERT_CAPABILITY_META[capability].description}
                    className={`rounded-full border px-2.5 py-1 text-[11.5px] ${selected ? "border-amber-border bg-amber-bg text-amber" : "border-line text-fg-muted hover:bg-hover"}`}
                    onClick={() => {
                      const next = selected ? draft.capabilities.filter((item) => item !== capability) : [...draft.capabilities, capability];
                      update("capabilities", next);
                    }}
                  >
                    {EXPERT_CAPABILITY_META[capability].label}
                  </button>
                );
              })}
            </div>
            <p className={HINT_SMALL}>写入、终端和电脑操控仍受工作区、审批及系统权限约束；“全部工具”仅建议用于可信专家。</p>
          </div>
          <label className="block text-[11.5px] text-fg-muted">
            交付验收清单（每行一条，执行时自动注入）
            <textarea className={`${INPUT} mt-1 min-h-[66px] resize-y leading-relaxed`} value={draft.verificationText} onChange={(e) => update("verificationText", e.target.value)} placeholder={"改动前阅读相关代码\n运行类型检查\n总结验证结果与风险"} />
          </label>
          <label className="block text-[11.5px] text-fg-muted">
            系统提示词 / 工作准则
            <textarea className={`${INPUT} mt-1 min-h-[190px] resize-y font-code text-[11.5px] leading-[1.7]`} value={draft.systemPrompt} onChange={(e) => update("systemPrompt", e.target.value)} placeholder="描述角色、工作流程、边界和输出格式" />
          </label>
          <button type="button" className="flex items-center gap-1 text-[11.5px] text-fg-faint hover:text-fg" onClick={() => setShowAdvanced((value) => !value)}>
            {showAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />} 高级模型偏好（通常保持默认即可）
          </button>
          {showAdvanced && (
            <div className="grid grid-cols-3 gap-3 rounded-xl border border-line bg-subtle p-3">
              <label className="text-[11px] text-fg-muted">
                能力档位
                <select className={`${INPUT} mt-1`} value={draft.tier} onChange={(e) => update("tier", e.target.value as ExpertEditorDraft["tier"])}>
                  <option value="fast">快速</option>
                  <option value="coding">编码</option>
                  <option value="reasoning">推理</option>
                  <option value="vision">视觉</option>
                </select>
              </label>
              <label className="text-[11px] text-fg-muted">
                Temperature
                <input className={`${INPUT} mt-1`} type="number" min={0} max={2} step={0.1} value={draft.temperature} onChange={(e) => update("temperature", Number(e.target.value))} />
              </label>
              <label className="text-[11px] text-fg-muted">
                指定模型 ID（可选）
                <input className={`${INPUT} mt-1 font-code`} value={draft.preferredModelId} onChange={(e) => update("preferredModelId", e.target.value)} placeholder="留空自动选择" />
              </label>
            </div>
          )}
          {error && <pre className="whitespace-pre-wrap rounded-lg bg-red-bg p-2 text-[11.5px] text-red">{error}</pre>}
          <div className="sticky bottom-0 flex items-center gap-2 border-t border-line bg-surface pt-3">
            <button type="button" className={BTN} onClick={() => setEditing(null)}>取消</button>
            <div className="flex-1" />
            <button type="button" className={PRIMARY_BTN} disabled={busyId === "editor"} onClick={() => void save()}>
              {busyId === "editor" ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />} 保存专家
            </button>
          </div>
        </div>
      </ModalShell>
    );
  }

  return (
    <ModalShell title={`专家库 · ${enabledCount}/${experts.length} 启用`} icon={<Shapes size={16} />} onClose={onClose} onRefresh={onRefresh}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="flex h-8 min-w-[190px] flex-1 items-center gap-2 rounded-full border border-line bg-subtle px-3">
          <Search size={13} className="text-fg-faint" />
          <input className="w-full border-0 bg-transparent text-xs text-fg outline-none placeholder:text-fg-faint" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索名称、职责或技能" />
        </label>
        <select className="h-8 rounded-full border border-line bg-surface px-2.5 text-xs text-fg-muted outline-none" value={domain} onChange={(e) => setDomain(e.target.value as ExpertDomain | "all")}>
          <option value="all">全部领域</option>
          {EXPERT_DOMAINS.map((value) => <option key={value} value={value}>{EXPERT_DOMAIN_META[value].label}</option>)}
        </select>
        <button type="button" className={ICON_BTN} title="导入 Markdown / JSON 专家包" onClick={() => fileRef.current?.click()}><Upload size={14} /></button>
        <input ref={fileRef} type="file" accept=".md,.json,text/markdown,application/json" multiple className="hidden" onChange={(e) => void handleImportFiles(e.target.files)} />
        <button type="button" className={ICON_BTN} title="导出全部专家" onClick={() => void exportAll()}><Download size={14} /></button>
        <button type="button" className={PRIMARY_BTN} onClick={() => openEditor()}><Plus size={13} /> 新建</button>
      </div>
      {notice && <div className="mb-2 rounded-lg bg-green-bg px-3 py-2 text-[11.5px] text-green">{notice}</div>}
      {error && <pre className="mb-2 whitespace-pre-wrap rounded-lg bg-red-bg p-2 text-[11.5px] text-red">{error}</pre>}
      {visible.length === 0 && <p className={HINT}>没有匹配的专家。可清空搜索，或新建一个专属专家。</p>}
      {groups.map((group) => (
        <section key={group.domain} className="mb-4">
          <div className="mb-2 flex items-baseline gap-2 px-1">
            <h3 className="m-0 text-[11.5px] font-semibold tracking-wide text-fg-muted">{group.label}</h3>
            <span className="text-[10.5px] text-fg-faint">{group.experts.length}</span>
            <span className="ml-auto hidden truncate text-[10.5px] text-fg-faint sm:block">{EXPERT_DOMAIN_META[group.domain].description}</span>
          </div>
          {group.experts.map((ex) => {
            const pluginLocked = ex.source === "plugin";
            const canDelete = ex.source === "custom";
            return (
              <article key={ex.id} className={`${LIST_CARD} ${ex.enabled ? "" : "opacity-60"}`}>
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className={LC_TITLE}>
                      <span className="truncate">{ex.name}</span>
                      {!ex.enabled && <span className={CHIP_GRAY}>{ex.disabledBy.includes("plugin") ? "插件停用" : "已停用"}</span>}
                      {ex.invocationMode === "auto" && <span className={CHIP_GREEN}>自动路由</span>}
                      {ex.modified && <span className={CHIP_AMBER}>已修改</span>}
                      {pluginLocked && <span className={CHIP_GRAY}>插件</span>}
                      {ex.source === "builtin" && <span className={CHIP_GRAY}>内置</span>}
                    </div>
                    <div className={LC_SUB}>{ex.description || "暂无职责说明"}</div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {ex.skills.slice(0, 6).map((skill) => <span key={skill} className={CHIP_GRAY}>{skill}</span>)}
                      {ex.skills.length === 0 && <span className={LC_META}>{expertCapabilityLabel(ex) || "无系统工具"}</span>}
                    </div>
                    <div className={LC_META}>{ex.id} · {expertCapabilityLabel(ex) || "无系统工具"} · 验收 {ex.verification.length} 项</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button type="button" className={ICON_BTN} title={ex.enabled ? "停用（不删除文件）" : "启用"} disabled={busyId === ex.id} onClick={() => void run(ex.id, () => onSetEnabled(ex.id, !ex.enabled))}>
                      {busyId === ex.id ? <Loader2 size={13} className="animate-spin" /> : <Power size={13} />}
                    </button>
                    <button type="button" className={ICON_BTN} title={pluginLocked ? "插件专家只读，可复制后修改" : "编辑"} onClick={() => pluginLocked ? openEditor(ex, true) : openEditor(ex)}>
                      <Pencil size={13} />
                    </button>
                    <button type="button" className={ICON_BTN} title="复制为自定义专家" onClick={() => void run(ex.id, () => onDuplicate(ex.id), "已创建可编辑副本")}><Copy size={13} /></button>
                    {ex.source === "builtin" && (
                      <button type="button" className={ICON_BTN} title="恢复内置版本" onClick={() => {
                        if (window.confirm(`恢复「${ex.name}」的内置版本？当前文件修改会被覆盖。`)) {
                          void run(ex.id, () => onResetBuiltin(ex.id), "已恢复内置版本");
                        }
                      }}><RotateCcw size={13} /></button>
                    )}
                    {canDelete && (
                      <button type="button" className={ICON_BTN} title="删除自定义专家" onClick={() => {
                        if (window.confirm(`删除「${ex.name}」？已有任务记录不受影响，但机器人需要重新选择专家。`)) {
                          void run(ex.id, () => onDelete(ex.id), "已删除专家");
                        }
                      }}><Trash2 size={13} /></button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </section>
      ))}
      <p className={HINT_SMALL}>
        配置以 experts/*.md 热加载；停用只影响后续路由与新任务，不删除文件。复制内置或插件专家后可自由修改，导入重复 ID 会自动添加 -imported 后缀。
      </p>
    </ModalShell>
  );
}

export function ModelsPanel({ models, taskModels, onAddPersonal, onLoadRemoteModels, onToggle, onClose, onRefresh }: PanelProps & {
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  onAddPersonal: (input: AddPersonalModelInput) => Promise<void>;
  onLoadRemoteModels: (input: Pick<AddPersonalModelInput, "providerType" | "baseUrl" | "apiKey">) => Promise<string[]>;
  onToggle: (id: string, enabled: boolean) => Promise<void>;
}) {
  const [adding, setAdding] = React.useState(false);
  const [showLocalScanner, setShowLocalScanner] = React.useState(true);
  const [draft, setDraft] = React.useState<AddPersonalModelInput>({
    providerType: "openai-compatible", baseUrl: PERSONAL_PROVIDERS["openai-compatible"].url,
    displayName: "", actualModelName: "", apiKey: "", vision: false
  });
  const [remoteModels, setRemoteModels] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);
  /** 正在编辑的自建模型（列表里的「编辑」按钮） */
  const [editing, setEditing] = React.useState<{ logicalModelId: string; taskModel?: TaskModelOption } | null>(null);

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
        <section className="mb-4 rounded-xl border border-line bg-surface/30 p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="m-0 text-[13px] font-semibold text-fg">本机 AI 编辑器与模型识别</h3>
            <button type="button" className={BTN} onClick={() => setShowLocalScanner((v) => !v)}>
              {showLocalScanner ? "收起" : "展开扫描"}
            </button>
          </div>
          {showLocalScanner && (
            <LocalAppsImportPanel
              compact
              onChanged={onRefresh}
              onConfigureByok={({ modelId, displayName }) => {
                setAdding(true);
                setDraft((prev) => ({ ...prev, actualModelName: modelId, displayName }));
                setError(null);
                setSuccess(null);
              }}
            />
          )}
        </section>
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
                    <select className={INPUT} value={personalPresetOf(draft.providerType, draft.baseUrl)} onChange={(e) => {
                      const preset = PERSONAL_PROVIDERS[e.target.value as PersonalProviderPresetId];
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
            {taskModels.filter((model) => model.source === source).map((model) => {
              const personal = isPersonalModelId(model.logicalModelId);
              const meta = model.unavailableReason ?? taskModelSummary(model);
              return (
                <div className="flex items-center justify-between gap-2.5 border-t border-line py-2.5" key={model.id}>
                  <div className="min-w-0 break-words">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ModelBrandIcon brand={taskModelBrand(model)} size={14} />
                      <strong className="font-code text-[13px] text-fg">{taskModelName(model)}</strong>
                      {model.priceTier && <span className={CHIP_GRAY}>{PRICE_TIER_LABEL[model.priceTier]}</span>}
                      {isPendingModel(model) && <span className={CHIP_AMBER}>待激活</span>}
                    </div>
                    {meta && <div className="text-[11px] text-fg-faint">{meta}</div>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {personal && (
                      <button type="button" className={BTN} disabled={busy !== null}
                        aria-label={`编辑 ${taskModelName(model)}`}
                        onClick={() => { setEditing({ logicalModelId: model.logicalModelId!, taskModel: model }); setError(null); setSuccess(null); }}>
                        <Pencil size={12} /> 编辑
                      </button>
                    )}
                    {!isPendingModel(model) && (
                      <button type="button" className={BTN} disabled={busy !== null} onClick={() => void toggle(model)}
                        aria-label={`${model.enabled ? "停用" : "启用"} ${taskModelName(model)}`}>
                        {model.enabled ? "停用" : "启用"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            {!taskModels.some((model) => model.source === source) && (source !== "byok" || !adding) && (
              <p className="m-0 mt-2 text-xs text-fg-muted">
                {source === "official"
                  ? "当前引擎没有内置官方模型目录。"
                  : source === "local"
                    ? "尚未从本机 AI 编辑器或本地服务导入模型，可在上方扫描结果中一键导入。"
                    : "添加自己的 API Key 即可在任务中选择。"}
              </p>
            )}
          </section>
        ))}
        {editing && (
          <PersonalModelEditorModal
            logicalModelId={editing.logicalModelId}
            taskModel={editing.taskModel}
            onClose={() => setEditing(null)}
            onSaved={(input) => setSuccess(`${input.displayName} 已更新。`)}
          />
        )}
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
                  {b.name}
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
              {m.scope === "global" ? "全局" : m.scope === "bot" ? (bots.find((b) => b.id === m.botId)?.name ?? "机器人") : baseName(m.projectPath ?? "")}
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


