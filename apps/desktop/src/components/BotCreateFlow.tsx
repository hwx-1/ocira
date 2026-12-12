import React from "react";
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Cpu,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  Webhook,
  Wrench,
  Zap
} from "lucide-react";
import type {
  BotPackageBundle,
  BotTemplate,
  BotTemplateCategory,
  CreateBotInput,
  ExpertConfig,
  ImportBotBundleInput,
  LocalAgentInfo,
  LocalDiscoveredModel,
  LocalScanResult,
  LogicalModel
} from "@myagent/protocol-sdk";
import type { ProjectInfo } from "../lib/workspace-types";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { BotAvatar, BotAvatarPicker, normalizeBotAvatarId } from "./BotAvatar";

const INPUT =
  "w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-fg outline-none focus:border-amber-border disabled:opacity-50";
const BTN =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] font-medium text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";
const PRIMARY =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const LABEL = "mb-1 block text-[11px] font-medium text-fg-muted";

const ACCENT_COLORS = [
  "#3b82f6",
  "#8b5cf6",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#ec4899",
  "#06b6d4",
  "#f97316"
];

const CATEGORIES: Array<{ id: "all" | BotTemplateCategory; zh: string; en: string }> = [
  { id: "all", zh: "全部", en: "All" },
  { id: "coding", zh: "编程开发", en: "Coding" },
  { id: "releases", zh: "发布与 CI", en: "Releases & CI" },
  { id: "support", zh: "支持与分诊", en: "Support" },
  { id: "planning", zh: "规划与文档", en: "Planning & docs" },
  { id: "ops", zh: "运维治理", en: "Ops" },
  { id: "personal", zh: "个人效率", en: "Personal" }
];

export interface BotCreateFlowProps {
  templates: BotTemplate[];
  loadingTemplates: boolean;
  initialMode?: "templates" | "blank" | "import";
  experts: ExpertConfig[];
  models: LogicalModel[];
  projects: ProjectInfo[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (input: CreateBotInput, options: { startFirstRun: boolean }) => Promise<void> | void;
  onImport: (input: ImportBotBundleInput, options: { startFirstRun: boolean }) => Promise<void> | void;
}

export function BotCreateFlow({
  templates,
  loadingTemplates,
  initialMode = "templates",
  experts,
  models,
  projects,
  busy,
  onCancel,
  onSubmit,
  onImport
}: BotCreateFlowProps) {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const [step, setStep] = React.useState<"templates" | "customize" | "import">(
    initialMode === "blank" ? "customize" : initialMode === "import" ? "import" : "templates"
  );
  const [selectedTemplate, setSelectedTemplate] = React.useState<BotTemplate | null>(null);
  const [seedName, setSeedName] = React.useState("");

  if (step === "templates") {
    return (
      <BotTemplatesBrowser
        templates={templates}
        loading={loadingTemplates}
        isEn={isEn}
        onCancel={onCancel}
        onImportMode={() => setStep("import")}
        onBlank={(queryName) => {
          setSelectedTemplate(null);
          setSeedName(queryName ?? "");
          setStep("customize");
        }}
        onUseTemplate={(tpl) => {
          setSelectedTemplate(tpl);
          setSeedName("");
          setStep("customize");
        }}
      />
    );
  }

  if (step === "import") {
    return (
      <BotImportStudio
        projects={projects}
        busy={busy}
        isEn={isEn}
        onBackToTemplates={() => setStep("templates")}
        onCancel={onCancel}
        onImport={onImport}
      />
    );
  }

  return (
    <BotCreateStudio
      template={selectedTemplate}
      seedName={seedName}
      experts={experts}
      models={models}
      projects={projects}
      busy={busy}
      isEn={isEn}
      onBackToTemplates={() => setStep("templates")}
      onCancel={onCancel}
      onSubmit={onSubmit}
    />
  );
}

function BotTemplatesBrowser({
  templates,
  loading,
  isEn,
  onCancel,
  onImportMode,
  onBlank,
  onUseTemplate
}: {
  templates: BotTemplate[];
  loading: boolean;
  isEn: boolean;
  onCancel: () => void;
  onImportMode: () => void;
  onBlank: (seedName?: string) => void;
  onUseTemplate: (template: BotTemplate) => void;
}) {
  const [query, setQuery] = React.useState("");
  const [category, setCategory] = React.useState<"all" | BotTemplateCategory>("all");
  const [previewId, setPreviewId] = React.useState<string | null>(null);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((item) => {
      if (category !== "all" && item.category !== category) return false;
      if (!q) return true;
      return [
        item.name,
        item.line,
        item.watches,
        item.does,
        item.reports,
        ...item.skills.map((s) => `${s.id} ${s.name}`)
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [templates, category, query]);

  const active = filtered.find((t) => t.id === previewId) ?? filtered[0] ?? null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-fg">
            {isEn ? "Choose a Bot template" : "从场景模板创建 Bot"}
          </h3>
          <p className="mt-0.5 text-[11.5px] text-fg-muted">
            {isEn
              ? "Each template bundles skills, structured SOUL, and paused automation drafts. You confirm the scope in its first chat."
              : "每个模板自带专属技能、结构化 SOUL 与默认暂停的自动化草稿；创建后直接进入对话确认范围。"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className={BTN} onClick={onImportMode}>
            <Upload size={13} />
            {isEn ? "Import bundle" : "导入配置包"}
          </button>
          <button type="button" className={BTN} onClick={() => onBlank()}>
            <Sparkles size={13} />
            {isEn ? "Blank Bot" : "从空白开始"}
          </button>
          <button type="button" className={BTN} onClick={onCancel}>
            {isEn ? "Cancel" : "取消"}
          </button>
        </div>
      </div>

      {/* 搜索与分类 */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint" />
          <input
            className={`${INPUT} pl-8`}
            placeholder={isEn ? "Search templates (e.g. PR, CI, security, docs)…" : "搜索模板（如 PR、CI、安全、文档、简报）…"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap gap-1">
          {CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCategory(cat.id)}
              className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                category === cat.id
                  ? "bg-accent text-accent-contrast"
                  : "border border-line bg-surface text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              {isEn ? cat.en : cat.zh}
            </button>
          ))}
        </div>
      </div>

      {loading && templates.length === 0 ? (
        <div className="rounded-xl border border-line bg-surface py-12 text-center text-xs text-fg-muted">
          {isEn ? "Loading templates…" : "正在加载模板库…"}
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-line bg-surface px-6 py-10 text-center">
          <p className="text-xs font-medium text-fg">
            {isEn ? `No templates match “${query}”` : `没有匹配「${query}」的模板`}
          </p>
          <p className="mt-1 text-[11.5px] text-fg-muted">
            {isEn
              ? "Start a blank Bot and tell it what it is for in its first chat."
              : "可以直接创建一个空白 Bot，并在首次对话里告诉它要做什么。"}
          </p>
          <div className="mt-3 flex justify-center gap-2">
            <button type="button" className={PRIMARY} onClick={() => onBlank(query.trim())}>
              <Sparkles size={13} />
              {isEn ? `Blank Bot for “${query.trim()}”` : `为「${query.trim()}」创建空白 Bot`}
            </button>
            <button
              type="button"
              className={BTN}
              onClick={() => {
                setQuery("");
                setCategory("all");
              }}
            >
              {isEn ? "Clear search" : "清空筛选"}
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-[minmax(0,1fr)_340px]">
          {/* 左侧模板卡片网格 */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 content-start">
            {filtered.map((tpl) => {
              const selected = active?.id === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => setPreviewId(tpl.id)}
                  onDoubleClick={() => onUseTemplate(tpl)}
                  className={`group relative flex flex-col overflow-hidden rounded-xl border p-3 text-left transition-all ${
                    selected
                      ? "border-accent bg-surface ring-1 ring-accent/30"
                      : "border-line bg-surface hover:border-line-strong hover:bg-hover/40"
                  }`}
                >
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 top-0 h-1 opacity-75"
                    style={{ background: tpl.accentColor }}
                  />
                  <div className="flex items-start gap-2.5 pt-0.5">
                    <BotAvatar avatar={tpl.avatar} accentColor={tpl.accentColor} size="lg" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold text-fg">{tpl.name}</div>
                      <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-relaxed text-fg-muted">
                        {tpl.line}
                      </p>
                    </div>
                  </div>
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-faint">
                    {tpl.skills.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-fg-muted">
                        <BookOpen size={10} /> {tpl.skills.length} {isEn ? "skill" : "项技能"}
                      </span>
                    )}
                    {tpl.schedules.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-fg-muted">
                        <Clock3 size={10} /> {tpl.schedules[0].when}
                      </span>
                    )}
                    {tpl.events.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-fg-muted">
                        <Webhook size={10} /> {tpl.events.length} {isEn ? "event" : "个事件"}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* 右侧详情预览（仿 Orca 模板详情页：Watches/Does/Reports + First chat + Example + Comes with） */}
          {active && (
            <div className="relative flex flex-col overflow-hidden rounded-xl border border-line bg-surface">
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-0 h-20"
                style={{
                  background: `linear-gradient(180deg, ${active.accentColor}24, transparent)`
                }}
              />
              <div className="relative flex flex-1 flex-col gap-3.5 p-4">
                <div className="flex items-center gap-3">
                  <BotAvatar avatar={active.avatar} accentColor={active.accentColor} size="xl" />
                  <div className="min-w-0">
                    <h4 className="truncate text-sm font-semibold text-fg">{active.name}</h4>
                    <p className="text-[11px] text-fg-muted">
                      {isEn ? "Official template" : "官方场景模板"}
                    </p>
                  </div>
                </div>

                {/* Watches / Does / Reports */}
                <dl className="space-y-1.5 rounded-lg border border-line bg-subtle/40 p-2.5 text-[11.5px]">
                  <div className="flex gap-2">
                    <dt className="w-12 shrink-0 font-medium text-fg-faint">{isEn ? "Watches" : "关注"}</dt>
                    <dd className="text-fg">{active.watches}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-12 shrink-0 font-medium text-fg-faint">{isEn ? "Does" : "执行"}</dt>
                    <dd className="text-fg">{active.does}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-12 shrink-0 font-medium text-fg-faint">{isEn ? "Reports" : "汇报"}</dt>
                    <dd className="text-fg">{active.reports}</dd>
                  </div>
                </dl>

                {/* 首次对话做什么 */}
                <div>
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                    <MessageSquare size={12} />
                    {isEn ? "What it does first" : "首次对话会做什么"}
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-fg-muted">{active.firstChat}</p>
                </div>

                {/* 真实输出示例 */}
                {active.example.length > 0 && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-medium text-fg-muted">
                      {isEn ? "Example output" : "真实输出示例"}
                    </div>
                    <div className="space-y-1.5 rounded-lg border border-line bg-subtle/60 p-2.5 text-[11.5px] leading-relaxed text-fg">
                      {active.example.map((line, idx) => (
                        <div key={idx} className="flex items-start gap-1.5">
                          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: active.accentColor }} />
                          <span>{line}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* 随模板附带 */}
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-fg-muted">
                    {isEn ? "Comes with" : "随模板附带"}
                  </div>
                  <div className="space-y-1 text-[11px]">
                    {active.skills.map((skill) => (
                      <div key={skill.id} className="flex items-center justify-between gap-2 rounded-md bg-subtle/50 px-2 py-1">
                        <span className="flex items-center gap-1.5 truncate text-fg">
                          <BookOpen size={11} className="shrink-0 text-fg-faint" />
                          <span className="truncate">{skill.name}</span>
                        </span>
                        <span className="shrink-0 text-[10px] text-fg-faint">SKILL.md</span>
                      </div>
                    ))}
                    {active.schedules.map((sched) => (
                      <div key={sched.id} className="flex items-center justify-between gap-2 rounded-md bg-subtle/50 px-2 py-1">
                        <span className="flex items-center gap-1.5 truncate text-fg">
                          <Clock3 size={11} className="shrink-0 text-fg-faint" />
                          <span className="truncate">{sched.name} · {sched.when}</span>
                        </span>
                        <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-muted">
                          {isEn ? "Paused" : "默认暂停"}
                        </span>
                      </div>
                    ))}
                    {active.events.map((ev) => (
                      <div key={ev.id} className="flex items-center justify-between gap-2 rounded-md bg-subtle/50 px-2 py-1">
                        <span className="flex items-center gap-1.5 truncate text-fg">
                          <Zap size={11} className="shrink-0 text-fg-faint" />
                          <span className="truncate">{ev.name}</span>
                        </span>
                        <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-muted">
                          {isEn ? "First chat" : "可选草稿"}
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="mt-1.5 text-[10.5px] text-fg-faint">
                    {isEn
                      ? "Schedules start paused so nothing runs before you pick a project."
                      : "定时与事件草稿默认暂停，不会在确认范围前擅自执行。"}
                  </p>
                </div>

                <div className="mt-auto pt-1">
                  <button
                    type="button"
                    className={`${PRIMARY} w-full`}
                    onClick={() => onUseTemplate(active)}
                  >
                    {isEn ? `Use ${active.name}` : `使用「${active.name}」`}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BotCreateStudio({
  template,
  seedName,
  experts,
  models,
  projects,
  busy,
  isEn,
  onBackToTemplates,
  onCancel,
  onSubmit
}: {
  template: BotTemplate | null;
  seedName: string;
  experts: ExpertConfig[];
  models: LogicalModel[];
  projects: ProjectInfo[];
  busy: boolean;
  isEn: boolean;
  onBackToTemplates: () => void;
  onCancel: () => void;
  onSubmit: (input: CreateBotInput, options: { startFirstRun: boolean }) => Promise<void> | void;
}) {
  const defaultExpertId =
    (template && experts.some((e) => e.id === template.expertId) ? template.expertId : null) ??
    experts[0]?.id ??
    "expert-general-assistant";

  const [name, setName] = React.useState(template?.name ?? seedName);
  const [avatar, setAvatar] = React.useState(normalizeBotAvatarId(template?.avatar));
  const [accentColor, setAccentColor] = React.useState(template?.accentColor ?? ACCENT_COLORS[0]);
  const [persona, setPersona] = React.useState(template?.line ?? "");
  const [watches, setWatches] = React.useState(template?.watches ?? "");
  const [does, setDoes] = React.useState(template?.does ?? "");
  const [reports, setReports] = React.useState(template?.reports ?? "");
  const [keptSkills, setKeptSkills] = React.useState<Set<string>>(
    () => new Set(template?.skills.map((s) => s.id) ?? [])
  );
  const [createSchedules, setCreateSchedules] = React.useState(Boolean(template?.schedules.length));
  const [createEvents, setCreateEvents] = React.useState(false);

  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [expertId, setExpertId] = React.useState(defaultExpertId);
  const [preferredModelId, setPreferredModelId] = React.useState("");
  const [projectPath, setProjectPath] = React.useState("");
  const [approvalMode, setApprovalMode] = React.useState<"manual" | "policy">("manual");
  const [startFirstRun, setStartFirstRun] = React.useState(true);

  // 本机 AI 编辑器 / CLI 与可用模型探测（复用 local.scanAgents）
  const [localScan, setLocalScan] = React.useState<LocalScanResult | null>(null);
  const [scanningLocal, setScanningLocal] = React.useState(false);
  const [selectedLocalKind, setSelectedLocalKind] = React.useState<string | null>(null);
  const [pendingLocalImport, setPendingLocalImport] = React.useState<{
    agent: LocalAgentInfo;
    model?: LocalDiscoveredModel;
    logicalModelId: string;
    displayName: string;
    imported: boolean;
  } | null>(null);
  const [localImportError, setLocalImportError] = React.useState<string | null>(null);
  const [importingLocal, setImportingLocal] = React.useState(false);

  const scanLocal = React.useCallback(async () => {
    setScanningLocal(true);
    try {
      const res = await daemonRpc.request<LocalScanResult>("local.scanAgents", {});
      setLocalScan(res);
      setSelectedLocalKind((prev) => {
        if (prev && res.agents.some((a) => a.kind === prev && a.installed)) return prev;
        const firstImportable = res.agents.find((a) => a.installed && a.importMode !== "detect-only");
        return firstImportable?.kind ?? res.agents.find((a) => a.installed)?.kind ?? null;
      });
    } catch {
      // 扫描失败不阻断正常创建
    } finally {
      setScanningLocal(false);
    }
  }, []);

  React.useEffect(() => {
    void scanLocal();
  }, [scanLocal]);

  const installedLocalAgents = React.useMemo(
    () => (localScan?.agents ?? []).filter((a) => a.installed),
    [localScan]
  );
  const activeLocalAgent = React.useMemo(
    () => installedLocalAgents.find((a) => a.kind === selectedLocalKind) ?? null,
    [installedLocalAgents, selectedLocalKind]
  );

  const pickLocalModel = (agent: LocalAgentInfo, model?: LocalDiscoveredModel) => {
    if (agent.importMode === "detect-only" && !model?.baseUrl) return;
    const shortApp = agent.label.split("（")[0].trim();
    const modelId = model?.id ?? agent.defaultModel ?? "default";
    const logicalModelId = model?.logicalModelId ?? agent.logicalModelId ?? `local-${agent.kind}`;
    const displayName =
      model?.label && model.label !== model.id
        ? `${shortApp} · ${model.label}`
        : modelId === "default"
          ? `${shortApp}（本机默认）`
          : `${shortApp} · ${modelId}`;
    const imported = Boolean(model ? model.imported : (agent.importedEndpointIds?.length ?? 0) > 0);
    setLocalImportError(null);
    setPendingLocalImport({ agent, model, logicalModelId, displayName, imported });
    setPreferredModelId(logicalModelId);
  };

  const toggleSkill = (id: string) => {
    setKeptSkills((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !expertId || busy || importingLocal) return;
    setLocalImportError(null);
    let finalModelId = preferredModelId || undefined;
    if (pendingLocalImport && !pendingLocalImport.imported) {
      setImportingLocal(true);
      try {
        const { agent, model, displayName, logicalModelId } = pendingLocalImport;
        const mode = model?.baseUrl || agent.importMode === "openai-local" ? "openai-local" : "local-cli";
        await daemonRpc.request("local.importAgent", {
          kind: agent.kind,
          importMode: mode,
          binPath: agent.binPath,
          baseUrl: model?.baseUrl || agent.baseUrl,
          model: model?.id ?? agent.defaultModel ?? "default",
          displayName
        });
        finalModelId = logicalModelId;
      } catch (err) {
        setLocalImportError(err instanceof Error ? err.message : String(err));
        setImportingLocal(false);
        return;
      } finally {
        setImportingLocal(false);
      }
    }
    await onSubmit(
      {
        name: name.trim(),
        avatar,
        accentColor,
        expertId,
        persona: persona.trim(),
        preferredModelId: finalModelId,
        projectPath: projectPath || null,
        approvalMode,
        templateId: template?.id ?? null,
        watches: watches.trim() || undefined,
        does: does.trim() || undefined,
        reports: reports.trim() || undefined,
        keepSkills: template ? [...keptSkills] : undefined,
        createSchedules: template ? createSchedules : undefined,
        createEvents: template ? createEvents : undefined
      },
      { startFirstRun }
    );
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="relative overflow-hidden rounded-xl border border-line bg-surface"
    >
      {/* Orca 风格顶部柔光主题色带 */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-20"
        style={{
          background: `linear-gradient(180deg, ${accentColor}26, transparent)`
        }}
      />

      <div className="relative space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button type="button" className={BTN} onClick={onBackToTemplates} disabled={busy}>
              <ArrowLeft size={13} />
              {isEn ? "Templates" : "返回模板库"}
            </button>
            <h3 className="text-sm font-semibold text-fg">
              {template
                ? isEn
                  ? `New Bot · ${template.name}`
                  : `新建 Bot · ${template.name}`
                : isEn
                  ? "New blank Bot"
                  : "新建空白 Bot"}
            </h3>
          </div>
          <button type="button" className={BTN} onClick={onCancel} disabled={busy}>
            {isEn ? "Cancel" : "取消"}
          </button>
        </div>

        {/* 头像、色带与名称 */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          <BotAvatar avatar={avatar} accentColor={accentColor} size="xl" className="shadow-xs" />
          <div className="min-w-0 flex-1 space-y-2.5">
            <div>
              <label className={LABEL}>{isEn ? "Name" : "名称"}</label>
              <input
                className={INPUT}
                autoFocus
                required
                maxLength={40}
                placeholder={isEn ? "e.g. PR Reviewer, CI Triage" : "如：代码审查员、CI 失败调查员"}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <BotAvatarPicker value={avatar} onChange={setAvatar} accentColor={accentColor} />
              <span className="h-4 w-px bg-line" />
              <div className="flex flex-wrap items-center gap-1.5">
                {ACCENT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    aria-label={color}
                    onClick={() => setAccentColor(color)}
                    className={`flex h-5 w-5 items-center justify-center rounded-full border transition-transform ${
                      accentColor === color ? "scale-110 border-fg" : "border-transparent opacity-75 hover:opacity-100"
                    }`}
                    style={{ background: color }}
                  >
                    {accentColor === color && <Check size={10} className="text-white" />}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* 身份说明 / 模板三段职责 */}
        {template ? (
          <div className="space-y-2.5 rounded-xl border border-line bg-subtle/40 p-3.5">
            <div className="text-[11px] font-semibold text-fg-muted">
              {isEn ? "Identity (written to SOUL.md)" : "职责画像（将写入初始 SOUL.md，后续可随时在对话中调整）"}
            </div>
            <div className="grid grid-cols-1 gap-2.5">
              <div>
                <label className={LABEL}>{isEn ? "Watches" : "关注范围 (Watches)"}</label>
                <input className={INPUT} value={watches} onChange={(e) => setWatches(e.target.value)} />
              </div>
              <div>
                <label className={LABEL}>{isEn ? "Does" : "核心职责 (Does)"}</label>
                <input className={INPUT} value={does} onChange={(e) => setDoes(e.target.value)} />
              </div>
              <div>
                <label className={LABEL}>{isEn ? "Reports" : "汇报方式 (Reports)"}</label>
                <input className={INPUT} value={reports} onChange={(e) => setReports(e.target.value)} />
              </div>
            </div>
          </div>
        ) : (
          <div>
            <label className={LABEL}>
              {isEn ? "Identity — who it is and what it does" : "一句话说明它是谁、负责做什么（写入初始 SOUL.md）"}
            </label>
            <textarea
              className={INPUT}
              rows={3}
              maxLength={2000}
              placeholder={
                isEn
                  ? "e.g. Investigate CI failures, report root cause and reproduction commands first; wait for approval before editing code."
                  : "例如：只负责调查 CI 失败原因，先给结论和复现命令；修改代码前必须等待人工审批。"
              }
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
            />
          </div>
        )}

        {/* 模板随附资产胶囊（可勾选保留） */}
        {template && (template.skills.length > 0 || template.schedules.length > 0 || template.events.length > 0) && (
          <div className="space-y-2 rounded-xl border border-line bg-subtle/30 p-3.5">
            <div className="text-[11px] font-semibold text-fg-muted">
              {isEn ? "Included with template" : "随模板装配的能力"}
            </div>
            <div className="flex flex-wrap gap-2">
              {template.skills.map((skill) => {
                const checked = keptSkills.has(skill.id);
                return (
                  <button
                    key={skill.id}
                    type="button"
                    onClick={() => toggleSkill(skill.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors ${
                      checked
                        ? "border-accent/50 bg-accent/10 text-fg"
                        : "border-line bg-surface text-fg-faint line-through"
                    }`}
                    title={skill.line}
                  >
                    <BookOpen size={12} />
                    <span>{skill.name}</span>
                    {checked && <Check size={11} />}
                  </button>
                );
              })}

              {template.schedules.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCreateSchedules((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors ${
                    createSchedules
                      ? "border-accent/50 bg-accent/10 text-fg"
                      : "border-line bg-surface text-fg-faint"
                  }`}
                >
                  <Clock3 size={12} />
                  <span>
                    {isEn
                      ? `${template.schedules.length} schedule draft (paused)`
                      : `预置 ${template.schedules.length} 个定时任务（默认暂停）`}
                  </span>
                  {createSchedules && <Check size={11} />}
                </button>
              )}

              {template.events.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCreateEvents((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors ${
                    createEvents
                      ? "border-accent/50 bg-accent/10 text-fg"
                      : "border-line bg-surface text-fg-faint"
                  }`}
                >
                  <Webhook size={12} />
                  <span>
                    {isEn
                      ? `${template.events.length} webhook draft (paused)`
                      : `预置 ${template.events.length} 个 Webhook 草稿（默认暂停）`}
                  </span>
                  {createEvents && <Check size={11} />}
                </button>
              )}
            </div>
          </div>
        )}

        {/* 本机 AI 编辑器 / CLI 与可用模型直选（Orca 式自动探测） */}
        <div className="space-y-2.5 rounded-xl border border-line bg-subtle/30 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-fg-muted">
              <Cpu size={12} />
              <span>{isEn ? "AI engine & model" : "驱动引擎与模型（自动探测本机 AI 软件）"}</span>
              {installedLocalAgents.length > 0 && (
                <span className="rounded-full bg-active px-1.5 py-0.5 text-[10px] font-normal text-fg-muted">
                  {isEn
                    ? `${installedLocalAgents.length} detected`
                    : `已识别 ${installedLocalAgents.length} 个本机工具`}
                </span>
              )}
            </div>
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
              onClick={() => void scanLocal()}
              disabled={scanningLocal}
            >
              <RefreshCw size={11} className={scanningLocal ? "animate-spin" : ""} />
              <span>{scanningLocal ? (isEn ? "Scanning…" : "扫描中…") : isEn ? "Rescan" : "重新探测"}</span>
            </button>
          </div>

          {installedLocalAgents.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                {installedLocalAgents.map((agent) => {
                  const shortName = agent.label.split("（")[0].trim();
                  const isSelected = activeLocalAgent?.kind === agent.kind;
                  const authed = agent.authStatus === "logged_in" || agent.authStatus === "api_key";
                  return (
                    <button
                      key={agent.kind}
                      type="button"
                      onClick={() => setSelectedLocalKind(agent.kind)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                        isSelected
                          ? "border-accent bg-accent/10 text-fg font-medium"
                          : "border-line bg-surface text-fg-muted hover:bg-hover hover:text-fg"
                      }`}
                      title={agent.binPath || agent.appPath || agent.label}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          authed ? "bg-green" : agent.importMode === "detect-only" ? "bg-fg-faint/60" : "bg-amber"
                        }`}
                      />
                      <span>{shortName}</span>
                      {agent.version && <span className="text-[10px] text-fg-faint">v{agent.version.replace(/^v/i, "")}</span>}
                    </button>
                  );
                })}
              </div>

              {activeLocalAgent && (
                <div className="rounded-lg border border-line bg-surface/80 p-2.5">
                  {activeLocalAgent.importMode === "detect-only" ? (
                    <p className="text-[11px] leading-5 text-fg-muted">
                      {activeLocalAgent.importHint ||
                        (isEn
                          ? "Detected desktop editor. Select a CLI engine (e.g. Claude Code / Codex / Ollama) or a configured model below."
                          : "已检测到该桌面编辑器。如需直接驱动 Bot 执行，请选择本机 CLI 引擎（如 Claude Code / Codex / Ollama）或下方模型池通道。")}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[10.5px] text-fg-faint">
                        <span>
                          {activeLocalAgent.importHint ||
                            (isEn ? "Pick a model to bind directly (auto-imports if needed)" : "点选即可绑定给此 Bot（未导入的模型会在创建时自动接入）")}
                        </span>
                        {(activeLocalAgent.authStatus === "logged_in" || activeLocalAgent.authStatus === "api_key") && (
                          <span className="text-green">
                            {activeLocalAgent.authStatus === "logged_in"
                              ? isEn
                                ? "Signed in"
                                : "已登录"
                              : "API Key"}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {activeLocalAgent.models && activeLocalAgent.models.length > 0 ? (
                          activeLocalAgent.models.slice(0, 10).map((m) => {
                            const active = preferredModelId === m.logicalModelId;
                            return (
                              <button
                                key={`${activeLocalAgent.kind}-${m.id}`}
                                type="button"
                                onClick={() => pickLocalModel(activeLocalAgent, m)}
                                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                                  active
                                    ? "border-accent bg-accent text-accent-contrast font-medium"
                                    : "border-line bg-subtle/50 text-fg-muted hover:border-line-strong hover:text-fg"
                                }`}
                              >
                                <span>{m.label || m.id}</span>
                                {m.imported && !active && (
                                  <span className="text-[9.5px] text-green">✓</span>
                                )}
                              </button>
                            );
                          })
                        ) : (
                          <button
                            type="button"
                            onClick={() => pickLocalModel(activeLocalAgent)}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] transition-colors ${
                              preferredModelId === (activeLocalAgent.logicalModelId ?? `local-${activeLocalAgent.kind}`)
                                ? "border-accent bg-accent text-accent-contrast font-medium"
                                : "border-line bg-subtle/50 text-fg-muted hover:border-line-strong hover:text-fg"
                            }`}
                          >
                            <span>{isEn ? "Use local default" : "使用本机默认模型"}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 模型池下拉选择（兼容云端/官方/已导入模型与自动路由） */}
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
            <select
              className={`${INPUT} flex-1`}
              value={pendingLocalImport && !pendingLocalImport.imported ? "__pending_local__" : preferredModelId}
              onChange={(e) => {
                setPendingLocalImport(null);
                setPreferredModelId(e.target.value);
              }}
            >
              {pendingLocalImport && !pendingLocalImport.imported && (
                <option value="__pending_local__">
                  {pendingLocalImport.displayName}（{isEn ? "auto-import on create" : "创建时自动接入"}）
                </option>
              )}
              <option value="">{isEn ? "Auto routing (model pool default)" : "自动路由（沿用模型池默认）"}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </select>
          </div>
          {localImportError && <p className="text-[11px] text-red">{localImportError}</p>}
        </div>

        {/* 默认项目快捷选择 + 可折叠高级设置 */}
        <div className="space-y-2.5">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label className={LABEL}>{isEn ? "Default project (optional)" : "默认代码项目（可选）"}</label>
              <select
                className={INPUT}
                value={projectPath}
                onChange={(e) => setProjectPath(e.target.value)}
              >
                <option value="">{isEn ? "Decide in first chat" : "稍后在首次对话中指定"}</option>
                {projects.map((p) => (
                  <option key={p.path} value={p.path}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-end">
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[11.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <Wrench size={12} />
                <span>{isEn ? "Advanced (expert, approval)" : "高级选项（专家基座、审批）"}</span>
                {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>
            </div>
          </div>

          {showAdvanced && (
            <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-line bg-subtle/30 p-3 sm:grid-cols-2">
              <div>
                <label className={LABEL}>{isEn ? "Expert base" : "专家基座"}</label>
                <select className={INPUT} value={expertId} onChange={(e) => setExpertId(e.target.value)}>
                  {experts.map((expert) => (
                    <option key={expert.id} value={expert.id}>
                      {expert.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={LABEL}>{isEn ? "Approval mode" : "任务审批策略"}</label>
                <select
                  className={INPUT}
                  value={approvalMode}
                  onChange={(e) => setApprovalMode(e.target.value === "policy" ? "policy" : "manual")}
                >
                  <option value="manual">{isEn ? "Always manual (recommended)" : "始终人工审批（推荐）"}</option>
                  <option value="policy">{isEn ? "Follow global policy" : "沿用全局审批策略"}</option>
                </select>
              </div>
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-fg-muted">
            <input
              type="checkbox"
              checked={startFirstRun}
              onChange={(e) => setStartFirstRun(e.target.checked)}
            />
            <span>
              {isEn
                ? "Open chat immediately and start first-run setup"
                : "创建后立即进入对话，由 Bot 引导完成初始化"}
            </span>
          </label>
          <div className="flex items-center gap-2">
            <button type="button" className={BTN} onClick={onCancel} disabled={busy}>
              {isEn ? "Cancel" : "取消"}
            </button>
            <button type="submit" className={PRIMARY} disabled={busy || importingLocal || !name.trim()}>
              {importingLocal ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              {importingLocal
                ? isEn
                  ? "Connecting local model…"
                  : "正在接入本机模型…"
                : isEn
                  ? "Create Bot"
                  : "创建 Bot"}
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}

function BotImportStudio({
  projects,
  busy,
  isEn,
  onBackToTemplates,
  onCancel,
  onImport
}: {
  projects: ProjectInfo[];
  busy: boolean;
  isEn: boolean;
  onBackToTemplates: () => void;
  onCancel: () => void;
  onImport: (input: ImportBotBundleInput, options: { startFirstRun: boolean }) => Promise<void> | void;
}) {
  const [rawText, setRawText] = React.useState("");
  const [bundle, setBundle] = React.useState<BotPackageBundle | null>(null);
  const [parseError, setParseError] = React.useState<string | null>(null);
  const [name, setName] = React.useState("");
  const [projectPath, setProjectPath] = React.useState("");
  const [startFirstRun, setStartFirstRun] = React.useState(true);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  const tryParse = (text: string) => {
    setRawText(text);
    if (!text.trim()) {
      setBundle(null);
      setParseError(null);
      return;
    }
    try {
      const parsed = JSON.parse(text) as Partial<BotPackageBundle>;
      if (!parsed || parsed.version !== 1 || typeof parsed.name !== "string" || !parsed.name.trim()) {
        throw new Error(isEn ? "Invalid Bot bundle (expected version: 1 and name)." : "不是有效的 Bot 配置包（缺少 version: 1 或名称）");
      }
      const normalized: BotPackageBundle = {
        version: 1,
        exportedAt: typeof parsed.exportedAt === "number" ? parsed.exportedAt : Date.now(),
        name: parsed.name.trim(),
        avatar: normalizeBotAvatarId(parsed.avatar),
        accentColor: parsed.accentColor ?? "#3b82f6",
        expertId: parsed.expertId || "",
        persona: parsed.persona || "",
        approvalMode: "manual",
        soul: parsed.soul || "",
        skills: Array.isArray(parsed.skills) ? parsed.skills : [],
        automations: Array.isArray(parsed.automations) ? parsed.automations : []
      };
      setBundle(normalized);
      setName(normalized.name);
      setParseError(null);
    } catch (err) {
      setBundle(null);
      setParseError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => tryParse(String(reader.result ?? ""));
    reader.readAsText(file, "utf-8");
    e.target.value = "";
  };

  const accent = bundle?.accentColor || "#3b82f6";

  return (
    <div className="relative overflow-hidden rounded-xl border border-line bg-surface">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-20"
        style={{ background: `linear-gradient(180deg, ${accent}22, transparent)` }}
      />
      <div className="relative space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button type="button" className={BTN} onClick={onBackToTemplates} disabled={busy}>
              <ArrowLeft size={13} />
              {isEn ? "Templates" : "返回模板库"}
            </button>
            <h3 className="text-sm font-semibold text-fg">
              {isEn ? "Import Bot bundle" : "导入 Bot 配置包"}
            </h3>
          </div>
          <button type="button" className={BTN} onClick={onCancel} disabled={busy}>
            {isEn ? "Cancel" : "取消"}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={handleFile}
          />
          <button type="button" className={BTN} onClick={() => fileInputRef.current?.click()}>
            <Upload size={13} />
            {isEn ? "Choose .myagent-bot.json file" : "选择 .myagent-bot.json 文件"}
          </button>
          <span className="text-[11px] text-fg-faint">
            {isEn ? "or paste bundle JSON below" : "或直接粘贴配置包 JSON 内容"}
          </span>
        </div>

        <textarea
          className={`${INPUT} min-h-[120px] resize-y font-code text-[11px] leading-relaxed`}
          placeholder={isEn ? 'Paste exported {"version": 1, "name": ...} JSON here' : '在此粘贴导出的 {"version": 1, "name": ...} JSON 内容'}
          value={rawText}
          onChange={(e) => tryParse(e.target.value)}
          spellCheck={false}
        />

        {parseError && (
          <div className="rounded-lg border border-red/25 bg-red-bg px-3 py-2 text-xs text-red">
            {parseError}
          </div>
        )}

        {bundle && (
          <div className="space-y-3 rounded-xl border border-line bg-subtle/40 p-3.5">
            <div className="flex items-center gap-3">
              <BotAvatar avatar={bundle.avatar} accentColor={accent} size="lg" />
              <div className="min-w-0 flex-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label className={LABEL}>{isEn ? "Bot name" : "导入后的名称"}</label>
                  <input className={INPUT} value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div>
                  <label className={LABEL}>{isEn ? "Default project (optional)" : "默认代码项目（可选）"}</label>
                  <select className={INPUT} value={projectPath} onChange={(e) => setProjectPath(e.target.value)}>
                    <option value="">{isEn ? "Choose later" : "稍后选择"}</option>
                    {projects.map((p) => (
                      <option key={p.path} value={p.path}>{p.name}</option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 text-[11px] text-fg-muted">
              <span className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-0.5">
                <BookOpen size={11} /> {bundle.skills.length} {isEn ? "skills" : "项专属技能"}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-0.5">
                <Clock3 size={11} /> {bundle.automations.length} {isEn ? "automations (paused)" : "个自动化（默认暂停）"}
              </span>
            </div>

            {bundle.soul && (
              <div>
                <div className={LABEL}>{isEn ? "SOUL.md preview" : "SOUL.md 预览"}</div>
                <pre className="max-h-36 overflow-auto rounded-lg border border-line bg-surface p-2.5 font-code text-[11px] leading-relaxed whitespace-pre-wrap text-fg-muted">
                  {bundle.soul}
                </pre>
              </div>
            )}

            <div className="flex items-start gap-2 rounded-lg border border-amber-border/50 bg-amber-bg/40 px-3 py-2 text-[11px] leading-5 text-fg-muted">
              <ShieldCheck size={14} className="mt-0.5 shrink-0 text-amber" />
              <span>
                {isEn
                  ? "Safety review: imported automations start paused, manual approval is enforced by default, and no private MEMORY or webhook secrets are included."
                  : "安全审查：所有导入的自动化默认暂停，且默认开启人工审批；配置包不包含原主人的私人记忆与 Webhook 密钥。"}
              </span>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-fg-muted">
            <input
              type="checkbox"
              checked={startFirstRun}
              onChange={(e) => setStartFirstRun(e.target.checked)}
            />
            <span>{isEn ? "Open chat immediately after import" : "导入后立即进入对话"}</span>
          </label>
          <div className="flex items-center gap-2">
            <button type="button" className={BTN} onClick={onCancel} disabled={busy}>
              {isEn ? "Cancel" : "取消"}
            </button>
            <button
              type="button"
              className={PRIMARY}
              disabled={busy || !bundle || !name.trim()}
              onClick={() => {
                if (!bundle || !name.trim()) return;
                void onImport(
                  { bundle, name: name.trim(), projectPath: projectPath || null },
                  { startFirstRun }
                );
              }}
            >
              <Upload size={13} />
              {isEn ? "Import Bot" : "确认导入 Bot"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
