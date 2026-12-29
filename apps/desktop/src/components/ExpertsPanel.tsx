import { RadioGroup } from "radix-ui";
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, CircleCheck, Ellipsis, ShieldCheck, SlidersHorizontal, UserPlus, ChevronRight, Copy, Download, FileText, Loader2, Pencil, Plus, Power, RefreshCw, RotateCcw, Search, Shapes, Trash2, Upload, UsersRound, X } from "lucide-react";
import { EXPERT_DOMAINS, type BotInfo, type ExpertConfig, type ExpertExportFile, type ExpertImportResult } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";
import { readBotExpert } from "../lib/bot-identity";
import { useDialogFocus } from "../lib/dialog-focus";
import {
  DEFAULT_EXPERT_FILTERS, expertDraft, expertSaveInput, filterExpertLibrary, selectExpertByOffset,
  type ExpertDraft, type ExpertFilters, type ExpertSaveIssue
} from "../lib/expert-editor";
import { readExpertPackage, saveExpertPackage } from "../lib/expert-package";
import { groupExpertsByDomain } from "../lib/expert-groups";
import { Button, Select } from "./settings/primitives";
import { BotAvatar } from "./BotAvatar";
import { TeamDialog, TeamNavigation, TeamPopover } from "./TeamNavigation";
import { ExpertEditor } from "./ExpertEditor";

export interface ExpertsPanelProps {
  experts: ExpertConfig[];
  connected?: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
  onSave: (input: unknown) => Promise<ExpertConfig>;
  onDelete: (id: string) => Promise<void>;
  onSetEnabled: (id: string, enabled: boolean) => Promise<void>;
  onDuplicate: (id: string) => Promise<ExpertConfig>;
  onResetBuiltin: (id: string) => Promise<ExpertConfig>;
  onExport: (ids?: string[]) => Promise<{ files: ExpertExportFile[] }>;
  onImport: (files: ExpertExportFile[]) => Promise<ExpertImportResult>;
}

type Editor = { original?: ExpertConfig; initial: ExpertDraft; draft: ExpertDraft };
type Confirm = { op: "discard" | "close" } | { op: "delete" | "reset" | "disable"; expert: ExpertConfig };
type Action = "refresh" | "save" | "toggle" | "duplicate" | "reset" | "delete" | "export" | "pick" | "import";

const ICON = "oc-button oc-button--icon";
const LABEL = "m-0 text-[12px] font-semibold text-fg";
const META = "m-0 text-[13px] leading-relaxed text-fg-muted";

export function ExpertsPanel({
  initialExpertId, onShowMembers, onPrefill, members, experts, connected = true, onClose, onRefresh, onSave, onDelete, onSetEnabled, onDuplicate, onResetBuiltin, onExport, onImport
}: ExpertsPanelProps & {
  initialExpertId?: string; members?: BotInfo[]; onShowMembers?: (id?: string) => void;
  onPrefill?: (name: string, description: string) => void;
}) {
  const { t } = useI18n();
  const HeaderIcon = onShowMembers ? UsersRound : Shapes;
  const [filters, setFilters] = useState<ExpertFilters>(DEFAULT_EXPERT_FILTERS);
  const [requested, setRequested] = useState<string | null>(initialExpertId ?? null);
  const [mobileDetail, setMobileDetail] = useState(Boolean(initialExpertId));
  const [editor, setEditor] = useState<Editor | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [importFiles, setImportFiles] = useState<ExpertExportFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issue, setIssue] = useState<ExpertSaveIssue | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editSection, setEditSection] = useState<"basic" | "permissions">("basic");
  const [scope, setScope] = useState<"current" | "all" | null>(null);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const search = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const rightPane = useRef<HTMLElement>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const labelledBy = useId();
  const detailId = useId();
  const modalIsLocked = pending !== null || scope !== null || confirm !== null || importFiles !== null;
  const inconsistentDraft = editor ? JSON.stringify(editor.initial) !== JSON.stringify(editor.draft) : false;
  const disabled = !connected || modalIsLocked;
  const visible = useMemo(() => filterExpertLibrary(experts, filters), [experts, filters]);
  const groups = useMemo(() => groupExpertsByDomain(visible), [visible]);
  const orderedIds = useMemo(() => groups.flatMap(group => group.experts.map(expert => expert.id)), [groups]);
  const selectedId = requested && orderedIds.includes(requested) ? requested : orderedIds[0] ?? null;
  const selected = visible.find(expert => expert.id === selectedId);
  const linkedMembers = members?.filter(bot => readBotExpert(bot).expertId === selectedId) ?? [];
  const filtered = filters.source !== "all" || filters.state !== "all" || filters.domain !== "all";
  const editorTitle = editor?.original ? t("expertLibrary.editTitle", { name: editor.original.name }) : t("expertLibrary.create");

  const handleClose = () => {
    if (busyRef.current) return;
    if (scope) { setScope(null); return; }
    if (confirm) { setConfirm(null); return; }
    if (importFiles) { setImportFiles(null); return; }
    if (inconsistentDraft) setConfirm({ op: "close" });
    else onClose();
  };
  const dialogRef = useDialogFocus({ onClose: handleClose, initialFocus: initialExpertId ? "[data-expert-heading]" : "input[type=search]" });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (editor && editSection === "basic") rightPane.current?.querySelector<HTMLElement>("[data-expert-editor-name]")?.focus({ preventScroll: true });
    if (rightPane.current) rightPane.current.scrollTop = 0;
  }, [editor?.original?.id, Boolean(editor), selectedId, editSection]);
  useEffect(() => { if (confirm) confirmCancel.current?.focus(); }, [confirm]);


  function pick(id: string) {
    setRequested(id);
    setMobileDetail(true);
    setError(null);
  }

  function clearFilters() { setFilters(DEFAULT_EXPERT_FILTERS); }
  function beginEdit(expert?: ExpertConfig) {
    const initial = expertDraft(expert);
    setIssue(null);
    setEditSection("basic");
    setEditor({ original: expert, initial, draft: initial });
    setMobileDetail(true);
    setError(null);
    setNotice(null);
  }
  function endEdit() {
    setEditor(null);
    setError(null);
    window.requestAnimationFrame(() => {
      if (selectedId && rowRefs.current.get(selectedId)?.getClientRects().length) rowRefs.current.get(selectedId)?.focus();
      else dialogRef.current?.querySelector<HTMLButtonElement>("[data-expert-detail-edit]")?.focus();
    });
  }
  function backFromEditor() {
    if (busyRef.current) return;
    if (inconsistentDraft) setConfirm({ op: "discard" });
    else endEdit();
  }

  async function run(action: Action, task: () => Promise<void>) {
    if (busyRef.current || !connected) return;
    busyRef.current = true;
    setPending(action);
    setError(null);
    setNotice(null);
    try {
      await task();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      if (mounted.current) setPending(null);
    }
  }

  const save = () => {
    if (!editor) return;
    const result = expertSaveInput(editor.draft, editor.original, new Set(experts.map(expert => expert.id)));
    if ("issue" in result) {
      setIssue(result.issue);
      setEditSection(result.issue === "temperature" ? "permissions" : "basic");
      setError(t(`expertLibrary.invalid.${result.issue}`));
      requestAnimationFrame(() => rightPane.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    return run("save", async () => {
      const saved = await onSave(result.input);
      if (!mounted.current) return;
      clearFilters();
      pick(saved.id);
      setEditor(null);
      setNotice(t("expertLibrary.saved", { name: saved.name }));
    });
  };

  const duplicate = (expert: ExpertConfig, edit: boolean) => run("duplicate", async () => {
    const copy = await onDuplicate(expert.id);
    if (!mounted.current) return;
    clearFilters();
    pick(copy.id);
    if (edit) beginEdit(copy);
    setNotice(t("expertLibrary.copied", { name: copy.name }));
  });

  const exportFiles = (ids?: string[]) => run("export", async () => {
    const { files } = await onExport(ids);
    if (!files.length) throw new Error(t("expertLibrary.emptyExport"));
    const saved = await saveExpertPackage(files);
    if (mounted.current && saved !== "cancelled") setNotice(t(saved === "saved" ? "expertLibrary.exportSaved" : "expertLibrary.exportDownload", { count: files.length }));
  });

  const finishImport = () => {
    if (!importFiles) return;
    return run("import", async () => {
      const result = await onImport(importFiles);
      if (!mounted.current) return;
      setImportFiles(null);
      clearFilters();
      if (result.imported[0]) pick(result.imported[0]);
      setNotice(t("expertLibrary.importResult", { imported: result.imported.length, skipped: result.skipped.length }));
      if (result.skipped.length) setError(result.skipped.map(item => `${item.fileName}: ${item.reason}`).join("\n"));
    });
  };

  const toggle = (expert: ExpertConfig) => run("toggle", async () => {
    await onSetEnabled(expert.id, !expert.enabled);
    if (mounted.current) setNotice(t(expert.enabled ? "expertLibrary.turnedOff" : "expertLibrary.turnedOn", { name: expert.name }));
  });

  const confirmAction = () => {
    if (!confirm || busyRef.current) return;
    const item = confirm;
    setConfirm(null);
    if (item.op === "close") { onClose(); return; }
    if (item.op === "discard") { endEdit(); return; }
    if (!("expert" in item)) return;
    if (item.op === "disable") { void toggle(item.expert); return; }
    void run(item.op, async () => {
      if (item.op === "reset") {
        const saved = await onResetBuiltin(item.expert.id);
        if (!mounted.current) return;
        pick(saved.id);
        setNotice(t("expertLibrary.resetDone", { name: saved.name }));
      } else {
        await onDelete(item.expert.id);
        if (!mounted.current) return;
        setRequested(null);
        setNotice(t("expertLibrary.deleteDone", { name: item.expert.name }));
      }
    });
  };

  const setFilter = <K extends keyof ExpertFilters>(key: K, value: ExpertFilters[K]) => {
    setFilters(previous => ({ ...previous, [key]: value }));
    setError(null);
  };
  const sourceLabel = (expert: ExpertConfig) => t(`expertLibrary.source.${expert.source}`);
  const canEdit = selected && !selected.readOnly && selected.source !== "plugin";

  return <div className="oc-dialog-backdrop fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-5" role="presentation"
    onMouseDown={event => { if (event.target === event.currentTarget) handleClose(); }}>
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={labelledBy} data-experts-panel
      className={`oc-dialog-surface team-window ${editor ? "team-settings" : ""}`}>
      <header className="team-bar">
        {editor ? <>
          <button type="button" className={ICON} aria-label={t("expertLibrary.backToDetails")} disabled={Boolean(pending)} onClick={backFromEditor}><ArrowLeft size={18} /></button>
          <h2 id={labelledBy} className="min-w-0 truncate">{editorTitle}</h2>
        </> : <>
          <div className="team-title">
            <HeaderIcon size={21} aria-hidden /><h2 id={labelledBy}>{t(onShowMembers ? "nav.experts" : "expertLibrary.title")}</h2>
          </div>
          {onShowMembers && <TeamNavigation templates members={members?.length ?? 0} roles={experts.length}
            disabled={modalIsLocked} onSwitch={() => onShowMembers()} />}
        </>}
        <div className="team-actions">
          {!editor && <>
            <button type="button" aria-label={t("common.refresh")} title={t("common.refresh")} className={ICON}
              disabled={disabled} onClick={() => void run("refresh", async () => { await onRefresh(); })}>
              {pending === "refresh" ? <Loader2 size={15} className="motion-safe:animate-spin" /> : <RefreshCw size={15} />}
            </button>
            <TeamPopover label={t("team.transfer")} trigger={<Ellipsis size={17} />}>
              <button type="button" aria-label={t("expertLibrary.import")} disabled={disabled} onClick={() => file.current?.click()}>
                <Upload size={15} />{t("expertLibrary.import")}
              </button>
              <button type="button" disabled={disabled || !experts.length} onClick={() => setScope("all")}>
                <Download size={15} />{t("expertLibrary.exportAll")}
              </button>
            </TeamPopover>
            <Button variant="primary" disabled={disabled} onClick={() => beginEdit()}>
              <Plus size={14} aria-hidden />{t("expertLibrary.create")}
            </Button>
          </>}
          <button type="button" aria-label={t("common.close")} title={t("common.close")} className={ICON}
            disabled={pending !== null} onClick={handleClose}><X size={17} /></button>
        </div>
        <input ref={file} hidden type="file" multiple accept=".md,.json,text/markdown,application/json" aria-label={t("expertLibrary.import")}
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length) void run("pick", async () => { const parsed = await readExpertPackage(files); if (mounted.current) setImportFiles(parsed); });
          }} />
      </header>

      {!connected && <p className="m-0 px-4 py-2 text-xs text-amber sm:px-5" role="status">{t("expertLibrary.offline")}</p>}
      {notice && <p className="m-0 px-4 py-2 text-xs text-green sm:px-5" role="status">{notice}</p>}
      {error && !importFiles && <p className="m-0 max-h-24 overflow-auto whitespace-pre-wrap break-words px-4 py-2 text-xs text-red sm:px-5" role="alert">{error}</p>}

      <div className="relative flex min-h-0 min-w-0 flex-1">
      {editor ? <nav className="team-rail flex gap-1 px-3 py-5 max-[669px]:hidden" aria-label={editorTitle}>
        {(["basic", "permissions"] as const).map(key => <button type="button" key={key} className="team-row"
          aria-current={key === editSection ? "page" : undefined} onClick={() => setEditSection(key)}>
          {key === "basic" ? <FileText size={16} /> : <SlidersHorizontal size={16} />}{t(`team.${key}`)}
        </button>)}
      </nav> : <section aria-label={t("expertLibrary.results")}
        className={`team-rail ${mobileDetail ? "hidden" : "flex"}`} inert={modalIsLocked}>
        <div className="team-search">
          <label className="oc-field">
            <Search size={13} className="shrink-0 text-fg-muted" aria-hidden />
            <input ref={search} type="search" aria-label={t("expertLibrary.search")} placeholder={t("expertLibrary.searchPlaceholder")}
              className="oc-field-inner w-full min-w-0 text-xs" value={filters.query} onChange={event => setFilter("query", event.target.value)}
              onKeyDown={event => {
                if (event.key !== "ArrowDown" || !selectedId) return;
                event.preventDefault();
                rowRefs.current.get(selectedId)?.focus();
              }} />
          </label>
          <TeamPopover label={t("team.filter")} trigger={<SlidersHorizontal size={16} />}
            className={`${ICON} ${filtered ? "bg-active" : ""}`}>
          <div className="grid w-[196px] gap-2 p-2">
            <strong>{t("team.filter")}</strong>
            <span className="text-xs text-fg-muted">{t("expertLibrary.count", { enabled: visible.filter(item => item.enabled).length, total: visible.length })}</span>
            <Select label={t("expertLibrary.domain")} value={filters.domain}
              onChange={value => setFilter("domain", value as ExpertFilters["domain"])}
              className="w-full min-w-0 px-1" options={[["all", t("expertLibrary.allDomains")],
                ...EXPERT_DOMAINS.map(domain => [domain, t(`expertLibrary.domain.${domain}`)] as [string, string])]} />
            <Select label={t("expertLibrary.source")} value={filters.source}
              onChange={value => setFilter("source", value as ExpertFilters["source"])}
              className="w-full min-w-0 px-1" options={[["all", t("expertLibrary.allSources")],
                ...(["builtin", "custom", "plugin"] as const).map(source => [source, t(`expertLibrary.source.${source}`)] as [string, string])]} />
            <Select label={t("expertLibrary.state")} value={filters.state}
              onChange={value => setFilter("state", value as ExpertFilters["state"])}
              className="w-full min-w-0 px-1" options={[["all", t("expertLibrary.allStates")],
                ["enabled", t("expertLibrary.enabled")], ["disabled", t("expertLibrary.disabled")]]} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" className="team-link" data-keep-open onClick={clearFilters}>{t("expertLibrary.clearFilters")}</button>
              <button type="button" className="oc-button oc-button--primary">{t("team.apply")} ({visible.length})</button>
            </div>
          </div>
          </TeamPopover>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {groups.length ? groups.map(group => <section key={group.domain} aria-label={t(`expertLibrary.domain.${group.domain}`)} className="mb-2">
            <h3 className="team-group">
              {t(`expertLibrary.domain.${group.domain}`)}<span className="font-normal tabular-nums">{group.experts.length}</span>
            </h3>
            {group.experts.map(expert => <button key={expert.id} ref={node => { if (node) rowRefs.current.set(expert.id, node); else rowRefs.current.delete(expert.id); }}
              type="button" data-expert-select={expert.id} aria-controls={detailId}
              aria-current={selectedId === expert.id ? "true" : undefined}
              className="team-row mb-0.5" title={`${expert.name} · ${sourceLabel(expert)}`}
              onClick={() => pick(expert.id)}
              onKeyDown={event => {
                const id = selectExpertByOffset(orderedIds, expert.id, event.key);
                if (!id) return;
                event.preventDefault();
                setRequested(id);
                rowRefs.current.get(id)?.focus();
              }}>
              <span className="min-w-0 flex-1 truncate">{expert.name}</span>
              {!expert.enabled ? <small className="text-fg-muted">{t("expertLibrary.disabled")}</small> :
                expert.source !== "builtin" && <small className="text-fg-muted">{sourceLabel(expert)}</small>}
              {expert.id === selectedId && <Check size={14} aria-hidden />}
            </button>)}
          </section>) : <div className="px-2 py-5 text-xs text-fg-muted">
            {t(experts.length ? "expertLibrary.noMatches" : "expertLibrary.empty")}
            {experts.length > 0 && <button type="button" className="mt-2 block rounded text-xs text-blue hover:underline" onClick={clearFilters}>
              {t("expertLibrary.clearFilters")}
            </button>}
          </div>}
        </div>
      </section>}

      <section id={detailId} aria-label={t("expertLibrary.details")} className={`min-h-0 min-w-0 flex-1 flex-col min-[670px]:flex ${mobileDetail ? "flex" : "hidden"}`}
        inert={modalIsLocked}>
        {editor ? <nav className="team-tabs shrink-0 px-4 min-[670px]:hidden!">
          {(["basic","permissions"] as const).map(key => <button key={key} type="button" aria-current={editSection === key ? "page" : undefined}
            onClick={() => setEditSection(key)}>{t(`team.${key}`)}</button>)}
        </nav> : <div className="shrink-0 px-3 pt-2 min-[670px]:hidden">
          <button type="button" className="oc-button oc-button--compact" onClick={() => setMobileDetail(false)}>
            <ArrowLeft size={13} aria-hidden />{t("expertLibrary.backToList")}
          </button>
        </div>}
        <article ref={rightPane} className="min-h-0 flex-1 overflow-y-auto">
          {editor ? <div className="team-content pb-6!">
            <h3 className="m-0 mb-5 text-xl font-semibold">{t(`team.${editSection}`)}</h3>
            <ExpertEditor draft={editor.draft} issue={issue} section={editSection} isNew={!editor.original} disabled={!connected || pending !== null}
              onChange={draft => { setIssue(null); setError(null); setEditor(previous => previous ? { ...previous, draft } : previous); }} />
          </div> : selected ? <ExpertDetail key={selected.id} expert={selected} sourceLabel={sourceLabel(selected)}
            members={linkedMembers} onShowMembers={onShowMembers} onPrefill={onPrefill} disabled={disabled}
            actions={<div className="team-actions">
              <button type="button" data-expert-detail-edit className="oc-button"
                disabled={disabled} onClick={() => canEdit ? beginEdit(selected) : void duplicate(selected, true)}>
                {pending === "duplicate" ? <Loader2 size={14} className="motion-safe:animate-spin" aria-hidden />
                  : canEdit ? <Pencil size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                {t(canEdit ? "expertLibrary.edit" : "expertLibrary.copyToEdit")}
              </button>
              <TeamPopover label={t("team.options")} className={`${ICON} oc-button--subtle`} trigger={<Ellipsis size={17} />}>
                {canEdit && <button type="button" disabled={disabled} onClick={() => void duplicate(selected, false)}>
                  <Copy size={15} />{t("expertLibrary.duplicate")}</button>}
                <button type="button" disabled={disabled} onClick={() => setScope("current")}>
                  <Download size={15} />{t("expertLibrary.exportOne")}</button>
                <button type="button" disabled={disabled || (!selected.enabled && selected.disabledBy.includes("plugin"))}
                  onClick={() => selected.enabled ? setConfirm({ op: "disable", expert: selected }) : void toggle(selected)}>
                  <Power size={15} />{t(selected.enabled ? "expertLibrary.disableAction" : "expertLibrary.enableAction")}</button>
                {selected.source === "builtin" && selected.modified && <button type="button" disabled={disabled}
                  onClick={() => setConfirm({ op: "reset", expert: selected })}><RotateCcw size={15} />{t("expertLibrary.reset")}</button>}
                {selected.source === "custom" && canEdit && <button type="button" className="text-red" disabled={disabled}
                  onClick={() => setConfirm({ op: "delete", expert: selected })}><Trash2 size={15} />{t("expertLibrary.delete")}</button>}
              </TeamPopover>
            </div>} /> :
            <div className="flex h-full flex-col items-center justify-center gap-3 text-fg-muted">
              <Shapes size={26} aria-hidden />{t(experts.length ? "expertLibrary.noMatches" : "expertLibrary.empty")}
              {experts.length > 0 && <Button onClick={clearFilters}>{t("expertLibrary.clearFilters")}</Button>}
            </div>}
        </article>
        {editor && <footer className="team-footer mx-6 shrink-0">
          <span className="text-xs text-fg-muted">{inconsistentDraft ? t("expertLibrary.unsaved") : ""}</span>
          <div className="ml-auto flex items-center gap-2">
            <Button disabled={pending !== null} onClick={backFromEditor}>{t("common.cancel")}</Button>
            <Button variant="primary" disabled={disabled || !inconsistentDraft} busy={pending === "save"}
              onClick={() => void save()}><Check size={14} aria-hidden />{t("expertLibrary.save")}</Button>
          </div>
        </footer>}
      </section>
      </div>
    </div>
    {confirm && <TeamDialog title={t(`expertLibrary.confirm.${confirm.op}`)} onClose={handleClose} actions={<>
      <Button buttonRef={confirmCancel} onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
      <Button variant="danger" disabled={!connected && "expert" in confirm} onClick={confirmAction}>{t(`expertLibrary.confirm.${confirm.op}`)}</Button>
    </>}>
      <p className={META}>{t(`expertLibrary.confirmHelp.${confirm.op}`, { name: "expert" in confirm ? confirm.expert.name : "" })}</p>
    </TeamDialog>}
    {importFiles && <TeamDialog title={t("expertLibrary.reviewImport")} onClose={handleClose} actions={<>
      <Button disabled={pending !== null} onClick={handleClose}>{t("common.cancel")}</Button>
      <Button variant="primary" disabled={!connected || pending !== null} busy={pending === "import"}
        onClick={() => void finishImport()}>{t("expertLibrary.confirmImport")}</Button>
    </>}>
      <p className={META}>{t("expertLibrary.importWarning", { count: importFiles.length })}</p>
      {error && <p role="alert" className="whitespace-pre-wrap break-words text-red">{error}</p>}
      <ul className="mt-3 grid max-h-56 list-none gap-2 overflow-auto p-0">
        {importFiles.map((item, i) => <li key={i} className="flex min-w-0 items-center gap-2">
          <FileText size={15} className="shrink-0" aria-hidden /><span className="truncate" title={item.fileName}>{item.fileName}</span>
        </li>)}
      </ul>
    </TeamDialog>}
    {scope && <TeamDialog title={t("team.files")} onClose={handleClose} actions={<>
      <Button onClick={handleClose}>{t("common.cancel")}</Button>
      <Button variant="primary" disabled={!connected || (scope === "current" && !selected)} onClick={() => {
        setScope(null);
        void exportFiles(scope === "current" && selected ? [selected.id] : undefined);
      }}><Download size={14} />{t(scope === "current" ? "expertLibrary.exportOne" : "expertLibrary.exportAll")}</Button>
    </>}>
      <RadioGroup.Root aria-label={t("team.files")} value={scope}
        onValueChange={next => { if (next === "current" || next === "all") setScope(next); }}>
        {(["current", "all"] as const).map(key => <label key={key} className="flex items-center gap-3 py-3">
          <RadioGroup.Item className="oc-radio" value={key} disabled={key === "current" && !selected}>
            <RadioGroup.Indicator />
          </RadioGroup.Item>
          {t(key === "current" ? "team.current" : "team.allRoles")}
          <span className="min-w-0 truncate text-fg-muted">{key === "current" ? selected?.name : experts.length}</span>
        </label>)}
      </RadioGroup.Root>
    </TeamDialog>}
  </div>;
}

type DetailTab = "overview" | "prompt" | "tools" | "linked";

function ExpertDetail({ expert, sourceLabel, members, actions, disabled, onShowMembers, onPrefill }: {
  expert: ExpertConfig; sourceLabel: string; members: BotInfo[]; actions: React.ReactNode;
  disabled: boolean; onShowMembers?: (id?: string) => void; onPrefill?: (name: string, description: string) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<DetailTab>("overview");
  const [expanded, setExpanded] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"copied" | "copyError" | null>(null);
  const pluginOff = expert.disabledBy.includes("plugin");
  const availability = expert.enabled ? "enabled" : pluginOff ? "pluginDisabled" : "disabled";
  const Icon = expert.id.includes("security") ? ShieldCheck : Shapes;
  const tools = t("expertLibrary.actualTools", { count: expert.allowedTools.length });
  const tabs: [DetailTab, string, number?][] = [
    ["overview", t("team.overview")], ["prompt", t("expertLibrary.prompt")], ["tools", t("team.tools"), expert.allowedTools.length]
  ];
  if (onShowMembers) tabs.push(["linked", t("team.linked"), members.length]);

  return <div data-expert-detail={expert.id} className="team-content">
    <header className="team-heading">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <div className="flex size-[54px] shrink-0 items-center justify-center rounded-2xl team-role-icon">
          <Icon size={26} aria-hidden />
        </div>
        <div className="min-w-0">
          <div className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-fg-muted">
            <span>{sourceLabel}</span><span aria-hidden>/</span><span>{t(`expertLibrary.domain.${expert.domain}`)}</span>
            <span className={`team-status ${expert.enabled ? "text-green" : "text-fg-muted"}`}>{t(`expertLibrary.${availability}`)}</span>
            {expert.modified && <span className="text-amber">{t("expertLibrary.modified")}</span>}
          </div>
          <h3 data-expert-heading tabIndex={-1}>{expert.name}</h3>
        </div>
      </div>
      {actions}
    </header>
    <p className="mt-4 mb-2 whitespace-pre-wrap text-sm leading-6 text-fg-muted">{expert.description || t("expertLibrary.noDescription")}</p>
    {!expert.enabled && <p className={META}>{t(pluginOff ? "expertLibrary.pluginOffHelp" : "expertLibrary.disabledHelp")}</p>}
    {(expert.readOnly || expert.source === "plugin") && <p className={META}>{t("expertLibrary.readOnly")}</p>}
    <nav className="team-tabs mb-6 shrink-0 border-b border-line-strong" aria-label={t("expertLibrary.details")}>
      {tabs.map(([id, label, count]) => <button key={id} type="button" aria-current={tab === id ? "page" : undefined}
        onClick={() => setTab(id)}>{label}{count !== undefined && <small>{count}</small>}</button>)}
    </nav>
    {tab === "overview" && <>
    <dl className="team-fields mb-5!">
      <MetaPair name={t("expertLibrary.id")}><code className="break-all text-xs">{expert.id}</code></MetaPair>
      <MetaPair name={t("expertLibrary.invocation")}>
        {t(expert.invocationMode === "auto" ? "expertLibrary.auto" : "expertLibrary.manual")}
        <span className="ml-2 text-xs text-fg-muted">{t(expert.invocationMode === "auto" ? "expertLibrary.autoHelp" : "expertLibrary.manualHelp")}</span>
      </MetaPair>
      <MetaPair name={t("expertLibrary.capabilities")}>
        {expert.capabilities.length ? expert.capabilities.map(cap => t(`expertLibrary.capability.${cap}`)).join(" · ") : t("expertLibrary.noTools")}
        <button type="button" className="team-link ml-2" onClick={() => setTab("tools")}>{tools}<ChevronRight size={13} /></button>
      </MetaPair>
      <MetaPair name={t("expertLibrary.model")}>
        {t(`expertLibrary.tier.${expert.modelPreference.tier}`)}{expert.modelPreference.preferredModelId ? ` · ${expert.modelPreference.preferredModelId}` : ""}
      </MetaPair>
      {expert.skills.length > 0 && <MetaPair name={t("expertLibrary.skills")}>
        <span className="flex flex-wrap gap-1.5">
          {expert.skills.slice(0, expanded ? undefined : 6).map(skill =>
            <span key={skill} className="rounded-md bg-subtle px-2 py-1 text-xs text-fg-muted">{skill}</span>)}
          {!expanded && expert.skills.length > 6 && <button type="button" aria-label={t("team.showAll")} className="rounded-md bg-subtle px-2 text-xs"
            onClick={() => setExpanded(true)}>+{expert.skills.length - 6}</button>}
        </span>
      </MetaPair>}
    </dl>
    {expert.verification.length > 0 && <section className="team-block">
      <h4>{t("expertLibrary.verification")}</h4>
      <ol className="m-0 mt-2 grid list-none gap-2 p-0 leading-relaxed text-fg-muted">
        {expert.verification.map((step, index) => <li key={index} className="flex items-start gap-2.5">
          <CircleCheck size={15} className="mt-0.5 shrink-0 text-green" aria-hidden />{step}</li>)}
      </ol>
    </section>}
    </>}
    {tab === "prompt" && <section className="mb-5">
      <div className="flex items-center justify-between gap-2">
        <h4 className={LABEL}>{t("expertLibrary.prompt")}</h4>
        <button type="button" className="team-link" onClick={async () => {
          try { await navigator.clipboard.writeText(expert.systemPrompt); setCopyStatus("copied"); }
          catch { setCopyStatus("copyError"); }
        }}><Copy size={14} /><span role="status">{t(copyStatus ? `team.${copyStatus}` : "team.copyPrompt")}</span></button>
      </div>
      <pre className="select-text whitespace-pre-wrap rounded-xl bg-subtle p-4 font-sans text-[13px] leading-6">{expert.systemPrompt}</pre>
    </section>}
    {tab === "tools" && <section className="mb-6">
      <h4 className="m-0 text-sm">{tools}</h4>
      <p className={META}>{t("expertLibrary.permissions")}</p>
      {expert.capabilities.includes("all") && <p className="text-amber">{t("expertLibrary.allToolsCaution")}</p>}
      {expert.allowedTools.map(tool => <div key={tool} className="flex items-center gap-3 border-b border-line-strong py-3">
        <CircleCheck size={15} className="shrink-0 text-green" /><code>{tool}</code>
      </div>)}
      {!expert.allowedTools.length && <p>{t("expertLibrary.noTools")}</p>}
    </section>}
    {tab === "linked" && onShowMembers && <section className="mb-6">
      {members.map(bot => <button type="button" className="team-row" key={bot.id} onClick={() => onShowMembers(bot.id)}>
        <BotAvatar avatar={bot.avatar} size="lg" animated={false} />
        <span className="min-w-0 flex-1"><strong>{bot.name}</strong><span className="block truncate text-xs text-fg-muted">{bot.persona}</span></span>
        {t(bot.enabled ? "expertLibrary.enabled" : "expertLibrary.disabled")}<ChevronRight size={15} />
      </button>)}
      {!members.length && <p className={META}>{t("team.noLinks")}</p>}
    </section>}
    {onShowMembers && <footer className="team-footer">
      <button type="button" className="team-link" onClick={() => setTab("linked")}>
        {members.length > 0 && <BotAvatar avatar={members[0].avatar} size="sm" animated={false} />}
        {members.length === 1 ? members[0].name : members.length} · {t("team.linked")}<ChevronRight size={13} />
      </button>
      {onPrefill && <Button disabled={disabled || !expert.enabled} title={t("team.copyHint")}
        onClick={() => onPrefill(expert.name, expert.description)}><UserPlus size={15} />{t("team.prefill")}</Button>}
    </footer>}
  </div>;
}

function MetaPair({ name, children }: { name: string; children: React.ReactNode }) {
  return <div><dt>{name}</dt><dd>{children}</dd></div>;
}
