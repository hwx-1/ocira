import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  Check,
  Clock3,
  Folder,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  Webhook,
  X,
  Zap
} from "lucide-react";
import type {
  BotInfo,
  BotPackageBundle,
  BotTemplate,
  BotTemplateCategory,
  CreateBotInput,
  ExpertConfig,
  ImportBotBundleInput,
  LogicalModel,
  TaskModelOption
} from "@myagent/protocol-sdk";
import type { ProjectInfo } from "../lib/workspace-types";
import { useI18n } from "../lib/i18n";
import { botRoleInput, canBindBotExpert, initialBotRole, readBotExpert, selectBotExpert } from "../lib/bot-identity";
import { BotApprovalField, BotExpertField } from "./BotExecutionFields";
import { BotAvatar, BotAvatarPicker, ANIMATED_3D_BOT_AVATARS, normalizeBotAvatarId } from "./BotAvatar";
import {
  BotModelSelector,
  importPendingLocalSelection,
  type PendingLocalSelection,
  type ReasoningEffort
} from "./BotModelSelector";
import { useDialogFocus } from "../lib/dialog-focus";

const BTN =
  "oc-button oc-button--subtle shrink-0 px-3 py-1.5 text-xs";
const PRIMARY =
  "oc-button oc-button--primary shrink-0 px-4 py-1.5 text-[12.5px]";
const INPUT =
  "oc-field w-full px-3 py-2 text-[12.5px] disabled:opacity-50";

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

type AgentProfileMode = { edit?: BotInfo; prefill?: Pick<BotInfo, "name" | "persona">; error?: string };

export interface BotCreateFlowProps {
  agentProfile?: AgentProfileMode;
  templates: BotTemplate[];
  loadingTemplates: boolean;
  initialMode?: "templates" | "blank" | "import";
  experts: ExpertConfig[];
  models: LogicalModel[];
  taskModels?: TaskModelOption[] | null;
  projects: ProjectInfo[];
  /** 用于给新空白 Bot 自动轮换不重复的温暖角色头像 */
  existingBotCount?: number;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (input: CreateBotInput, options: { startFirstRun: boolean }) => Promise<void> | void;
  onImport: (input: ImportBotBundleInput, options: { startFirstRun: boolean }) => Promise<void> | void;
}

export function BotCreateFlow({
  agentProfile,
  templates,
  loadingTemplates,
  initialMode = "blank",
  experts,
  models,
  taskModels,
  projects,
  existingBotCount = 0,
  busy,
  onCancel,
  onSubmit,
  onImport
}: BotCreateFlowProps) {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const [step, setStep] = useState<"templates" | "customize" | "import">(
    initialMode === "blank" ? "customize" : initialMode === "import" ? "import" : "templates"
  );
  const [selectedTemplate, setSelectedTemplate] = useState<BotTemplate | null>(null);
  const [seedName, setSeedName] = useState("");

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
        experts={experts}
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
      agentProfile={agentProfile}
      template={selectedTemplate}
      seedName={seedName}
      experts={experts}
      models={models}
      taskModels={taskModels}
      projects={projects}
      existingBotCount={existingBotCount}
      busy={busy}
      isEn={isEn}
      onOpenTemplates={() => setStep("templates")}
      onOpenImport={() => setStep("import")}
      onCancel={onCancel}
      onSubmit={onSubmit}
    />
  );
}

/** 独立居中弹窗（对齐 Orca 点击侧栏 + → 从空白开始弹出的紧凑「新建 bot」卡片） */
export function BotQuickCreateModal(props: BotCreateFlowProps & { open: boolean }) {
  const { open, ...flowProps } = props;
  const { lang } = useI18n();
  const isWide = flowProps.initialMode === "templates";
  const close = () => { if (!flowProps.busy) flowProps.onCancel(); };
  const dialogRef = useDialogFocus({ onClose: close, enabled: open, initialFocus: "[data-bot-focus], input[type=search]" });
  if (!open) return null;
  return (
    <div
      className="oc-dialog-backdrop fixed inset-0 z-[130] flex items-center justify-center p-4"
      onClick={close}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={flowProps.agentProfile ? (lang === "en" ? "Agent profile" : "智能体配置") : lang === "en" ? "Create a bot" : "创建 Bot"}
        className={`oc-dialog-surface max-h-[calc(100vh-48px)] w-full overflow-y-auto ${
          isWide ? "max-w-[920px] p-5" : "max-w-[540px]"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <BotCreateFlow {...flowProps} />
      </div>
    </div>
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
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<"all" | BotTemplateCategory>("all");
  const [previewId, setPreviewId] = useState<string | null>(null);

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
          <h3 className="text-[15px] font-semibold text-fg">
            {isEn ? "Browse Bot templates" : "浏览场景模板"}
          </h3>
          <p className="mt-0.5 text-[12px] text-fg-muted">
            {isEn
              ? "Pre-configured with skills, SOUL, and paused schedules. Customize in one step."
              : "自带专属技能与结构化职责画像，选用后可随时调整模型与工作范围。"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className={BTN} onClick={onImportMode}>
            <Upload size={13} />
            {isEn ? "Import" : "导入配置包"}
          </button>
          <button type="button" className={PRIMARY} onClick={() => onBlank()}>
            <Plus size={13} />
            {isEn ? "Start blank" : "从空白开始"}
          </button>
          <button
            type="button"
            onClick={onCancel}
            aria-label={isEn ? "Close" : "关闭"}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-faint" />
          <input
            className={`${INPUT} pl-8`}
            placeholder={isEn ? "Search templates (PR, CI, security, docs)…" : "搜索模板（如 PR、CI、安全、文档、简报）…"}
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
              className={`rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                category === cat.id
                  ? "bg-accent text-accent-contrast"
                  : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              {isEn ? cat.en : cat.zh}
            </button>
          ))}
        </div>
      </div>

      {loading && templates.length === 0 ? (
        <div className="rounded-lg bg-subtle/50 py-12 text-center text-xs text-fg-muted">
          {isEn ? "Loading templates…" : "正在加载模板库…"}
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-lg bg-subtle/50 px-6 py-10 text-center">
          <p className="text-xs font-medium text-fg">
            {isEn ? `No templates match “${query}”` : `没有匹配「${query}」的模板`}
          </p>
          <div className="mt-3 flex justify-center gap-2">
            <button type="button" className={PRIMARY} onClick={() => onBlank(query.trim())}>
              <Plus size={13} />
              {isEn ? `Create “${query.trim()}”` : `为「${query.trim()}」创建空白 Bot`}
            </button>
            <button type="button" className={BTN} onClick={() => { setQuery(""); setCategory("all"); }}>
              {isEn ? "Clear" : "清空筛选"}
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-[minmax(0,1fr)_330px]">
          <div className="grid content-start grid-cols-1 gap-2.5 sm:grid-cols-2">
            {filtered.map((tpl) => {
              const selected = active?.id === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => setPreviewId(tpl.id)}
                  onDoubleClick={() => onUseTemplate(tpl)}
                  aria-pressed={selected}
                  className={`group flex flex-col rounded-xl p-3.5 text-left transition-colors ${
                    selected
                      ? "bg-active text-fg"
                      : "bg-subtle/55 hover:bg-hover"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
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

          {active && (
            <div className="relative flex flex-col overflow-hidden rounded-xl bg-subtle/35">
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-0 h-20"
                style={{ background: `linear-gradient(180deg, ${active.accentColor}1c, transparent)` }}
              />
              <div className="relative flex flex-1 flex-col gap-3.5 p-4">
                <div className="flex items-center gap-3">
                  <BotAvatar avatar={active.avatar} accentColor={active.accentColor} size="xl" />
                  <div className="min-w-0">
                    <h4 className="truncate text-sm font-semibold text-fg">{active.name}</h4>
                    <p className="text-[11px] text-fg-muted">{isEn ? "Official template" : "官方场景模板"}</p>
                  </div>
                </div>

                <dl className="space-y-1.5 rounded-xl bg-subtle/50 p-3 text-[11.5px]">
                  <div className="flex gap-2">
                    <dt className="w-11 shrink-0 font-medium text-fg-faint">{isEn ? "Watches" : "关注"}</dt>
                    <dd className="text-fg">{active.watches}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-11 shrink-0 font-medium text-fg-faint">{isEn ? "Does" : "执行"}</dt>
                    <dd className="text-fg">{active.does}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="w-11 shrink-0 font-medium text-fg-faint">{isEn ? "Reports" : "汇报"}</dt>
                    <dd className="text-fg">{active.reports}</dd>
                  </div>
                </dl>

                <div>
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
                    <MessageSquare size={12} />
                    {isEn ? "First chat" : "首次对话"}
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-fg-muted">{active.firstChat}</p>
                </div>

                {active.example.length > 0 && (
                  <div className="space-y-1.5 rounded-xl bg-subtle/60 p-3 text-[11.5px] leading-relaxed text-fg">
                    {active.example.map((line, idx) => (
                      <div key={idx} className="flex items-start gap-1.5">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: active.accentColor }} />
                        <span>{line}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-auto pt-1">
                  <button type="button" className={`${PRIMARY} w-full py-2`} onClick={() => onUseTemplate(active)}>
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
  agentProfile,
  template,
  seedName,
  experts,
  models,
  taskModels,
  projects,
  existingBotCount,
  busy,
  isEn,
  onOpenTemplates,
  onOpenImport,
  onCancel,
  onSubmit
}: {
  agentProfile?: AgentProfileMode;
  template: BotTemplate | null;
  seedName: string;
  experts: ExpertConfig[];
  models: LogicalModel[];
  taskModels?: TaskModelOption[] | null;
  projects: ProjectInfo[];
  existingBotCount: number;
  busy: boolean;
  isEn: boolean;
  onOpenTemplates: () => void;
  onOpenImport: () => void;
  onCancel: () => void;
  onSubmit: (input: CreateBotInput, options: { startFirstRun: boolean }) => Promise<void> | void;
}) {
  const editing = agentProfile?.edit;
  const defaultAvatar = template?.avatar
    ? normalizeBotAvatarId(template.avatar)
    : ANIMATED_3D_BOT_AVATARS[existingBotCount % ANIMATED_3D_BOT_AVATARS.length].id;

  const [name, setName] = useState(editing?.name ?? agentProfile?.prefill?.name ?? template?.name ?? seedName);
  const [avatar, setAvatar] = useState(editing?.avatar ?? defaultAvatar);
  const [accentColor, setAccentColor] = useState(template?.accentColor ?? ACCENT_COLORS[0]);
  const [persona, setPersona] = useState(() => editing?.persona ?? agentProfile?.prefill?.persona ?? initialBotRole(template));
  const [keptSkills, setKeptSkills] = useState<Set<string>>(
    () => new Set(template?.skills.map((s) => s.id) ?? [])
  );
  const [createSchedules, setCreateSchedules] = useState(Boolean(template?.schedules.length));
  const [createEvents, setCreateEvents] = useState(false);

  const [expertId, setExpertId] = useState<string | null>(null);
  const [preferredModelId, setPreferredModelId] = useState(editing?.preferredModelId ?? "");
  const [pendingLocal, setPendingLocal] = useState<PendingLocalSelection | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(editing?.reasoningEffort ?? "default");
  const [projectPath, setProjectPath] = useState("");
  const [approvalMode, setApprovalMode] = useState<"manual" | "policy">("manual");
  const [startFirstRun, setStartFirstRun] = useState(true);

  const [avatarMenuOpen, setAvatarMenuOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [localImportError, setLocalImportError] = useState<string | null>(null);
  const [importingLocal, setImportingLocal] = useState(false);

  const avatarWrapRef = useRef<HTMLDivElement>(null);
  const avatarTriggerRef = useRef<HTMLButtonElement>(null);
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const projectWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (avatarWrapRef.current && !avatarWrapRef.current.contains(target)) setAvatarMenuOpen(false);
      if (projectWrapRef.current && !projectWrapRef.current.contains(target)) setProjectMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const toggleSkill = (id: string) => {
    setKeptSkills((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const validExpert = canBindBotExpert(expertId, experts);
  const validRole = !agentProfile || Boolean(persona.trim());
  const selectedProject = projects.find((p) => p.path === projectPath);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !validRole || !validExpert || busy || importingLocal) return;
    setLocalImportError(null);
    let finalModelId = preferredModelId || undefined;
    if (pendingLocal && !pendingLocal.imported) {
      setImportingLocal(true);
      try {
        finalModelId = await importPendingLocalSelection(pendingLocal);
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
        ...botRoleInput(template, persona),
        preferredModelId: finalModelId,
        reasoningEffort,
        projectPath: projectPath || null,
        approvalMode,
        templateId: template?.id ?? null,
        keepSkills: template ? [...keptSkills] : undefined,
        createSchedules: template ? createSchedules : undefined,
        createEvents: template ? createEvents : undefined
      },
      { startFirstRun: agentProfile ? false : startFirstRun }
    );
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="relative mx-auto w-full max-w-[520px] overflow-visible"
    >
      {/* Orca 风格柔和浅蓝顶部微光 */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-24 rounded-t-2xl"
        style={{
          background: `linear-gradient(180deg, ${accentColor}1c 0%, transparent 100%)`
        }}
      />

      <div className="relative space-y-5 p-6">
        {/* 顶栏 */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {template && (
              <button
                type="button"
                onClick={onOpenTemplates}
                disabled={busy}
                className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
                title={isEn ? "Back to templates" : "返回模板库"}
              >
                <ArrowLeft size={14} />
              </button>
            )}
            <h3 className="text-[14px] font-semibold text-fg">
              {agentProfile
                ? (editing ? (isEn ? "Edit agent" : "编辑智能体") : (isEn ? "New agent" : "新建智能体"))
                : template
                ? isEn ? `New bot · ${template.name}` : `新建 bot · ${template.name}`
                : isEn ? "New bot" : "新建 bot"}
            </h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            aria-label={isEn ? "Close" : "关闭"}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <X size={15} />
          </button>
        </div>

        {/* 头像（可点击弹出编辑）+ 无边框大号名称输入 */}
        <div className="flex items-center gap-3.5">
          <div className="relative" ref={avatarWrapRef} onKeyDown={(event) => {
            if (avatarMenuOpen && event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setAvatarMenuOpen(false);
              avatarTriggerRef.current?.focus();
            }
          }}>
            <button
              type="button"
              ref={avatarTriggerRef}
              aria-expanded={avatarMenuOpen}
              onClick={() => setAvatarMenuOpen((v) => !v)}
              title={isEn ? "Change avatar & theme color" : "更换头像与主题色"}
              className="group relative block rounded-2xl transition-transform hover:scale-[1.03]"
            >
              <BotAvatar avatar={avatar} accentColor={accentColor} size="xl" />
              <span className="absolute -right-1 -bottom-1 flex h-5 w-5 items-center justify-center rounded-full bg-subtle text-fg-muted transition-colors group-hover:text-fg">
                <Pencil size={10} />
              </span>
            </button>

            {avatarMenuOpen && (
              <div className="oc-popover absolute top-[calc(100%+8px)] left-0 z-[200] max-h-[min(510px,66vh)] w-[min(284px,calc(100vw-32px))] overflow-y-auto p-3">
                <div className="mb-2 text-[11px] font-medium text-fg-faint">
                  {isEn ? "Avatar" : "选择头像"}
                </div>
                <BotAvatarPicker
                  value={avatar}
                  onChange={(next) => {
                    setAvatar(next);
                  }}
                  accentColor={accentColor}
                  isEn={isEn}
                />
                <div className="mt-3 border-t border-line pt-2.5">
                  <div className="mb-2 text-[11px] font-medium text-fg-faint">
                    {isEn ? "Accent wash" : "主题微光色"}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {ACCENT_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        aria-label={color}
                        onClick={() => setAccentColor(color)}
                        className={`flex h-5 w-5 items-center justify-center rounded-full transition-transform ${
                          accentColor === color ? "scale-110 ring-2 ring-fg/30 ring-offset-1 ring-offset-surface" : "opacity-80 hover:opacity-100"
                        }`}
                        style={{ background: color }}
                      >
                        {accentColor === color && <Check size={10} className="text-white" />}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          <input
            data-bot-focus
            aria-label={agentProfile ? (isEn ? "Agent name" : "智能体名称") : isEn ? "Bot name" : "Bot 名称"}
            required
            maxLength={40}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={isEn ? "Name" : "名称"}
            className="oc-field min-w-0 flex-1 py-2 text-[19px] font-semibold tracking-tight placeholder:font-medium"
          />
        </div>

        <label className="block">
          <span className="mb-1.5 block text-[11.5px] font-medium text-fg-muted">
            {agentProfile ? (isEn ? "Role and instructions" : "职责与交付要求") : isEn ? "Role and boundaries · SOUL.md" : "职责与边界 · SOUL.md"}
          </span>
          <textarea
            rows={4}
            required={Boolean(agentProfile)}
            maxLength={2000}
            value={persona}
            onChange={(e) => setPersona(e.target.value)}
            placeholder={isEn ? "What should this bot do, and where should it stop?" : "它负责什么、怎样交付、哪些事情需要先问你？"}
            className="oc-field block min-h-[112px] w-full resize-y px-3.5 py-3 text-[13px] leading-relaxed"
          />
        </label>

        {/* 模板附带能力精简胶囊（仅从模板进入时显示） */}
        {template && (template.skills.length > 0 || template.schedules.length > 0 || template.events.length > 0) && (
          <div className="flex flex-wrap gap-1.5">
            {template.skills.map((skill) => {
              const checked = keptSkills.has(skill.id);
              return (
                <button
                  key={skill.id}
                  type="button"
                  aria-pressed={checked}
                  onClick={() => toggleSkill(skill.id)}
                  className={`oc-button oc-button--compact px-2.5 py-1 text-[11px] ${
                    checked
                      ? "bg-active text-fg"
                      : "bg-subtle text-fg-muted line-through"
                  }`}
                >
                  <BookOpen size={11} />
                  <span>{skill.name}</span>
                  {checked && <Check size={10} />}
                </button>
              );
            })}
            {template.schedules.length > 0 && (
              <button
                type="button"
                aria-pressed={createSchedules}
                onClick={() => setCreateSchedules((v) => !v)}
                className={`oc-button oc-button--compact px-2.5 py-1 text-[11px] ${
                  createSchedules ? "bg-active text-fg" : "bg-subtle text-fg-muted"
                }`}
              >
                <Clock3 size={11} />
                <span>{isEn ? `${template.schedules.length} schedule` : `${template.schedules.length} 个定时草稿`}</span>
                {createSchedules && <Check size={10} />}
              </button>
            )}
            {template.events.length > 0 && (
              <button
                type="button"
                aria-pressed={createEvents}
                onClick={() => setCreateEvents((v) => !v)}
                className={`oc-button oc-button--compact px-2.5 py-1 text-[11px] ${
                  createEvents ? "bg-active text-fg" : "bg-subtle text-fg-muted"
                }`}
              >
                <Zap size={11} />
                <span>{isEn ? `${template.events.length} webhook` : `${template.events.length} 个事件草稿`}</span>
                {createEvents && <Check size={10} />}
              </button>
            )}
          </div>
        )}

        {agentProfile?.prefill && <p className="text-xs leading-relaxed text-fg">
          {isEn ? "Only the name and description were prefilled. No template link, instructions or permissions are copied."
            : "仅预填名称和简介，不绑定模板，也不复制模板指令或工具权限。"}
        </p>}
        {agentProfile ? (
          <p className="text-xs leading-relaxed text-fg-muted">
            {isEn ? "A shared Bot profile. Independent runs use the role above and one text prompt only. No files, tools or chat history. Choose an API or official cloud model, not a local CLI."
              : "与 Bot 共用此配置。独立调用只使用上述职责和本次输入，不读取项目文件或对话历史，不调用工具。请选择 API 或官方云模型，不支持本机 CLI。"}
          </p>
        ) : <BotExpertField
          experts={experts}
          expertId={expertId}
          onChange={setExpertId}
          isEn={isEn}
          disabled={busy || importingLocal}
        />}

        <div className={agentProfile ? "min-w-0" : "grid grid-cols-2 gap-3"}>
          <div className="min-w-0">
            <div className="mb-1.5 text-[11.5px] font-medium text-fg-muted">
              {isEn ? "Model" : "模型"}
            </div>
            <BotModelSelector
              value={preferredModelId}
              pendingLocal={pendingLocal}
              models={models}
              apiOnly={Boolean(agentProfile)}
              taskModels={agentProfile ? taskModels?.filter(option => option.source !== "local" && !option.providerId) : taskModels}
              onChange={(nextId, nextPending) => {
                setLocalImportError(null);
                if (preferredModelId !== nextId) setReasoningEffort("default");
                setPreferredModelId(nextId);
                setPendingLocal(nextPending);
              }}
              reasoningEffort={reasoningEffort}
              onReasoningEffortChange={setReasoningEffort}
              variant="field"
              align="left"
            />
          </div>
          {!agentProfile && <BotApprovalField isEn={isEn} value={approvalMode} onChange={setApprovalMode} />}
        </div>

        {agentProfile?.error && <p role="alert" className="break-words text-xs text-red">{agentProfile.error}</p>}
        {localImportError && (
          <div className="rounded-xl border border-red/25 bg-red-bg px-3 py-2 text-[11.5px] text-red">
            {localImportError}
          </div>
        )}

        {/* 轻量级「+ 关联项目」胶囊（对齐 Orca + Link to a project） */}
        {!agentProfile && <div className="flex flex-wrap items-center gap-2">
          <div className="relative" ref={projectWrapRef} onKeyDown={(event) => {
            if (projectMenuOpen && event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setProjectMenuOpen(false);
              projectTriggerRef.current?.focus();
            }
          }}>
            {selectedProject ? (
              <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-subtle/70 pr-1.5 pl-2.5 text-[12px] text-fg">
                <Folder size={12} className="text-fg-muted" />
                <span className="max-w-[180px] truncate">{selectedProject.name}</span>
                <button
                  type="button"
                  onClick={() => setProjectPath("")}
                  className="flex h-4 w-4 items-center justify-center rounded-full text-fg-faint hover:bg-hover hover:text-fg"
                  title={isEn ? "Unlink project" : "取消关联"}
                >
                  <X size={10} />
                </button>
              </span>
            ) : (
              <button
                type="button"
                ref={projectTriggerRef}
                aria-expanded={projectMenuOpen}
                onClick={() => setProjectMenuOpen((v) => !v)}
                className="oc-button oc-button--subtle oc-button--compact px-2.5 text-xs"
              >
                <Plus size={12} />
                <span>{isEn ? "Link to a project" : "关联代码项目"}</span>
              </button>
            )}

            {projectMenuOpen && (
              <div className="oc-popover absolute top-[calc(100%+6px)] left-0 z-[200] w-[248px] p-1.5">
                {projects.length === 0 ? (
                  <div className="px-2.5 py-3 text-center text-[11.5px] text-fg-faint">
                    {isEn ? "No projects yet — you can link one later" : "还没有登记项目，可在首次对话中指定"}
                  </div>
                ) : (
                  <div className="max-h-[200px] space-y-0.5 overflow-y-auto">
                    {projects.map((p) => (
                      <button
                        key={p.path}
                        type="button"
                        onClick={() => {
                          setProjectPath(p.path);
                          setProjectMenuOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-fg hover:bg-hover"
                      >
                        <Folder size={12} className="shrink-0 text-fg-muted" />
                        <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>}

        {/* 底栏 */}
        <div className="flex items-center justify-between gap-2 border-t border-line pt-4">
          {agentProfile ? (
            <span className="text-[11.5px] text-fg-muted">
              {editing ? (isEn ? "Shared profile · existing runs unchanged" : "同步修改 Bot，不影响已启动的任务")
                : (isEn ? "Select after saving. Send to run." : "保存后选中，点击发送才会运行")}
            </span>
          ) : <div className="flex items-center gap-3 text-[11.5px] text-fg-faint">
            <button
              type="button"
              onClick={onOpenTemplates}
              className="hover:text-fg transition-colors"
            >
              {isEn ? "Templates" : "浏览模板"}
            </button>
            <button
              type="button"
              onClick={onOpenImport}
              className="hover:text-fg transition-colors"
            >
              {isEn ? "Import" : "导入配置包"}
            </button>
            <label className="hidden cursor-pointer items-center gap-1.5 sm:inline-flex">
              <input
                type="checkbox"
                checked={startFirstRun}
                onChange={(e) => setStartFirstRun(e.target.checked)}
                className="accent-accent"
              />
              <span>{isEn ? "Open chat" : "创建后立即对话"}</span>
            </label>
          </div>}

          <button
            type="submit"
            disabled={busy || importingLocal || !name.trim() || !validRole || !validExpert}
            className={PRIMARY}
          >
            {importingLocal || busy ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
            <span>
              {importingLocal
                ? isEn ? "Connecting…" : "接入引擎中…"
                : agentProfile ? (isEn ? "Save agent" : "保存智能体") : isEn ? "Create bot" : "创建 Bot"}
            </span>
          </button>
        </div>
      </div>
    </form>
  );
}

function BotImportStudio({
  experts,
  projects,
  busy,
  isEn,
  onBackToTemplates,
  onCancel,
  onImport
}: {
  experts: ExpertConfig[];
  projects: ProjectInfo[];
  busy: boolean;
  isEn: boolean;
  onBackToTemplates: () => void;
  onCancel: () => void;
  onImport: (input: ImportBotBundleInput, options: { startFirstRun: boolean }) => Promise<void> | void;
}) {
  const [rawText, setRawText] = useState("");
  const [bundle, setBundle] = useState<BotPackageBundle | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [startFirstRun, setStartFirstRun] = useState(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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
        ...readBotExpert(parsed, experts),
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
    <div className="relative mx-auto w-full max-w-[540px] overflow-hidden">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-20"
        style={{ background: `linear-gradient(180deg, ${accent}1a, transparent)` }}
      />
      <div className="relative space-y-4 p-6">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onBackToTemplates}
              disabled={busy}
              className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            >
              <ArrowLeft size={14} />
            </button>
            <h3 className="text-[14px] font-semibold text-fg">
              {isEn ? "Import Bot bundle" : "导入 Bot 配置包"}
            </h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden" onChange={handleFile} />
          <button type="button" className={BTN} onClick={() => fileInputRef.current?.click()}>
            <Upload size={13} />
            {isEn ? "Choose .myagent-bot.json" : "选择 .myagent-bot.json 文件"}
          </button>
          <span className="text-[11.5px] text-fg-faint">
            {isEn ? "or paste JSON below" : "或直接粘贴配置包 JSON"}
          </span>
        </div>

        <textarea
          className={`${INPUT} min-h-[120px] resize-y font-code text-[11.5px] leading-relaxed`}
          placeholder={isEn ? 'Paste exported {"version": 1, "name": ...} JSON here' : '在此粘贴导出的 {"version": 1, "name": ...} JSON'}
          value={rawText}
          onChange={(e) => tryParse(e.target.value)}
          spellCheck={false}
        />

        {parseError && (
          <div className="rounded-xl border border-red/25 bg-red-bg px-3 py-2 text-xs text-red">
            {parseError}
          </div>
        )}

        {bundle && (
          <div className="space-y-3 rounded-xl bg-subtle/50 p-3.5">
            <div className="flex items-center gap-3">
              <BotAvatar avatar={bundle.avatar} accentColor={accent} size="lg" />
              <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
                <input className={INPUT} value={name} onChange={(e) => setName(e.target.value)} placeholder={isEn ? "Name" : "名称"} />
                <div className="oc-field flex items-center gap-1.5 px-2.5 text-xs">
                  <Folder size={12} className="shrink-0 text-fg-faint" />
                  <select
                    className="oc-field-inner h-8 min-w-0 flex-1 text-xs"
                    aria-label={isEn ? "Linked project" : "关联项目"}
                    value={projectPath}
                    onChange={(e) => setProjectPath(e.target.value)}
                  >
                    <option value="">{isEn ? "Link project later" : "稍后关联项目"}</option>
                    {projects.map((p) => (
                      <option key={p.path} value={p.path}>{p.name}</option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            <BotExpertField
              experts={experts}
              expertId={bundle.expertId}
              legacyExpertId={bundle.legacyExpertId}
              onChange={(id) => setBundle({ ...bundle, ...selectBotExpert(id) })}
              isEn={isEn}
              disabled={busy}
            />
            <div className="flex items-start gap-2 rounded-lg bg-amber-bg/50 px-3 py-2 text-[11px] leading-5 text-fg-muted">
              <ShieldCheck size={14} className="mt-0.5 shrink-0 text-amber" />
              <span>
                {isEn
                  ? "Imported automations start paused and manual approval is enforced by default."
                  : "导入后自动化默认暂停，工具调用采用人工审批。配置包不含私人记忆和密钥。"}
              </span>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-3 border-t border-line pt-4">
          <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-muted">
            <input type="checkbox" checked={startFirstRun} onChange={(e) => setStartFirstRun(e.target.checked)} className="accent-accent" />
            <span>{isEn ? "Open chat after import" : "导入后立即对话"}</span>
          </label>
          <button
            type="button"
            className={PRIMARY}
            disabled={busy || !bundle || !name.trim() || !canBindBotExpert(bundle.expertId, experts)}
            onClick={() => {
              if (!bundle || !name.trim()) return;
              void onImport({ bundle, name: name.trim(), projectPath: projectPath || null }, { startFirstRun });
            }}
          >
            <Upload size={13} />
            {isEn ? "Import Bot" : "确认导入"}
          </button>
        </div>
      </div>
    </div>
  );
}
