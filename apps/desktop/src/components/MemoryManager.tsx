import React, { useMemo, useRef, useState } from "react";
import { Pencil, Pin, PinOff, Plus, RefreshCw, Search, Trash2, TriangleAlert } from "lucide-react";
import { MEMORY_SUMMARY_LABELS } from "@myagent/protocol-sdk";
import {
  activeConflict, filterMemories, MEMORY_CONTENT_LIMIT, memoryOwner, memorySource,
  type ManagedMemory, type MemoryPatch, type MemoryScopeFilter, type MemorySourceFilter
} from "../lib/memory-manager";
import type { BotInfo, ProjectInfo } from "../lib/workspace-types";
import { useI18n } from "../lib/i18n";
import { ProjectGuidanceControls } from "./ProjectGuidanceControls";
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
  onRefresh: () => Promise<void>;
  onAdd: (content: string, scope: ManagedMemory["scope"], projectPath?: string, botId?: string) => Promise<unknown>;
  onUpdate: (id: string, patch: MemoryPatch) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  allowClear?: boolean;
}

const PAGE_SIZE = 30;
const ICON_BUTTON = "oc-button oc-button--icon size-7 shrink-0 disabled:opacity-50";

export function MemoryManager({ memories, projects, bots, connected, ready, loadError, onRefresh, onAdd, onUpdate, onDelete, allowClear }: MemoryManagerProps) {
  const { lang, t } = useI18n();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<MemoryScopeFilter>("all");
  const [source, setSource] = useState<MemorySourceFilter>("all");
  const [pinned, setPinned] = useState(false);
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [add, setAdd] = useState<{
    content: string; scope: ManagedMemory["scope"]; projectPath: string; botId: string;
  } | null>(null);
  const [edit, setEdit] = useState<{ id: string; content: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [clearCount, setClearCount] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const running = useRef(false);
  const clearSnapshot = useRef<string[] | null>(null);
  const owners = useMemo(() => ({
    projects: new Map(projects.map(project => [project.path, project.name])),
    bots: new Map(bots.map(bot => [bot.id, bot.name]))
  }), [projects, bots]);
  const conflicts = useMemo(() => connected && ready && !loadError ? memories.filter(activeConflict) : [],
    [memories, connected, ready, loadError]);
  const showConflicts = conflictsOnly && conflicts.length > 0;
  const filtered = useMemo(() => filterMemories(showConflicts ? conflicts : memories, { query, scope, source, pinned }, owners),
    [memories, conflicts, showConflicts, query, scope, source, pinned, owners]);
  const canMutate = connected && ready && busy === null;
  const message = error ?? loadError;
  const hasPin = memories.some(memory => typeof memory.pinned === "boolean");
  const clearChanged = clearCount !== null && (memories.length !== clearCount ||
    memories.some(memory => !clearSnapshot.current?.includes(memory.id)));
  const selectedProject = add?.scope === "project" && projects.some(project => project.path === add.projectPath);
  const selectedBot = add?.scope === "bot" && bots.some(bot => bot.id === add.botId);
  // Match the sidecar's validated input length, including UTF-16 surrogate pairs.
  const lengthOf = (content: string) => content.trim().length;
  const valid = (content: string) => lengthOf(content) > 0 && lengthOf(content) <= MEMORY_CONTENT_LIMIT;
  const scopeLabel = (value: ManagedMemory["scope"]) => t(`personalization.scope.${value}`);
  const sourceLabel = (value: Exclude<MemorySourceFilter, "all">) => t(`memory.source.${value}`);
  const goFirst = () => setLimit(PAGE_SIZE);
  const resetFilters = (onlyConflicts: boolean) => {
    setQuery(""); setScope("all"); setSource("all"); setPinned(false); setConflictsOnly(onlyConflicts); goFirst();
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
    setAdd({ content: "", scope: "global", projectPath: projects[0]?.path ?? "", botId: bots[0]?.id ?? "" });
  }

  async function clearAll() {
    // Delete exactly the entries presented when confirmed. A concurrently added
    // entry is not in this snapshot, and a failed write never reports success.
    const snapshot = clearSnapshot.current;
    if (!snapshot || clearChanged) return;
    clearSnapshot.current = null;
    setClearCount(null);
    await perform("clear", async () => {
      let deleted = 0;
      try {
        for (const id of snapshot) {
          await onDelete(id);
          deleted++;
        }
      } catch (err) {
        void onRefresh().catch(() => undefined);
        throw new Error(t("memory.clearPartial", { deleted, remaining: snapshot.length - deleted,
          error: err instanceof Error ? err.message : String(err) }));
      }
      setStatus(t("memory.cleared", { count: deleted }));
    });
  }

  return (
    <section aria-label={t("personalization.memories")} className="flex min-w-0 flex-col gap-2" data-memory-manager data-editing={Boolean(add || edit)}>
      <ProjectGuidanceControls projects={projects} connected={connected} />
      <p className="m-0 text-xs leading-relaxed text-fg-muted">{t("memory.scopeHelp")}</p>
      <MemoryCandidateReview connected={connected} projects={projects} onMemorySaved={onRefresh}
        memories={ready && !loadError ? memories : []} />
      {connected && projects.length > 0 && <MemorySummarySettings projects={projects} />}
      {!connected && <Note>{t("memory.offline")}</Note>}
      {conflicts.length > 0 && <div data-memory-conflict-notice className="flex flex-wrap items-start gap-2 rounded-lg bg-amber-bg px-2.5 py-2 text-xs leading-relaxed">
        <TriangleAlert size={14} className="mt-0.5 text-amber" aria-hidden />
        <div className="min-w-0 flex-1 basis-52">
          <span className="font-medium text-amber">{t("memory.conflict.count", { count: conflicts.length })}</span>
          <p className="m-0">{t("memory.conflict.help")}</p>
        </div>
        <Button onClick={() => resetFilters(!showConflicts)}>
          {t(showConflicts ? "memory.conflict.showAll" : "memory.conflict.filter")}
        </Button>
      </div>}
      <div className="flex flex-wrap gap-1.5">
        <label className="oc-field flex min-w-40 flex-1 items-center gap-2 px-2.5">
          <Search size={14} className="shrink-0 text-fg-faint" aria-hidden />
          <input type="search" aria-label={t("memory.search")} placeholder={t("memory.search")}
            className="oc-field-inner min-w-0 flex-1 py-1.5 text-xs text-fg" value={query}
            onChange={event => { setQuery(event.target.value); goFirst(); }} />
        </label>
        <Select label={t("memory.scopeFilter")} value={scope} onChange={value => { setScope(value as MemoryScopeFilter); goFirst(); }}
          options={[["all", t("memory.allScopes")], ["global", scopeLabel("global")], ["project", scopeLabel("project")], ["bot", scopeLabel("bot")]]} />
        <Select label={t("memory.sourceFilter")} value={source} onChange={value => { setSource(value as MemorySourceFilter); goFirst(); }}
          options={[["all", t("memory.allSources")], ["manual", sourceLabel("manual")], ["automatic", sourceLabel("automatic")], ["unknown", sourceLabel("unknown")]]} />
        {hasPin && <label className="flex items-center gap-1.5 px-1 text-xs text-fg-muted">
          <input type="checkbox" checked={pinned} onChange={event => { setPinned(event.target.checked); goFirst(); }} />
          {t("memory.pinnedOnly")}
        </label>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-[3ch] flex-1 text-xs tabular-nums text-fg-muted" aria-live="polite">
          {ready ? t("memory.count", { matches: filtered.length, total: memories.length })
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
            onChange={value => setAdd({ ...add, scope: value as ManagedMemory["scope"] })}
            options={[["global", scopeLabel("global")], ["project", scopeLabel("project")], ["bot", scopeLabel("bot")]]} />
          {add.scope === "project" && <Select label={t("memory.project")} value={add.projectPath} disabled={!canMutate}
            onChange={projectPath => setAdd({ ...add, projectPath })}
            options={[["", t("memory.chooseProject")], ...projects.map(project => [project.path, project.name || project.path] as [string, string])]} />}
          {add.scope === "bot" && <Select label={t("memory.bot")} value={add.botId} disabled={!canMutate}
            onChange={botId => setAdd({ ...add, botId })}
            options={[["", t("memory.chooseBot")], ...bots.map(bot => [bot.id, bot.name] as [string, string])]} />}
          <span className={`ml-auto text-xs tabular-nums ${lengthOf(add.content) > MEMORY_CONTENT_LIMIT ? "text-red" : "text-fg-muted"}`}>
            {lengthOf(add.content)}/{MEMORY_CONTENT_LIMIT}
          </span>
          <Button disabled={busy === "add"} onClick={() => setAdd(null)}>{t("common.cancel")}</Button>
          <Button variant="primary" busy={busy === "add"}
            disabled={!canMutate || !valid(add.content) || (add.scope === "project" && !selectedProject) || (add.scope === "bot" && !selectedBot)}
            onClick={() => void perform("add", async () => {
              await onAdd(add.content.trim(), add.scope, add.scope === "project" ? add.projectPath : undefined,
                add.scope === "bot" ? add.botId : undefined);
              setAdd(null); resetFilters(false);
              setStatus(t("memory.saved"));
            })}>{t("common.save")}</Button>
        </div>
        {add.scope === "project" && <Note>{t("memory.projectRuleHelp")}</Note>}
      </div>}
      {message && <p className="m-0 break-words text-xs text-red" role="alert">{message}</p>}
      {status && <p className="m-0 text-xs text-green" role="status">{status}</p>}
      {ready && filtered.length === 0 && <Note>{t(memories.length === 0 ? "memory.empty" : "memory.noResults")}</Note>}
      <ul className="m-0 list-none p-0">
        {filtered.slice(0, limit).map(memory => {
          const evidence = connected && ready && !loadError && memory.scope === "project" && memory.projectPath && memory.botId === null
            ? projectEvidence(memory.provenance) : undefined;
          const topic = evidence?.conflict?.topic;
          const superseded = Boolean(evidence?.supersededAt);
          const editing = !superseded && edit?.id === memory.id;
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
                {memory.pinned === true && <span className="flex items-center gap-1 text-blue"><Pin size={10} aria-hidden />{t("memory.pinned")}</span>}
                <span className="flex-1" />
                {!superseded && typeof memory.pinned === "boolean" && <button type="button" title={pinLabel} aria-label={pinLabel}
                  aria-pressed={memory.pinned} className={ICON_BUTTON} disabled={!canMutate}
                  onClick={() => void perform(memory.id, async () => {
                    await onUpdate(memory.id, { pinned: !memory.pinned });
                    setStatus(t(memory.pinned ? "memory.unpinned" : "memory.pinned"));
                  })}>{memory.pinned ? <PinOff size={13} /> : <Pin size={13} />}</button>}
                {!superseded && !editing && <button type="button" title={t("memory.edit")} aria-label={t("memory.edit")}
                  className={ICON_BUTTON} disabled={!canMutate}
                  onClick={() => { setAdd(null); setDeleting(null); setEdit({ id: memory.id, content: memory.content }); }}>
                  <Pencil size={13} />
                </button>}
                <button type="button" title={t("memory.delete")} aria-label={t("memory.delete")}
                  className={ICON_BUTTON} disabled={!canMutate}
                  onClick={() => setDeleting(memory.id)}><Trash2 size={13} /></button>
              </div>
              {editing ? (
                <>
                  <TextArea aria-label={t("memory.edit")} rows={3} value={edit.content} autoFocus disabled={!canMutate}
                    onChange={event => setEdit({ ...edit, content: event.target.value })} />
                  {topic && <Note>{t("memory.conflict.edited")}</Note>}
                  <div className="flex items-center justify-end gap-2">
                    <span className={`mr-auto text-xs tabular-nums ${lengthOf(edit.content) > MEMORY_CONTENT_LIMIT ? "text-red" : "text-fg-muted"}`}>
                      {lengthOf(edit.content)}/{MEMORY_CONTENT_LIMIT}
                    </span>
                    <Button disabled={busy === memory.id} onClick={() => setEdit(null)}>{t("common.cancel")}</Button>
                    <Button variant="primary" busy={busy === memory.id} disabled={!canMutate || !valid(edit.content) || edit.content.trim() === memory.content}
                      onClick={() => void perform(memory.id, async () => {
                        await onUpdate(memory.id, { content: edit.content.trim() });
                        setEdit(null); setStatus(t("memory.saved"));
                      })}>{t("common.save")}</Button>
                  </div>
                </>
              ) : <p className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed text-fg [overflow-wrap:anywhere]">{memory.content}</p>}
              {evidence && <MemoryEvidenceDetails evidence={evidence} />}
              {!evidence?.sources && origin && <span className="break-all text-[10.5px] text-fg-muted">{origin}</span>}
              {deleting === memory.id && <div className="flex flex-wrap items-center justify-end gap-2" onKeyDown={event => {
                if (event.key === "Escape") { event.stopPropagation(); setDeleting(null); }
              }}>
                <span className="mr-auto text-xs text-fg-muted">{t("memory.deleteHint")}</span>
                <Button onClick={() => setDeleting(null)} disabled={busy === memory.id}>{t("common.cancel")}</Button>
                <Button variant="danger" disabled={!canMutate} busy={busy === memory.id}
                  onClick={() => void perform(memory.id, async () => {
                    await onDelete(memory.id);
                    if (edit?.id === memory.id) setEdit(null);
                    setDeleting(null); setStatus(t("memory.deleted"));
                  })}>{t("memory.confirmDelete")}</Button>
              </div>}
            </li>
          );
        })}
      </ul>
      {limit < filtered.length && <Button onClick={() => setLimit(limit + PAGE_SIZE)}>{t("memory.more")}</Button>}
      {hasPin && <Note>{t("memory.pinHelp")}</Note>}
      {allowClear && memories.length > 0 && <div className="mt-1 flex flex-wrap items-center justify-end gap-2" onKeyDown={event => {
        if (event.key === "Escape" && clearCount !== null) { event.stopPropagation(); setClearCount(null); }
      }}>
        {clearCount === null ? (
          <Button variant="danger" onClick={() => {
            clearSnapshot.current = memories.map(memory => memory.id);
            setClearCount(memories.length);
          }} disabled={!canMutate} busy={busy === "clear"}>
            {t("personalization.clearMemories")}
          </Button>
        ) : (
          <>
            <span className="mr-auto text-xs text-fg-muted">{clearChanged ? t("memory.clearChanged")
              : t("memory.clearHint", { count: clearCount })}</span>
            <Button onClick={() => setClearCount(null)}>{t("common.cancel")}</Button>
            <Button variant="danger" disabled={!canMutate || clearChanged}
              onClick={() => void clearAll()}>{t("personalization.clearMemoriesConfirm")}</Button>
          </>
        )}
      </div>}
    </section>
  );
}
