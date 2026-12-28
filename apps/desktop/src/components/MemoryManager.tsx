import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pencil, Pin, PinOff, Plus, RefreshCw, Search, Trash2, TriangleAlert } from "lucide-react";
import { MEMORY_SUMMARY_LABELS, MEMORY_TEXT_LIMIT, type MemoryClearPreview, type MemoryConflictPreview, type MemoryPolicyView } from "@myagent/protocol-sdk";
import {
  activeConflict, filterMemories, MEMORY_CONTENT_LIMIT, memoryOwner, memorySource,
  type ManagedMemory, type MemoryPatch, type MemoryScopeFilter, type MemorySourceFilter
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
    options?: { confirmedGlobal?: boolean; validUntil?: number | null }) => Promise<unknown>;
  onUpdate: (id: string, patch: MemoryPatch, expectedRevision: number) => Promise<unknown>;
  onDelete: (id: string, expectedRevision: number) => Promise<unknown>;
  allowClear?: boolean;
}

const PAGE_SIZE = 30;
const ICON_BUTTON = "oc-button oc-button--icon size-7 shrink-0 disabled:opacity-50";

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
  return <label className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-fg-muted">
    {t("memory.validUntil")}
    <input className="oc-field min-w-0 max-w-full px-2 py-1 text-xs" type="datetime-local" value={value}
      disabled={disabled} onChange={event => onChange(event.target.value)} />
  </label>;
}

function MemorySession({ memories: initial, projects, bots, connected, ready, loadError, onRefresh, onAdd, onUpdate, onDelete,
  allowClear, onPreviewClear, onClear, policy, currentProject }: MemoryManagerProps) {
  const { lang, t } = useI18n();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<MemoryScopeFilter>("all");
  const [source, setSource] = useState<MemorySourceFilter>("all");
  const [pinned, setPinned] = useState(false);
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  const paging = policy?.paging === true;
  const pages = useMemoryPages(paging && ready && connected && !loadError ? policy?.sessionId : undefined, initial, {
    query, pinned: pinned || undefined, conflicted: conflictsOnly || undefined,
    scope: scope === "all" ? undefined : scope,
    source: source === "all" || source === "unknown" ? undefined : source,
    projectPath: scope === "project" && projectFilter || undefined
  });
  const memories = pages.page?.records ?? initial;
  const total = pages.page?.total ?? initial.length;
  const listReady = ready && connected && !loadError && (!paging || !!pages.page);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [add, setAdd] = useState<{
    content: string; scope: ManagedMemory["scope"]; projectPath: string; botId: string;
    confirmedGlobal: boolean; expiry: string;
  } | null>(null);
  const [edit, setEdit] = useState<{ id: string; content: string; updatedAt: number; expiry: string } | null>(null);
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
  const filtered = useMemo(() => paging ? memories : filterMemories(showConflicts ? conflicts : memories, { query, scope, source, pinned }, owners),
    [paging, memories, conflicts, showConflicts, query, scope, source, pinned, owners]);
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
  const goFirst = () => setLimit(PAGE_SIZE);
  const resetFilters = (onlyConflicts: boolean) => {
    setQuery(""); setScope("all"); setProjectFilter(""); setSource("all"); setPinned(false); setConflictsOnly(onlyConflicts); goFirst();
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
      projectPath: currentPath ?? "", botId: "", confirmedGlobal: false, expiry: "" });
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

  return (
    <section aria-label={t("personalization.memories")} className="flex min-w-0 flex-col gap-2" data-memory-manager data-editing={Boolean(add || edit)}>
      <ProjectGuidanceControls projects={projects} connected={connected} />
      <p className="m-0 text-xs leading-relaxed text-fg-muted">{t("memory.scopeHelp")}</p>
      {policy?.projectionState && policy.projectionState !== "in_sync" && <Note>
        {t(policy.memoryEnabled ? "memory.projectionOn" : "memory.projectionOff")}
      </Note>}
      {policy?.memoryEnabled === false && <Note>{t("memory.paused")}</Note>}
      {connected && ready && !loadError && policy?.memoryEnabled !== false && <>
        <MemoryCandidateReview connected={connected} sessionId={policy?.sessionId} projects={projects}
          onMemorySaved={onRefresh} memories={initial} paging={paging} />
        {projects.length > 0 && <MemorySummarySettings projects={projects} />}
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
      <div className="flex flex-wrap gap-1.5">
        <label className="oc-field flex min-w-40 flex-1 items-center gap-2 px-2.5">
          <Search size={14} className="shrink-0 text-fg-faint" aria-hidden />
          <input type="search" maxLength={paging ? 512 : undefined} aria-label={t(paging ? "memory.searchPaged" : "memory.search")}
            placeholder={t(paging ? "memory.searchPaged" : "memory.search")}
            className="oc-field-inner min-w-0 flex-1 py-1.5 text-xs text-fg" value={query}
            onChange={event => { setQuery(event.target.value); goFirst(); }} />
        </label>
        <Select label={t("memory.scopeFilter")} value={scope} onChange={value => { setScope(value as MemoryScopeFilter); goFirst(); }}
          options={[["all", t("memory.allScopes")], ["global", scopeLabel("global")], ["project", scopeLabel("project")], ["bot", scopeLabel("bot")]]} />
        {paging && scope === "project" && <Select label={t("memory.project")} value={projectFilter}
          onChange={path => { setProjectFilter(path); goFirst(); }}
          options={[["", t("memory.allProjects")], ...projects.map(project => [project.path, project.name || project.path] as [string, string])]} />}
        <Select label={t("memory.sourceFilter")} value={source} onChange={value => { setSource(value as MemorySourceFilter); goFirst(); }}
          options={[["all", t("memory.allSources")], ["manual", sourceLabel("manual")], ["automatic", sourceLabel("automatic")], ...(paging ? [] : [["unknown", sourceLabel("unknown")] as [string, string]])]} />
        {hasPin && <label className="flex items-center gap-1.5 px-1 text-xs text-fg-muted">
          <input type="checkbox" checked={pinned} onChange={event => { setPinned(event.target.checked); goFirst(); }} />
          {t("memory.pinnedOnly")}
        </label>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-[3ch] flex-1 text-xs tabular-nums text-fg-muted" aria-live="polite">
          {listReady ? t("memory.count", { matches: pages.page?.matches ?? filtered.length, total })
            : connected && !message ? t("common.loading") : ""}
        </span>
        <Button onClick={() => void perform("refresh", onRefresh)} disabled={!connected || busy !== null} busy={busy === "refresh"}>
          {busy !== "refresh" && <RefreshCw size={13} aria-hidden />}
          {t("common.refresh")}
        </Button>
        {!add && <Button variant="primary" disabled={!canMutate} onClick={showAdd}>
          <Plus size={13} aria-hidden />{t("memory.add")}
        </Button>}
      </div>
      {add && <div className="grid gap-2 rounded-xl bg-subtle p-2.5" aria-label={t("memory.add")}>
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
                  validUntil: add.expiry ? new Date(add.expiry).getTime() : undefined });
              setAdd(null); resetFilters(false);
              setStatus(t("memory.saved"));
            })}>{t("common.save")}</Button>
        </div>
        {add.scope === "global" && <label className="flex items-center gap-2 text-xs text-fg">
          <input type="checkbox" checked={add.confirmedGlobal} disabled={!canMutate}
            onChange={event => setAdd({ ...add, confirmedGlobal: event.target.checked })} />
          {t("memory.globalConfirm")}
        </label>}
        {policy && <ExpiryInput value={add.expiry} onChange={expiry => setAdd({ ...add, expiry })} disabled={!canMutate} />}
        {add.scope === "project" && <Note>{t("memory.projectRuleHelp")}</Note>}
      </div>}
      {message && <p className="m-0 break-words text-xs text-red" role="alert">{message}</p>}
      {status && <p className="m-0 text-xs text-green" role="status">{status}</p>}
      {listReady && filtered.length === 0 && <Note>{t(total === 0 ? "memory.empty" : "memory.noResults")}</Note>}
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
          const pinLabel = t(memory.pinned ? "memory.unpin" : "memory.pin");
          return (
            <li key={memory.id} data-memory-scope={memory.scope} data-memory-source={memorySource(memory)}
              className="grid min-w-0 grid-cols-1 gap-1 rounded-lg px-2.5 py-2.5 hover:bg-subtle">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
                <span className="font-semibold">{scopeLabel(memory.scope)}</span>
                {owner && <span className="max-w-[18rem] truncate" title={memory.projectPath ?? owner}>{owner}</span>}
                <span className="rounded-md bg-active px-1.5 py-0.5">{sourceLabel(memorySource(memory))}</span>
                {topic && <span data-memory-conflict className="rounded-md bg-amber-bg px-1.5 py-0.5 font-medium text-amber">
                  {t("memory.conflict.paused", { topic: lang === "en" ? MEMORY_SUMMARY_LABELS[topic] ?? topic : topic })}
                </span>}
                {superseded && <span data-memory-superseded className="rounded-md bg-subtle px-1.5 py-0.5 font-medium"
                  title={t("memory.proof.inactive")}>{t("memory.proof.superseded")}</span>}
                {!superseded && inactive && <span className="rounded-md bg-subtle px-1.5 py-0.5">
                  {t(expired || memory.state === "stale" ? "memory.stale" : "memory.disabled")}
                </span>}
                {memory.validUntil != null && <span>{t("memory.expires", { date: new Date(memory.validUntil).toLocaleString(lang) })}</span>}
                {memory.pinned === true && <span className="flex items-center gap-1 text-blue"><Pin size={10} aria-hidden />{t("memory.pinned")}</span>}
                <span className="flex-1" />
                {topic && policy?.resolveConflict && !editing && !inactive &&
                  <Button disabled={!canMutate} onClick={() => void perform(memory.id, async () => {
                    const group = await previewConflict(policy, memory);
                    setDecision({ target: memory, group, generation: initial });
                  })}>{t("memory.conflict.choose")}</Button>}
                {policy && !superseded && !editing && <>
                  <button type="button" className="oc-button oc-button--subtle text-xs" disabled={!canMutate}
                    onClick={() => void perform(memory.id, async () => {
                      await onUpdate(memory.id, { status: inactive ? "active" : "disabled", ...(expired && { validUntil: null }) }, memory.updatedAt);
                      setStatus(t("memory.saved"));
                    })}>{t(expired ? "memory.renew" : inactive ? "memory.resume" : "memory.disable")}</button>
                  {!inactive && <button type="button" className="oc-button oc-button--subtle text-xs" disabled={!canMutate}
                    onClick={() => void perform(memory.id, async () => {
                      await onUpdate(memory.id, { status: "stale" }, memory.updatedAt);
                      setStatus(t("memory.saved"));
                    })}>{t("memory.markStale")}</button>}
                </>}
                {!superseded && !editing && typeof memory.pinned === "boolean" && <button type="button" title={pinLabel} aria-label={pinLabel}
                  aria-pressed={memory.pinned} className={ICON_BUTTON} disabled={!canMutate}
                  onClick={() => void perform(memory.id, async () => {
                    await onUpdate(memory.id, { pinned: !memory.pinned }, memory.updatedAt);
                    setStatus(t(memory.pinned ? "memory.unpinned" : "memory.pinned"));
                  })}>{memory.pinned ? <PinOff size={13} /> : <Pin size={13} />}</button>}
                {!superseded && !editing && <button type="button" title={t("memory.edit")} aria-label={t("memory.edit")}
                  className={ICON_BUTTON} disabled={!canMutate}
                  onClick={() => { setAdd(null); setDeleting(null); setEdit({ id: memory.id, content: memory.content,
                    updatedAt: memory.updatedAt, expiry: expiryField(memory.validUntil) }); }}>
                  <Pencil size={13} />
                </button>}
                <button type="button" title={t("memory.delete")} aria-label={t("memory.delete")}
                  className={ICON_BUTTON} disabled={!canDelete}
                  onClick={() => { setError(null); setDeleting(memory); }}><Trash2 size={13} /></button>
              </div>
              {editing ? (
                <>
                  <TextArea aria-label={t("memory.edit")} rows={3} value={edit.content} autoFocus disabled={!canMutate}
                    onChange={event => setEdit({ ...edit, content: event.target.value })} />
                  {policy && <ExpiryInput value={edit.expiry} onChange={expiry => setEdit({ ...edit, expiry })} disabled={!canMutate} />}
                  {editChanged && <Note>{t("memory.recordChanged")}</Note>}
                  {topic && <Note>{t("memory.conflict.edited")}</Note>}
                  <div className="flex items-center justify-end gap-2">
                    <span className={`mr-auto text-xs tabular-nums ${lengthOf(edit.content) > contentLimit ? "text-red" : "text-fg-muted"}`}>
                      {lengthOf(edit.content)}/{contentLimit}
                    </span>
                    <Button disabled={busy === memory.id} onClick={() => setEdit(null)}>{t("common.cancel")}</Button>
                    <Button variant="primary" busy={busy === memory.id} disabled={!canMutate || !valid(edit.content) || editChanged || (!expiryChanged && edit.content.trim() === memory.content)}
                      onClick={() => void perform(memory.id, async () => {
                        await onUpdate(memory.id, { content: edit.content.trim(), ...(expiryChanged &&
                          { validUntil: edit.expiry ? new Date(edit.expiry).getTime() : null }) }, edit.updatedAt);
                        setEdit(null); setStatus(t("memory.saved"));
                      })}>{t("common.save")}</Button>
                  </div>
                </>
              ) : <p className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed text-fg [overflow-wrap:anywhere]">{memory.content}</p>}
              {evidence && <MemoryEvidenceDetails evidence={evidence} />}
              {!evidence?.sources && origin && <span className="break-all text-[10.5px] text-fg-muted">{origin}</span>}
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
      {hasPin && <Note>{t("memory.pinHelp")}</Note>}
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
    </section>
  );
}
