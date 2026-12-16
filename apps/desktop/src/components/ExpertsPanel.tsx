import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronRight, Copy, Download, FileText, Loader2, Pencil, Plus, Power, RefreshCw, RotateCcw, Search, Shapes, Trash2, Upload, UsersRound, X } from "lucide-react";
import { EXPERT_DOMAINS, type BotInfo, type ExpertConfig, type ExpertExportFile, type ExpertImportResult } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";
import { readBotExpert } from "../lib/bot-identity";
import { useDialogFocus } from "../lib/dialog-focus";
import {
  DEFAULT_EXPERT_FILTERS, expertDraft, expertSaveInput, filterExpertLibrary, selectExpertByOffset,
  type ExpertDraft, type ExpertFilters
} from "../lib/expert-editor";
import { readExpertPackage, saveExpertPackage } from "../lib/expert-package";
import { groupExpertsByDomain } from "../lib/expert-groups";
import { Button, Select } from "./settings/primitives";
import { TeamNavigation } from "./TeamNavigation";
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
type Confirm = { op: "discard" | "close" } | { op: "delete" | "reset"; expert: ExpertConfig };
type Action = "refresh" | "save" | "toggle" | "duplicate" | "reset" | "delete" | "export" | "pick" | "import";

const ICON = "oc-button oc-button--icon oc-button--compact";
const LABEL = "m-0 text-[12px] font-semibold text-fg";
const META = "m-0 text-[11.5px] leading-relaxed text-fg-muted";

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
  const [notice, setNotice] = useState<string | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const search = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const rightPane = useRef<HTMLElement>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const labelledBy = useId();
  const detailId = useId();
  const modalIsLocked = pending !== null || confirm !== null || importFiles !== null;
  const inconsistentDraft = editor ? JSON.stringify(editor.initial) !== JSON.stringify(editor.draft) : false;
  const disabled = !connected || modalIsLocked;
  const visible = useMemo(() => filterExpertLibrary(experts, filters), [experts, filters]);
  const groups = useMemo(() => groupExpertsByDomain(visible), [visible]);
  const orderedIds = useMemo(() => groups.flatMap(group => group.experts.map(expert => expert.id)), [groups]);
  const selectedId = requested && orderedIds.includes(requested) ? requested : orderedIds[0] ?? null;
  const selected = visible.find(expert => expert.id === selectedId);
  const linkedMembers = members?.filter(bot => readBotExpert(bot).expertId === selectedId) ?? [];
  const enabledCount = experts.filter(expert => expert.enabled).length;
  const editorTitle = editor?.original ? t("expertLibrary.editTitle", { name: editor.original.name }) : t("expertLibrary.create");

  const handleClose = () => {
    if (busyRef.current) return;
    if (confirm) { setConfirm(null); return; }
    if (importFiles) { setImportFiles(null); return; }
    if (inconsistentDraft) setConfirm({ op: "close" });
    else onClose();
  };
  const dialogRef = useDialogFocus({ onClose: handleClose, initialFocus: initialExpertId ? "[data-expert-heading]" : "input[type=search]" });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (editor) rightPane.current?.querySelector<HTMLElement>("[data-expert-editor-name]")?.focus({ preventScroll: true });
    if (rightPane.current) rightPane.current.scrollTop = 0;
  }, [editor?.original?.id, Boolean(editor), selectedId]);
  useEffect(() => { if (confirm) confirmCancel.current?.focus(); }, [confirm]);
  useEffect(() => { setPromptOpen(false); }, [selectedId]);

  function pick(id: string) {
    setRequested(id);
    setMobileDetail(true);
    setError(null);
  }

  function clearFilters() { setFilters(DEFAULT_EXPERT_FILTERS); }
  function beginEdit(expert?: ExpertConfig) {
    const initial = expertDraft(expert);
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
    if ("issue" in result) { setError(t(`expertLibrary.invalid.${result.issue}`)); return; }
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

  const confirmAction = () => {
    if (!confirm || busyRef.current) return;
    const item = confirm;
    setConfirm(null);
    if (item.op === "close") { onClose(); return; }
    if (item.op === "discard") { endEdit(); return; }
    if (!("expert" in item)) return;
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
      className="oc-dialog-surface flex h-[min(680px,calc(100dvh-2rem))] w-[960px] max-w-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pt-3.5 pb-3 sm:px-5">
        <div className="flex min-w-[128px] flex-1 items-center gap-2.5">
          <HeaderIcon size={20} className="shrink-0 text-fg-muted" aria-hidden />
          <div className="min-w-0">
            <h2 id={labelledBy} className="m-0 truncate text-[17px] font-semibold tracking-[-0.02em] text-fg">{t(onShowMembers ? "nav.experts" : "expertLibrary.title")}</h2>
            <p className={META}>{t("expertLibrary.count", { enabled: enabledCount, total: experts.length })}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <button type="button" aria-label={t("common.refresh")} title={t("common.refresh")} className={ICON}
            disabled={disabled || Boolean(editor)} onClick={() => void run("refresh", async () => { await onRefresh(); })}>
            {pending === "refresh" ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <RefreshCw size={14} />}
          </button>
          <button type="button" aria-label={t("expertLibrary.import")} title={t("expertLibrary.import")} className={ICON}
            disabled={disabled || Boolean(editor)} onClick={() => file.current?.click()}><Upload size={15} /></button>
          <button type="button" aria-label={t("expertLibrary.exportAll")} title={t("expertLibrary.exportAll")} className={ICON}
            disabled={disabled || Boolean(editor) || !experts.length} onClick={() => void exportFiles()}><Download size={15} /></button>
          <Button variant="primary" disabled={disabled || Boolean(editor)} onClick={() => beginEdit()}>
            <Plus size={14} aria-hidden /> {t("expertLibrary.create")}
          </Button>
          <button type="button" aria-label={t("common.close")} title={t("common.close")} className={ICON}
            disabled={pending !== null} onClick={handleClose}><X size={16} /></button>
        </div>
        <input ref={file} hidden type="file" multiple accept=".md,.json,text/markdown,application/json" aria-label={t("expertLibrary.import")}
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length) void run("pick", async () => { const parsed = await readExpertPackage(files); if (mounted.current) setImportFiles(parsed); });
          }} />
      </header>

      {onShowMembers && <TeamNavigation templates disabled={modalIsLocked || Boolean(editor)} onSwitch={() => onShowMembers()} />}
      {!connected && <p className="m-0 px-4 pb-1 text-xs text-amber sm:px-5" role="status">{t("expertLibrary.offline")}</p>}
      {notice && <p className="m-0 px-4 pb-1 text-xs text-green sm:px-5" role="status">{notice}</p>}
      {error && <p className="m-0 max-h-24 overflow-auto whitespace-pre-wrap break-words px-4 pb-1 text-xs text-red sm:px-5" role="alert">{error}</p>}

      <div className="relative flex min-h-0 min-w-0 flex-1">
      <section aria-label={t("expertLibrary.results")}
        className={`min-h-0 w-full shrink-0 flex-col bg-subtle/50 min-[670px]:flex min-[670px]:w-[264px] ${mobileDetail ? "hidden" : "flex"}`}
        inert={modalIsLocked || Boolean(editor)}>
        <div className="grid shrink-0 gap-1.5 px-3.5 pt-2 pb-2">
          <label className="oc-field flex items-center gap-2 px-2.5 py-1.5 text-xs">
            <Search size={13} className="shrink-0 text-fg-muted" aria-hidden />
            <input ref={search} type="search" aria-label={t("expertLibrary.search")} placeholder={t("expertLibrary.searchPlaceholder")}
              className="oc-field-inner w-full min-w-0 text-xs" value={filters.query} onChange={event => setFilter("query", event.target.value)}
              onKeyDown={event => {
                if (event.key !== "ArrowDown" || !selectedId) return;
                event.preventDefault();
                rowRefs.current.get(selectedId)?.focus();
              }} />
          </label>
          <div className="grid grid-cols-3 gap-1.5">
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
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
          {groups.length ? groups.map(group => <section key={group.domain} aria-label={t(`expertLibrary.domain.${group.domain}`)} className="pt-2">
            <h3 className="m-0 flex items-center justify-between px-2 pb-1 text-[11px] font-semibold text-fg-muted">
              {t(`expertLibrary.domain.${group.domain}`)}<span className="font-normal tabular-nums">{group.experts.length}</span>
            </h3>
            {group.experts.map(expert => <button key={expert.id} ref={node => { if (node) rowRefs.current.set(expert.id, node); else rowRefs.current.delete(expert.id); }}
              type="button" data-expert-select={expert.id} aria-controls={detailId}
              aria-current={selectedId === expert.id ? "true" : undefined}
              className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left ${selectedId === expert.id ? "bg-active" : "hover:bg-hover"}`}
              onClick={() => pick(expert.id)}
              onKeyDown={event => {
                const id = selectExpertByOffset(orderedIds, expert.id, event.key);
                if (!id) return;
                event.preventDefault();
                setRequested(id);
                rowRefs.current.get(id)?.focus();
              }}>
              <span className={`size-1.5 shrink-0 rounded-full ${expert.enabled ? "bg-green" : "bg-fg-faint"}`} aria-label={t(expert.enabled ? "expertLibrary.enabled" : "expertLibrary.disabled")} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium text-fg">{expert.name}</span>
                <span className="block truncate text-[10.5px] text-fg-muted">
                  {sourceLabel(expert)}{!expert.enabled ? ` · ${t("expertLibrary.disabled")}` : ""}
                </span>
              </span>
              <ChevronRight size={13} className="shrink-0 text-fg-faint" aria-hidden />
            </button>)}
          </section>) : <div className="px-2 py-5 text-xs text-fg-muted">
            {t(experts.length ? "expertLibrary.noMatches" : "expertLibrary.empty")}
            {experts.length > 0 && <button type="button" className="mt-2 block rounded text-xs text-blue hover:underline" onClick={clearFilters}>
              {t("expertLibrary.clearFilters")}
            </button>}
          </div>}
        </div>
      </section>

      <section id={detailId} aria-label={t("expertLibrary.details")} className={`min-h-0 min-w-0 flex-1 flex-col min-[670px]:flex ${mobileDetail ? "flex" : "hidden"}`}
        inert={modalIsLocked}>
        <div className="shrink-0 px-3 pt-1 min-[670px]:hidden">
          <button type="button" className="oc-button oc-button--compact" onClick={() => editor ? backFromEditor() : setMobileDetail(false)}>
            <ArrowLeft size={13} aria-hidden />{t(editor ? "expertLibrary.backToDetails" : "expertLibrary.backToList")}
          </button>
        </div>
        <article ref={rightPane} className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-5 sm:px-6">
          {editor ? <>
            <h3 className="m-0 mb-3 text-base font-semibold text-fg">{editorTitle}</h3>
            <ExpertEditor draft={editor.draft} isNew={!editor.original} disabled={!connected || pending !== null}
              onChange={draft => setEditor(previous => previous ? { ...previous, draft } : previous)} />
          </> : selected ? <>
            <ExpertDetail expert={selected} promptOpen={promptOpen} setPromptOpen={setPromptOpen}
              sourceLabel={sourceLabel(selected)} />
            {onShowMembers && <section className="mt-4 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className={LABEL}>{t("team.linked")}</h4>
                {onPrefill && <Button disabled={disabled || !selected.enabled}
                  onClick={() => onPrefill(selected.name, selected.description)}>
                  <Plus size={13} aria-hidden />{t("team.prefill")}
                </Button>}
              </div>
              {linkedMembers.length ? <div className="flex flex-wrap gap-1.5">{linkedMembers.map(bot =>
                <button type="button" key={bot.id} onClick={() => onShowMembers(bot.id)}
                  className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-lg bg-subtle px-2 py-1 text-xs text-fg hover:bg-hover">
                  <span className="truncate">{bot.name}</span><ChevronRight size={12} aria-hidden />
                </button>)}</div> : <p className={META}>{t("team.noLinks")}</p>}
            </section>}
          </> : (
            <div className="flex min-h-48 flex-col items-center justify-center gap-2 text-center text-xs text-fg-muted">
              <Shapes size={22} aria-hidden />{t("expertLibrary.selectExpert")}
            </div>
          )}
        </article>
        {editor ? <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 bg-subtle/40 px-4 py-2 sm:px-6">
          <span className="text-xs text-fg-muted">{inconsistentDraft ? t("expertLibrary.unsaved") : ""}</span>
          <div className="ml-auto flex items-center gap-2">
            <Button disabled={pending !== null} onClick={backFromEditor}>{t("common.cancel")}</Button>
            <Button variant="primary" disabled={disabled || !inconsistentDraft} busy={pending === "save"}
              onClick={() => void save()}><Check size={14} aria-hidden />{t("expertLibrary.save")}</Button>
          </div>
        </footer> : selected && <footer className="flex shrink-0 flex-wrap items-center gap-1.5 bg-subtle/40 px-4 py-2 sm:px-6">
          <button type="button" className={ICON} aria-label={t("expertLibrary.exportOne")} title={t("expertLibrary.exportOne")}
            disabled={disabled} onClick={() => void exportFiles([selected.id])}><Download size={14} /></button>
          {canEdit && <button type="button" className={ICON} aria-label={t("expertLibrary.duplicate")} title={t("expertLibrary.duplicate")}
            disabled={disabled} onClick={() => void duplicate(selected, false)}><Copy size={14} /></button>}
          {selected.source === "builtin" && selected.modified && <button type="button" aria-label={t("expertLibrary.reset")} title={t("expertLibrary.reset")}
            className={ICON} disabled={disabled} onClick={() => setConfirm({ op: "reset", expert: selected })}><RotateCcw size={14} /></button>}
          {selected.source === "custom" && canEdit && <button type="button" aria-label={t("expertLibrary.delete")} title={t("expertLibrary.delete")}
            className={ICON} disabled={disabled} onClick={() => setConfirm({ op: "delete", expert: selected })}><Trash2 size={14} /></button>}
          <div className="flex-1" />
          <Button disabled={disabled || (!selected.enabled && selected.disabledBy.includes("plugin"))} busy={pending === "toggle"}
            onClick={() => void run("toggle", async () => {
              await onSetEnabled(selected.id, !selected.enabled);
              if (mounted.current) setNotice(t(selected.enabled ? "expertLibrary.turnedOff" : "expertLibrary.turnedOn", { name: selected.name }));
            })}><Power size={13} aria-hidden />{t(selected.enabled ? "expertLibrary.disableAction" : "expertLibrary.enableAction")}</Button>
          <button type="button" data-expert-detail-edit
            className="oc-button oc-button--primary"
            disabled={disabled} onClick={() => canEdit ? beginEdit(selected) : void duplicate(selected, true)}>
            {pending === "duplicate" ? <Loader2 size={14} className="motion-safe:animate-spin" aria-hidden />
              : canEdit ? <Pencil size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            {t(canEdit ? "expertLibrary.edit" : "expertLibrary.copyToEdit")}
          </button>
        </footer>}
      </section>

      {(confirm || importFiles) && <div className="absolute inset-0 z-10 flex items-end justify-center bg-surface/85 p-3 sm:p-5">
        <div className="oc-dialog-surface grid max-h-full w-full max-w-[470px] gap-3 overflow-auto p-4"
          role={confirm ? "alertdialog" : "region"} aria-label={t(confirm ? "expertLibrary.confirm" : "expertLibrary.reviewImport")}>
          {confirm ? <>
            <h3 className="m-0 font-semibold text-fg">{t(`expertLibrary.confirm.${confirm.op}`)}</h3>
            <p className={META}>{t(`expertLibrary.confirmHelp.${confirm.op}`, { name: "expert" in confirm ? confirm.expert.name : "" })}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button buttonRef={confirmCancel} onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
              <Button variant="danger" disabled={!connected && "expert" in confirm} onClick={confirmAction}>{t(`expertLibrary.confirm.${confirm.op}`)}</Button>
            </div>
          </> : importFiles && <>
            <h3 className="m-0 font-semibold text-fg">{t("expertLibrary.reviewImport")}</h3>
            <p className={META}>{t("expertLibrary.importWarning", { count: importFiles.length })}</p>
            <ul className="m-0 max-h-40 grid list-none gap-1 overflow-auto p-0 text-xs text-fg">
              {importFiles.map((item, i) => <li key={i} className="flex min-w-0 items-center gap-1.5">
                <FileText size={12} className="shrink-0" aria-hidden /><span className="truncate" title={item.fileName}>{item.fileName}</span>
              </li>)}
            </ul>
            <div className="flex justify-end gap-2">
              <Button disabled={pending !== null} onClick={() => setImportFiles(null)}>{t("common.cancel")}</Button>
              <Button variant="primary" disabled={!connected || pending !== null} busy={pending === "import"}
                onClick={() => void finishImport()}>{t("expertLibrary.confirmImport")}</Button>
            </div>
          </>}
        </div>
      </div>}
      </div>
    </div>
  </div>;
}

function ExpertDetail({ expert, promptOpen, setPromptOpen, sourceLabel }: {
  expert: ExpertConfig; promptOpen: boolean; setPromptOpen: (open: boolean) => void; sourceLabel: string;
}) {
  const { t } = useI18n();
  const promptId = useId();
  const pluginOff = expert.disabledBy.includes("plugin");
  const availability = expert.enabled ? "enabled" : pluginOff ? "pluginDisabled" : "disabled";

  return <div data-expert-detail={expert.id} className="grid min-w-0 gap-4">
    <header className="grid min-w-0 gap-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-fg-muted">
        <span>{sourceLabel}</span><span aria-hidden>·</span><span>{t(`expertLibrary.domain.${expert.domain}`)}</span>
        <span aria-hidden>·</span><span className={expert.enabled ? "text-green" : "text-fg-muted"}>{t(`expertLibrary.${availability}`)}</span>
        {expert.modified && <span className="text-amber">{t("expertLibrary.modified")}</span>}
      </div>
      <h3 data-expert-heading tabIndex={-1} className="m-0 break-words text-[23px] font-semibold leading-tight tracking-[-0.03em] text-fg">{expert.name}</h3>
      <p className="m-0 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-fg-muted">
        {expert.description || t("expertLibrary.noDescription")}
      </p>
    </header>
    <dl className="m-0 grid gap-2.5">
      <MetaPair name={t("expertLibrary.id")}><code className="break-all text-[11.5px]">{expert.id}</code></MetaPair>
      <MetaPair name={t("expertLibrary.invocation")}>
        {t(expert.invocationMode === "auto" ? "expertLibrary.auto" : "expertLibrary.manual")}
        <p className={META}>{t(expert.invocationMode === "auto" ? "expertLibrary.autoHelp" : "expertLibrary.manualHelp")}</p>
      </MetaPair>
      <MetaPair name={t("expertLibrary.capabilities")}>
        {expert.capabilities.length ? expert.capabilities.map(cap => t(`expertLibrary.capability.${cap}`)).join(" · ") : t("expertLibrary.noTools")}
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-fg-muted">{t("expertLibrary.actualTools", { count: expert.allowedTools.length })}</summary>
          {expert.allowedTools.length > 0 && <p className="m-0 mt-1 break-words font-code text-[11px] text-fg-muted">{expert.allowedTools.join(" · ")}</p>}
        </details>
      </MetaPair>
      <MetaPair name={t("expertLibrary.model")}>
        {t(`expertLibrary.tier.${expert.modelPreference.tier}`)}{expert.modelPreference.preferredModelId ? ` · ${expert.modelPreference.preferredModelId}` : ""}
      </MetaPair>
      {expert.skills.length > 0 && <MetaPair name={t("expertLibrary.skills")}>
        <span className="flex flex-wrap gap-1.5">{expert.skills.map(skill =>
          <span key={skill} className="rounded-md bg-subtle px-1.5 py-0.5 text-[11px]">{skill}</span>)}</span>
      </MetaPair>}
    </dl>
    {expert.verification.length > 0 && <div>
      <h4 className={LABEL}>{t("expertLibrary.verification")}</h4>
      <ol className="m-0 mt-1 grid list-decimal gap-0.5 pl-4 text-xs leading-relaxed text-fg-muted">
        {expert.verification.map((step, index) => <li key={index} className="break-words">{step}</li>)}
      </ol>
    </div>}
    {!expert.enabled && <p className={META}>{t(pluginOff ? "expertLibrary.pluginOffHelp" : "expertLibrary.disabledHelp")}</p>}
    {(expert.readOnly || expert.source === "plugin") && <p className={META}>{t("expertLibrary.readOnly")}</p>}
    <section>
      <button type="button" aria-expanded={promptOpen} aria-controls={promptId} onClick={() => setPromptOpen(!promptOpen)}
        className="flex items-center gap-1.5 rounded py-1 text-left text-xs font-semibold text-fg hover:text-blue">
        {promptOpen ? <ChevronRight size={13} className="rotate-90" aria-hidden /> : <ChevronRight size={13} aria-hidden />}
        {t("expertLibrary.viewPrompt")}
      </button>
      {promptOpen && <pre id={promptId} className="m-0 mt-1 whitespace-pre-wrap break-words rounded-md bg-subtle/65 p-2.5 font-sans text-xs leading-relaxed text-fg">{expert.systemPrompt}</pre>}
    </section>
  </div>;
}

function MetaPair({ name, children }: { name: string; children: React.ReactNode }) {
  return <div className="grid grid-cols-[minmax(80px,max-content)_minmax(0,1fr)] items-start gap-x-3 text-xs">
    <dt className="text-fg-muted">{name}</dt>
    <dd className="m-0 min-w-0 break-words text-fg">{children}</dd>
  </div>;
}
