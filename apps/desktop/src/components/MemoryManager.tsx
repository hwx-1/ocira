import { DateField } from "./DateField";
import { ChoiceCheck } from "./Controls";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, Bot, CircleHelp, Ellipsis, Folder, Globe, Pencil, Pin, PinOff, Plus, RefreshCw, Search, SearchX, Settings2, SlidersHorizontal, Trash2, TriangleAlert } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useDialogPortalRef } from "../lib/dialog-focus";
import "../styles/memory.css";
import { MEMORY_CATEGORIES, MEMORY_SUMMARY_LABELS, MEMORY_TEXT_LIMIT, type MemoryCategory, type MemoryClearPreview, type MemoryConflictPreview, type MemoryPolicyView } from "@myagent/protocol-sdk";
import {
  activeConflict, filterMemories, MEMORY_CONTENT_LIMIT, memoryOwner, memorySource,
  type ManagedMemory, type MemoryCategoryFilter, type MemoryPatch, type MemoryScopeFilter, type MemorySourceFilter
} from "../lib/memory-manager";
import type { BotInfo, ProjectInfo } from "../lib/workspace-types";
import { keepMemory, previewConflict } from "../lib/memory-management-rpc";
import { useMemoryPages } from "../hooks/useMemoryPages";
import { useI18n } from "../lib/i18n";
import { ProjectGuidanceControls } from "./ProjectGuidanceControls";
import { SettingsConfirmDialog } from "./settings/SettingsConfirmDialog";
import { Button, Note, Select, TextArea } from "./settings/primitives";
import { projectEvidence } from "../lib/memory-evidence";
import { MemoryEvidenceDetails } from "./MemoryEvidenceDetails";
import { MemoryCandidateReview } from "./MemoryCandidateReview";
import { MemorySummarySettings } from "./MemorySummarySettings";
import { MemoryActivityPanel } from "./MemoryActivityPanel";

export interface MemoryManagerProps {
  memories: readonly ManagedMemory[];
  projects: readonly ProjectInfo[];
  bots: readonly BotInfo[];
  connected: boolean;
  ready: boolean;
  loadError?: string | null;
  policy?: MemoryPolicyView;
  identityVersion?: number;
  currentProject?: string;
  onPreviewClear?: (projectPath?: string) => Promise<MemoryClearPreview>;
  onClear?: (revision: string, projectPath?: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onAdd: (content: string, scope: ManagedMemory["scope"], projectPath?: string, botId?: string,
    options?: { confirmedGlobal?: boolean; validUntil?: number | null; category?: MemoryCategory; importance?: number }) => Promise<unknown>;
  onUpdate: (id: string, patch: MemoryPatch, expectedRevision: number) => Promise<unknown>;
  onDelete: (id: string, expectedRevision: number) => Promise<unknown>;
  allowClear?: boolean;
  onOpenSettings?: () => void;
}

const PAGE_SIZE = 30;
const ICON_BUTTON = "oc-button oc-button--icon size-7 shrink-0 disabled:opacity-50";

function MemoryStatusMenu({ disabled, label, onToggle, onRetire }: {
  disabled: boolean; label: string; onToggle: () => void; onRetire?: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const portal = useDialogPortalRef(() => trigger.current);
  const { lang, t } = useI18n();
  return <DropdownMenu.Root modal={false}>
    <DropdownMenu.Trigger ref={trigger} disabled={disabled} className={ICON_BUTTON}
      aria-label={lang === "en" ? "Memory actions" : "更多记忆操作"}><Ellipsis size={15} /></DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content ref={portal} className="oc-project-menu oc-popover oc-memory-menu" align="end" sideOffset={4}>
        <DropdownMenu.Item onSelect={onToggle}>{label}</DropdownMenu.Item>
        {onRetire && <DropdownMenu.Item onSelect={onRetire}>{t("memory.markStale")}</DropdownMenu.Item>}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

export function MemoryManager(props: MemoryManagerProps) {
  // A different principal or disconnected transport must discard all drafts,
  // search terms, confirmation targets and pending review details in one render.
  return <MemorySession key={JSON.stringify([props.identityVersion, props.policy?.sessionId, props.connected, props.currentProject])} {...props} />;
}

type ClearTarget = { revisions: Map<string, number>; preview?: MemoryClearPreview; projectPath?: string };

function expiryField(value?: number) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(value - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function ExpiryInput({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled: boolean }) {
  const { t } = useI18n();
  return <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-fg-muted">
    {t("memory.validUntil")}
    <DateField label={t("memory.validUntil")} value={value} disabled={disabled} onChange={onChange} />
  </div>;
}

function MemorySession({ memories: initial, projects, bots, connected, ready, loadError, onRefresh, onAdd, onUpdate, onDelete,
  allowClear, onPreviewClear, onClear, policy, currentProject, onOpenSettings }: MemoryManagerProps) {
  const { lang, t } = useI18n();
  const [section, setSection] = useState<"saved" | "guidance" | "summary" | "activity">("saved");
  const [showFilters, setShowFilters] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<MemoryScopeFilter>("all");
  const [source, setSource] = useState<MemorySourceFilter>("all");
  const [category, setCategory] = useState<MemoryCategoryFilter>("all");
  const [pinned, setPinned] = useState(false);
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  const paging = policy?.paging === true;
  const pages = useMemoryPages(paging && ready && connected && !loadError ? policy?.sessionId : undefined, initial, {
    query, pinned: pinned || undefined, conflicted: conflictsOnly || undefined,
    scope: scope === "all" ? undefined : scope,
    source: source === "all" || source === "unknown" ? undefined : source,
    category: category === "all" ? undefined : category,
    projectPath: scope === "project" && projectFilter || undefined
  });
  const memories = pages.page?.records ?? initial;
  const total = pages.page?.total ?? initial.length;
  const listReady = ready && connected && !loadError && (!paging || !!pages.page);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [add, setAdd] = useState<{
    content: string; scope: ManagedMemory["scope"]; projectPath: string; botId: string;
    confirmedGlobal: boolean; expiry: string; category: MemoryCategory;
  } | null>(null);
  const [edit, setEdit] = useState<{ id: string; content: string; updatedAt: number; expiry: string; category: MemoryCategory } | null>(null);
  const [deleting, setDeleting] = useState<ManagedMemory | null>(null);
  const [decision, setDecision] = useState<{
    target: ManagedMemory; group: MemoryConflictPreview; generation: readonly ManagedMemory[];
  }>();
  const conflict = policy?.resolveConflict && policy.memoryEnabled && listReady && decision?.generation === initial
    ? decision : undefined;
  const blockedByPin = conflict?.group.alternatives.some(row => row.pinned);
  useEffect(() => {
    if (decision && !conflict) setDecision(undefined);
  }, [conflict, decision]);
  const [clearTarget, setClearTarget] = useState<ClearTarget | null>(null);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const running = useRef(false);
  useEffect(() => {
    const now = Date.now();
    let next = Infinity;
    for (const row of memories) if (row.validUntil != null && row.validUntil > now) next = Math.min(next, row.validUntil);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => { setNow(Date.now()); void onRefresh().catch(() => undefined); }, Math.min(next - now + 1, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [memories, onRefresh]);
  const owners = useMemo(() => ({
    projects: new Map(projects.map(project => [project.path, project.name])),
    bots: new Map(bots.map(bot => [bot.id, bot.name]))
  }), [projects, bots]);
  const conflicts = useMemo(() => connected && ready && !loadError ? memories.filter(activeConflict) : [],
    [memories, connected, ready, loadError]);
  const conflictCount = pages.page?.conflicts ?? conflicts.length;
  useEffect(() => {
    if (pages.page?.conflicts === 0) setConflictsOnly(false);
  }, [pages.page]);
  const showConflicts = conflictsOnly && conflictCount > 0;
  const filtered = useMemo(() => paging ? memories : filterMemories(showConflicts ? conflicts : memories, { query, scope, source, pinned, category }, owners),
    [paging, memories, conflicts, showConflicts, query, scope, source, pinned, category, owners]);
  const canDelete = listReady && busy === null;
  const canMutate = canDelete && policy?.memoryEnabled !== false;
  const currentPath = projects.find(project => project.path === currentProject)?.path;
  const contentLimit = policy ? MEMORY_TEXT_LIMIT : MEMORY_CONTENT_LIMIT;
  const message = error ?? loadError ?? pages.error;
  const hasPin = paging || memories.some(memory => typeof memory.pinned === "boolean");
  const clearRows = (path?: string) => path ? memories.filter(row => row.scope === "project" && row.projectPath === path) : memories;
  const clearChanged = clearTarget && !paging && (clearRows(clearTarget.projectPath).length !== clearTarget.revisions.size ||
    clearRows(clearTarget.projectPath).some(row => clearTarget.revisions.get(row.id) !== row.updatedAt));
  const deleteChanged = deleting && !memories.some(row => row.id === deleting.id && row.updatedAt === deleting.updatedAt);
  const selectedProject = add?.scope === "project" && projects.some(project => project.path === add.projectPath);
  const selectedBot = add?.scope === "bot" && bots.some(bot => bot.id === add.botId);
  // Match the sidecar's validated input length, including UTF-16 surrogate pairs.
  const lengthOf = (content: string) => content.trim().length;
  const valid = (content: string) => lengthOf(content) > 0 && lengthOf(content) <= contentLimit;
  const scopeLabel = (value: ManagedMemory["scope"]) => t(`personalization.scope.${value}`);
  const sourceLabel = (value: Exclude<MemorySourceFilter, "all">) => t(`memory.source.${value}`);
  const categoryLabel = (value: MemoryCategory) => t(`memory.category.${value}`);
  const goFirst = () => setLimit(PAGE_SIZE);
  const resetFilters = (onlyConflicts: boolean) => {
    setQuery(""); setScope("all"); setProjectFilter(""); setSource("all"); setCategory("all"); setPinned(false); setConflictsOnly(onlyConflicts); goFirst();
  };

  async function perform(key: string, action: () => Promise<void>) {
    if (!connected || running.current) return;
    running.current = true;
    setBusy(key);
    setError(null);
    setStatus(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      running.current = false;
      setBusy(null);
    }
  }

  function showAdd() {
    setEdit(null);
    setDeleting(null);
    setAdd({ content: "", scope: currentPath || projects.length ? "project" : "global",
      projectPath: currentPath ?? "", botId: "", confirmedGlobal: false, expiry: "", category: "general" });
  }

  async function prepareClear(projectPath?: string) {
    await perform("preview", async () => {
      const revisions = new Map(clearRows(projectPath).map(row => [row.id, row.updatedAt]));
      const preview = await onPreviewClear?.(projectPath);
      if (preview && preview.count === 0) throw new Error(t("memory.empty"));
      // The engine confirms the complete target set, even with filters or unloaded pages.
      if ((policy && (!preview || !onClear)) || (preview && !paging && preview.count !== revisions.size)) {
        await onRefresh();
        throw new Error(t("memory.clearChanged"));
      }
      setClearTarget({ revisions, preview, projectPath });
    });
  }

  async function clearAll() {
    if (!clearTarget || clearChanged) return;
    const { revisions, preview, projectPath } = clearTarget;
    setClearTarget(null);
    await perform("clear", async () => {
      if (preview && onClear) {
        await onClear(preview.revision, projectPath);
      } else {
        if (policy || projectPath) throw new Error(t("memory.unconfirmed"));
        // Only legacy engines lack a transaction spanning all selected rows.
        let deleted = 0;
        try {
          for (const [id, revision] of revisions) {
            await onDelete(id, revision);
            deleted++;
          }
        } catch (err) {
          void onRefresh().catch(() => undefined);
          throw new Error(t("memory.clearPartial", { deleted, remaining: revisions.size - deleted,
            error: err instanceof Error ? err.message : String(err) }));
        }
      }
      if (edit && (preview || revisions.has(edit.id))) setEdit(null);
      setStatus(t("memory.cleared", { count: preview?.count ?? revisions.size }));
    });
  }

  const enabled = connected && ready && !loadError && policy?.memoryEnabled !== false;
  const summaryAvailable = enabled && projects.length > 0;
  const activityAvailable = Boolean(connected && policy?.usageAudit);
  const selected = section === "summary" && !summaryAvailable
    ? "saved"
    : section === "activity" && !activityAvailable
      ? "saved"
      : section;
  const filtersActive = scope !== "all" || source !== "all" || category !== "all" || pinned || showConflicts;
  const empty = listReady && !total && !query && !filtersActive;
  const en = lang === "en";
  const actions = <div className="oc-memory-tools">
    <button type="button" title={t("common.refresh")} aria-label={t("common.refresh")}
      className={ICON_BUTTON} onClick={() => void perform("refresh", onRefresh)} disabled={!connected || busy !== null}>
      <RefreshCw size={15} className={busy === "refresh" ? "animate-spin" : undefined} />
    </button>
    <button type="button" className={ICON_BUTTON} aria-label={en ? "Memory usage" : "记忆如何使用"} title={en ? "Memory usage" : "记忆如何使用"}
      aria-expanded={showHelp} onClick={() => setShowHelp(open => !open)}><CircleHelp size={16} /></button>
    {onOpenSettings && <button type="button" className={ICON_BUTTON} aria-label={t("memory.settingsLink")} title={t("memory.settingsLink")}
      disabled={!!add || !!edit} onClick={onOpenSettings}><Settings2 size={16} /></button>}
  </div>;
  const create = !add && <Button variant="primary" disabled={!canMutate || !!edit} onClick={showAdd}>
    <Plus size={14} aria-hidden />{t("memory.add")}
  </Button>;
  return (
    <section aria-label={t("personalization.memories")} className="oc-memory" data-memory-manager data-editing={Boolean(add || edit)}>
      {onOpenSettings && <header className="oc-library-heading">
        <h2 data-memory-heading tabIndex={-1}>{t("personalization.memories")}</h2>
        {actions}
        {selected === "saved" && !empty && create}
      </header>}
      <div className="oc-memory-categories">
        <nav className="oc-library-tabs" aria-label={en ? "Memory views" : "记忆分类"}>
          <button type="button" aria-pressed={selected === "saved"} onClick={() => setSection("saved")}>
            {en ? "Saved" : "已保存"}{listReady && total > 0 && <span>{total}</span>}
          </button>
          {connected && <button type="button" aria-pressed={selected === "guidance"} onClick={() => setSection("guidance")}
            title={t("guidance.title")}>{en ? "Project instructions" : "项目约定"}</button>}
          {summaryAvailable && <button type="button" aria-pressed={selected === "summary"} onClick={() => setSection("summary")}
            title={t("memory.summary.title")}>{en ? "Summaries" : "后台总结"}</button>}
          {activityAvailable && <button type="button" aria-pressed={selected === "activity"} onClick={() => setSection("activity")}
            title={t("memory.activity.title")}>{t("memory.activity.tab")}</button>}
        </nav>
        {!onOpenSettings && <>{actions}{!empty && selected === "saved" && create}</>}
      </div>
      {showHelp && <div className="oc-memory-hint">
        <p>{t("memory.scopeHelp")}</p>
        {hasPin && <p>{t("memory.pinHelp")}</p>}
      </div>}
      {selected === "guidance" && <ProjectGuidanceControls projects={projects} connected={connected} expanded />}
      {selected === "summary" && <MemorySummarySettings projects={projects} expanded />}
      {selected === "activity" && policy && <MemoryActivityPanel policy={policy} connected={connected} />}
      <div className="oc-memory-saved" hidden={selected !== "saved"}>
      {policy?.projectionState && policy.projectionState !== "in_sync" && <Note>
        {t(policy.memoryEnabled ? "memory.projectionOn" : "memory.projectionOff")}
      </Note>}
      {policy?.memoryEnabled === false && <Note>{t("memory.paused")}</Note>}
      {enabled && <>
        <MemoryCandidateReview connected={connected} sessionId={policy?.sessionId} projects={projects}
          onMemorySaved={onRefresh} memories={initial} paging={paging} />
      </>}
      {!connected && <Note>{t("memory.offline")}</Note>}
      {conflictCount > 0 && <div data-memory-conflict-notice className="flex flex-wrap items-start gap-2 rounded-lg bg-amber-bg px-2.5 py-2 text-xs leading-relaxed">
        <TriangleAlert size={14} className="mt-0.5 text-amber" aria-hidden />
        <div className="min-w-0 flex-1 basis-52">
          <span className="font-medium text-amber">{t("memory.conflict.count", { count: conflictCount })}</span>
          <p className="m-0">{t("memory.conflict.help")}</p>
        </div>
        <Button onClick={() => resetFilters(!showConflicts)}>
          {t(showConflicts ? "memory.conflict.showAll" : "memory.conflict.filter")}
        </Button>
      </div>}
      {!empty && <div className="oc-memory-search">
        <label className="oc-search-field">
          <Search size={14} className="shrink-0 text-fg-faint" aria-hidden />
          <input type="search" maxLength={paging ? 512 : undefined} aria-label={t(paging ? "memory.searchPaged" : "memory.search")}
            placeholder={en ? "Search memories" : "搜索记忆"}
            className="oc-field-inner min-w-0 flex-1 py-1.5 text-xs text-fg" value={query}
            onChange={event => { setQuery(event.target.value); goFirst(); }} />
        </label>
        <button type="button" className="oc-button oc-memory-filter" aria-expanded={showFilters}
          data-filtered={filtersActive} onClick={() => setShowFilters(open => !open)}>
          <SlidersHorizontal size={14} />{en ? "Filter" : "筛选"}
        </button>
      </div>}
      {!empty && (showFilters || filtersActive) && <div className="oc-memory-filters">
        <Select label={t("memory.scopeFilter")} value={scope} onChange={value => { setScope(value as MemoryScopeFilter); goFirst(); }}
          options={[["all", t("memory.allScopes")], ["global", scopeLabel("global")], ["project", scopeLabel("project")], ["bot", scopeLabel("bot")]]} />
        {paging && scope === "project" && <Select label={t("memory.project")} value={projectFilter}
          onChange={path => { setProjectFilter(path); goFirst(); }}
          options={[["", t("memory.allProjects")], ...projects.map(project => [project.path, project.name || project.path] as [string, string])]} />}
        <Select label={t("memory.sourceFilter")} value={source} onChange={value => { setSource(value as MemorySourceFilter); goFirst(); }}
          options={[["all", t("memory.allSources")], ["manual", sourceLabel("manual")], ["automatic", sourceLabel("automatic")], ...(paging ? [] : [["unknown", sourceLabel("unknown")] as [string, string]])]} />
        <Select label={t("memory.categoryFilter")} value={category} onChange={value => { setCategory(value as MemoryCategoryFilter); goFirst(); }}
          options={[["all", t("memory.allCategories")], ...MEMORY_CATEGORIES.map(cat => [cat, categoryLabel(cat)] as [string, string])]} />
        {hasPin && <label className="flex items-center gap-1.5 px-1 text-xs text-fg-muted">
          <ChoiceCheck checked={pinned} onChange={next => { setPinned(next); goFirst(); }} />
          {t("memory.pinnedOnly")}
        </label>}
        {filtersActive && <button type="button" className="oc-button oc-button--compact"
          onClick={() => resetFilters(false)}>{en ? "Reset" : "重置"}</button>}
      </div>}
      <span className="sr-only" aria-live="polite">
        {listReady ? t("memory.count", { matches: pages.page?.matches ?? filtered.length, total }) : ""}
      </span>
      {!listReady && connected && !message && <div className="py-6 text-center text-xs text-fg-muted" role="status">{t("common.loading")}</div>}
      {add && <div className="oc-memory-draft" aria-label={t("memory.add")}>
        <strong>{t("memory.add")}</strong>
        <TextArea aria-label={t("memory.content")} rows={3} value={add.content} placeholder={t("memory.placeholder")}
          autoFocus disabled={!canMutate} onChange={event => setAdd({ ...add, content: event.target.value })} />
        <div className="flex flex-wrap items-center gap-2">
          <Select label={t("memory.scopeFilter")} value={add.scope} disabled={!canMutate}
            onChange={value => setAdd({ ...add, scope: value as ManagedMemory["scope"], confirmedGlobal: false })}
            options={[["global", scopeLabel("global")], ["project", scopeLabel("project")], ["bot", scopeLabel("bot")]]} />
          {add.scope === "project" && <Select label={t("memory.project")} value={add.projectPath} disabled={!canMutate}
            onChange={projectPath => setAdd({ ...add, projectPath })}
            options={[["", t("memory.chooseProject")], ...projects.map(project => [project.path, project.name || project.path] as [string, string])]} />}
          {add.scope === "bot" && <Select label={t("memory.bot")} value={add.botId} disabled={!canMutate}
            onChange={botId => setAdd({ ...add, botId })}
            options={[["", t("memory.chooseBot")], ...bots.map(bot => [bot.id, bot.name] as [string, string])]} />}
          {policy && <Select label={t("memory.categoryFilter")} value={add.category} disabled={!canMutate}
            onChange={value => setAdd({ ...add, category: value as MemoryCategory })}
            options={MEMORY_CATEGORIES.map(cat => [cat, categoryLabel(cat)] as [string, string])} />}
          <span className={`ml-auto text-xs tabular-nums ${lengthOf(add.content) > contentLimit ? "text-red" : "text-fg-muted"}`}>
            {lengthOf(add.content)}/{contentLimit}
          </span>
          <Button disabled={busy === "add"} onClick={() => setAdd(null)}>{t("common.cancel")}</Button>
          <Button variant="primary" busy={busy === "add"}
            disabled={!canMutate || !valid(add.content) || (add.scope === "global" && !add.confirmedGlobal)
              || (add.scope === "project" && !selectedProject) || (add.scope === "bot" && !selectedBot)}
            onClick={() => void perform("add", async () => {
              await onAdd(add.content.trim(), add.scope, add.scope === "project" ? add.projectPath : undefined,
                add.scope === "bot" ? add.botId : undefined, { confirmedGlobal: add.confirmedGlobal,
                  validUntil: add.expiry ? new Date(add.expiry).getTime() : undefined,
                  ...(add.category !== "general" ? { category: add.category } : {}) });
              setAdd(null); resetFilters(false);
              setStatus(t("memory.saved"));
            })}>{t("common.save")}</Button>
        </div>
        {!showHelp && <Note>{t("memory.scopeHelp")}</Note>}
        {add.scope === "global" && <label className="flex items-center gap-2 text-xs text-fg">
          <ChoiceCheck checked={add.confirmedGlobal} disabled={!canMutate}
            onChange={confirmedGlobal => setAdd({ ...add, confirmedGlobal })} />
          {t("memory.globalConfirm")}
        </label>}
        {policy && <ExpiryInput value={add.expiry} onChange={expiry => setAdd({ ...add, expiry })} disabled={!canMutate} />}
        {add.scope === "project" && <Note>{t("memory.projectRuleHelp")}</Note>}
      </div>}
      {message && <p className="m-0 break-words text-xs text-red" role="alert">{message}</p>}
      {status && <p className="m-0 text-xs text-green" role="status">{status}</p>}
      {listReady && !add && filtered.length === 0 && <div className="oc-memory-empty">
        <span aria-hidden>{empty ? <Bookmark size={26} /> : <SearchX size={26} />}</span>
        <h3>{t(empty ? "memory.empty" : "memory.noResults")}</h3>
        {empty && <p>{en ? "Save preferences and project context for future conversations." : "保存常用偏好或项目背景，供后续对话使用。"}</p>}
        {empty ? create : <Button onClick={() => resetFilters(false)}>{en ? "Clear filters" : "清空筛选"}</Button>}
      </div>}
      <ul className="m-0 list-none p-0">
        {listReady && filtered.slice(0, paging ? filtered.length : limit).map(memory => {
          const evidence = connected && ready && !loadError && memory.scope === "project" && memory.projectPath && memory.botId === null
            ? projectEvidence(memory.provenance) : undefined;
          const topic = evidence?.conflict?.topic;
          const superseded = Boolean(evidence?.supersededAt);
          const editing = !superseded && edit?.id === memory.id;
          const editChanged = editing && edit.updatedAt !== memory.updatedAt;
          const expired = memory.validUntil != null && memory.validUntil <= Math.max(now, Date.now());
          const inactive = expired || memory.state === "stale" || memory.state === "disabled";
          const expiryChanged = editing && edit.expiry !== expiryField(memory.validUntil);
          const owner = memoryOwner(memory, owners);
          const origin = memory.sourceTaskId ? t("memory.sourceTask", { id: memory.sourceTaskId })
            : memory.sourceSessionId ? t("memory.sourceSession", { id: memory.sourceSessionId }) : "";
          const ScopeIcon = memory.scope === "project" ? Folder : memory.scope === "bot" ? Bot : Globe;
          const pinLabel = t(memory.pinned ? "memory.unpin" : "memory.pin");
          return (
            <li key={memory.id} data-memory-scope={memory.scope} data-memory-source={memorySource(memory)}
              className="oc-memory-row" data-editing={editing} data-inactive={inactive || superseded}>
              <span className="oc-memory-symbol"><ScopeIcon size={17} aria-hidden /></span>
              <div className="oc-memory-meta">
                <span>{scopeLabel(memory.scope)}</span>
                {owner && <span className="max-w-[18rem] truncate" title={memory.projectPath ?? owner}>{owner}</span>}
                <span>{sourceLabel(memorySource(memory))}</span>
                {memory.category && memory.category !== "general" && (
                  <span className="rounded-md bg-subtle px-1.5 py-0.5">{categoryLabel(memory.category)}</span>
                )}
                {typeof memory.accessCount === "number" && memory.accessCount > 0 && (
                  <span className="tabular-nums">{t("memory.accessCount", { count: memory.accessCount })}</span>
                )}
                {topic && <span data-memory-conflict className="rounded-md bg-amber-bg px-1.5 py-0.5 font-medium text-amber">
                  {t("memory.conflict.paused", { topic: lang === "en" ? MEMORY_SUMMARY_LABELS[topic] ?? topic : topic })}
                </span>}
                {superseded && <span data-memory-superseded className="rounded-md bg-subtle px-1.5 py-0.5 font-medium"
                  title={t("memory.proof.inactive")}>{t("memory.proof.superseded")}</span>}
                {!superseded && inactive && <span className="rounded-md bg-subtle px-1.5 py-0.5">
                  {t(expired || memory.state === "stale" ? "memory.stale" : "memory.disabled")}
                </span>}
                {memory.validUntil != null && <span>{t("memory.expires", { date: new Date(memory.validUntil).toLocaleString(lang) })}</span>}
                {memory.pinned === true && <span className="inline-flex items-center gap-1 text-amber">
                  <Pin size={11} aria-hidden />{t("memory.pinned")}</span>}
              </div>
              <div className="oc-memory-row-tools">
                {topic && policy?.resolveConflict && !editing && !inactive &&
                  <Button disabled={!canMutate} onClick={() => void perform(memory.id, async () => {
                    const group = await previewConflict(policy, memory);
                    setDecision({ target: memory, group, generation: initial });
                  })}>{t("memory.conflict.choose")}</Button>}
                {!superseded && !editing && typeof memory.pinned === "boolean" && <button type="button" title={pinLabel} aria-label={pinLabel}
                  aria-pressed={memory.pinned} className={ICON_BUTTON} disabled={!canMutate}
                  onClick={() => void perform(memory.id, async () => {
                    await onUpdate(memory.id, { pinned: !memory.pinned }, memory.updatedAt);
                    setStatus(t(memory.pinned ? "memory.unpinned" : "memory.pinned"));
                  })}>{memory.pinned ? <PinOff size={13} /> : <Pin size={13} />}</button>}
                {!superseded && !editing && <button type="button" title={t("memory.edit")} aria-label={t("memory.edit")}
                  className={ICON_BUTTON} disabled={!canMutate}
                  onClick={() => { setAdd(null); setDeleting(null); setEdit({ id: memory.id, content: memory.content,
                    updatedAt: memory.updatedAt, expiry: expiryField(memory.validUntil), category: memory.category ?? "general" }); }}>
                  <Pencil size={13} />
                </button>}
                {policy && !superseded && !editing && <MemoryStatusMenu disabled={!canMutate}
                  label={t(expired ? "memory.renew" : inactive ? "memory.resume" : "memory.disable")}
                  onToggle={() => void perform(memory.id, async () => {
                    await onUpdate(memory.id, { status: inactive ? "active" : "disabled", ...(expired && { validUntil: null }) }, memory.updatedAt);
                    setStatus(t("memory.saved"));
                  })}
                  onRetire={inactive ? undefined : () => void perform(memory.id, async () => {
                    await onUpdate(memory.id, { status: "stale" }, memory.updatedAt);
                    setStatus(t("memory.saved"));
                  })} />}
                <button type="button" title={t("memory.delete")} aria-label={t("memory.delete")}
                  className={ICON_BUTTON} disabled={!canDelete}
                  onClick={() => { setError(null); setDeleting(memory); }}><Trash2 size={13} /></button>
              </div>
              {editing ? (
                <div className="oc-memory-edit">
                  <TextArea aria-label={t("memory.edit")} rows={3} value={edit.content} autoFocus disabled={!canMutate}
                    onChange={event => setEdit({ ...edit, content: event.target.value })} />
                  {policy && <div className="flex flex-wrap items-center gap-2">
                    <Select label={t("memory.categoryFilter")} value={edit.category} disabled={!canMutate}
                      onChange={value => setEdit({ ...edit, category: value as MemoryCategory })}
                      options={MEMORY_CATEGORIES.map(cat => [cat, categoryLabel(cat)] as [string, string])} />
                    <ExpiryInput value={edit.expiry} onChange={expiry => setEdit({ ...edit, expiry })} disabled={!canMutate} />
                  </div>}
                  {editChanged && <Note>{t("memory.recordChanged")}</Note>}
                  {topic && <Note>{t("memory.conflict.edited")}</Note>}
                  <div className="flex items-center justify-end gap-2">
                    <span className={`mr-auto text-xs tabular-nums ${lengthOf(edit.content) > contentLimit ? "text-red" : "text-fg-muted"}`}>
                      {lengthOf(edit.content)}/{contentLimit}
                    </span>
                    <Button disabled={busy === memory.id} onClick={() => setEdit(null)}>{t("common.cancel")}</Button>
                    <Button variant="primary" busy={busy === memory.id} disabled={!canMutate || !valid(edit.content) || editChanged
                      || (!expiryChanged && edit.category === (memory.category ?? "general") && edit.content.trim() === memory.content)}
                      onClick={() => void perform(memory.id, async () => {
                        await onUpdate(memory.id, {
                          content: edit.content.trim(),
                          ...(expiryChanged && { validUntil: edit.expiry ? new Date(edit.expiry).getTime() : null }),
                          ...(edit.category !== (memory.category ?? "general") ? { category: edit.category } : {})
                        }, edit.updatedAt);
                        setEdit(null); setStatus(t("memory.saved"));
                      })}>{t("common.save")}</Button>
                  </div>
                </div>
              ) : <p className="oc-memory-content">{memory.content}</p>}
              {evidence && <MemoryEvidenceDetails evidence={evidence} />}
              {!evidence?.sources && origin && <details className="oc-memory-source"><summary>{en ? "Source" : "查看来源"}</summary>
                <span className="break-all">{origin}</span></details>}
            </li>
          );
        })}
      </ul>
      <SettingsConfirmDialog
        open={!!conflict} title={t("memory.conflict.choose")}
        description={t("memory.conflict.history")}
        confirmLabel={t("memory.conflict.confirm")}
        confirmDisabled={!canMutate || !!blockedByPin}
        busy={!!conflict && busy === conflict.target.id}
        onCancel={() => setDecision(undefined)}
        onConfirm={() => {
          if (!conflict || !policy || blockedByPin || !canMutate) return;
          void perform(conflict.target.id, async () => {
            try {
              await keepMemory(policy, conflict.target, conflict.group.revision);
              setStatus(t("memory.conflict.confirmed"));
            } finally {
              setDecision(undefined);
              await onRefresh().catch(() => undefined);
            }
          });
        }}>
        {conflict && <div className="grid gap-2 text-[13px] leading-relaxed">
          <strong>{t("memory.conflict.keepThis")}</strong>
          <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{conflict.target.content}</p>
          <strong>{t("memory.conflict.retire")}</strong>
          {conflict.group.alternatives.map(row => <p key={row.id}
            className="m-0 whitespace-pre-wrap border-t border-line pt-2 [overflow-wrap:anywhere]">
            {row.pinned && <span className="mr-2 font-semibold">{t("memory.pinned")}</span>}{row.content}
          </p>)}
          {blockedByPin && <span role="alert" className="text-amber">{t("memory.conflict.pinned")}</span>}
        </div>}
      </SettingsConfirmDialog>
      <SettingsConfirmDialog
        open={deleting !== null}
        tone="danger"
        title={t("memory.delete")}
        description={deleteChanged ? t("memory.recordChanged") : <>
          <span className="block break-words font-medium">{deleting?.content.slice(0, 120)}{(deleting?.content.length ?? 0) > 120 && "…"}</span>
          {t("memory.deleteHint")}
          {error && <span role="alert" className="block text-red">{error}</span>}
        </>}
        confirmLabel={t("memory.confirmDelete")}
        confirmDisabled={!canDelete || Boolean(deleteChanged)}
        busy={deleting !== null && busy === deleting.id}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting || deleteChanged) return;
          const targetId = deleting.id;
          void perform(targetId, async () => {
            await onDelete(targetId, deleting.updatedAt);
            if (edit?.id === targetId) setEdit(null);
            setDeleting(null);
            setStatus(t("memory.deleted"));
          });
        }}
      />
      {pages.page?.next && <Button disabled={pages.fetchingMore} busy={pages.fetchingMore}
        onClick={() => void pages.more()}>{t("memory.more")}</Button>}
      {!paging && limit < filtered.length && <Button onClick={() => setLimit(limit + PAGE_SIZE)}>{t("memory.more")}</Button>}
      {allowClear && listReady && total > 0 && <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
        {policy && currentPath && (paging || clearRows(currentPath).length > 0) && <Button variant="danger"
          onClick={() => void prepareClear(currentPath)} disabled={!canDelete}>
          {t("memory.clearProject", { name: owners.projects.get(currentPath) || currentPath })}
        </Button>}
        <Button variant="danger" onClick={() => void prepareClear()} disabled={!canDelete} busy={busy === "clear" || busy === "preview"}>
          {t("personalization.clearMemories")}
        </Button>
      </div>}
      <SettingsConfirmDialog
        open={clearTarget !== null}
        tone="danger"
        title={clearTarget?.projectPath ? t("memory.clearProject", { name: owners.projects.get(clearTarget.projectPath) || clearTarget.projectPath })
          : t("personalization.clearMemories")}
        description={clearChanged ? t("memory.clearChanged") : <>
          {t(clearTarget?.projectPath ? "memory.clearProjectHint" : "memory.clearHint", { count: clearTarget?.preview?.count ?? clearTarget?.revisions.size ?? 0 })}
          {" "}{t("memory.deleteHint")}
        </>}
        confirmLabel={t("personalization.clearMemoriesConfirm")}
        confirmDisabled={!canDelete || Boolean(clearChanged)}
        busy={busy === "clear"}
        onCancel={() => setClearTarget(null)}
        onConfirm={() => void clearAll()}
      />
      </div>
    </section>
  );
}
