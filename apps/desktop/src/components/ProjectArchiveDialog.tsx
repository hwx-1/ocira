import React, { useEffect, useId, useRef, useState } from "react";
import { Archive, ArrowLeft, ChevronRight, Download, FileJson, RefreshCw, Upload, X } from "lucide-react";
import { useDialogFocus } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";
import {
  ARCHIVE_PAGE_SIZE, projectArchiveRpc, readLocalProjectArchive, saveProjectArchive,
  type ProjectConversationSnapshot, type ArchivePreview, type ArchiveRecord, type ProjectConversationArchive
} from "../lib/project-conversation-archive";
import type { ProjectInfo } from "../lib/workspace-types";
import { Button, DangerConfirm, Note, Select } from "./settings/primitives";

export function ProjectArchiveDialog({ projects, initialProjectPath = "", connected, onClose }: {
  projects: readonly ProjectInfo[];
  initialProjectPath?: string;
  connected: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [projectPath, setProjectPath] = useState(initialProjectPath);
  const [locked, setLocked] = useState(false);
  const sectionId = useId();
  const selected = projects.find(project => project.path === projectPath);
  const dialogRef = useDialogFocus({ onClose: () => { if (!locked) onClose(); }, initialFocus: "[data-archive-project] select:not([disabled])" });
  return (
    <div className="oc-dialog-backdrop fixed inset-0 z-[110] flex items-center justify-center p-4" role="presentation"
      onMouseDown={event => { if (!locked && event.target === event.currentTarget) onClose(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={sectionId}
        className="oc-dialog-surface flex max-h-[min(740px,calc(100vh-2rem))] w-[640px] max-w-full flex-col overflow-hidden">
        <header className="flex shrink-0 items-center gap-2 px-5 pt-4 pb-2">
          <Archive size={17} className="shrink-0 text-fg-muted" aria-hidden />
          <h2 id={sectionId} className="m-0 min-w-0 flex-1 text-base font-semibold text-fg">{t("projectArchive.title")}</h2>
          <button type="button" aria-label={t("common.close")} disabled={locked} onClick={onClose}
            className="oc-button oc-button--icon size-7 shrink-0 disabled:opacity-50"><X size={16} /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 pb-5">
          <Note>{t("projectArchive.scope")}</Note>
          <div className="my-3 flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-fg">{t("projectArchive.project")}</span>
            <div data-archive-project className="min-w-0 max-w-full">
              <Select label={t("projectArchive.project")} value={selected?.path ?? ""} disabled={locked || !projects.length}
                onChange={setProjectPath} className="max-w-full"
                options={[["", t("projectArchive.choose")], ...projects.map(project => [project.path, project.name || project.path] as [string, string])]} />
            </div>
            {selected && <code title={selected.path} className="min-w-0 truncate text-[11px] text-fg-muted">{selected.path}</code>}
          </div>
          {!connected && <p role="status" className="text-xs text-amber">{t("projectArchive.offline")}</p>}
          {!projects.length ? <Note>{t("projectArchive.noProjects")}</Note>
            : !selected ? <Note>{t("projectArchive.chooseHint")}</Note>
            : <ProjectArchiveWorkspace key={selected.path} project={selected} connected={connected} setLocked={setLocked} />}
        </div>
      </div>
    </div>
  );
}

function ProjectArchiveWorkspace({ project, connected, setLocked }: {
  project: ProjectInfo; connected: boolean; setLocked: (locked: boolean) => void;
}) {
  const { t, lang } = useI18n();
  const [preview, setPreview] = useState<{
    archive: ProjectConversationArchive; result: ArchivePreview; fileName: string;
  } | null>(null);
  const [rows, setRows] = useState<ArchiveRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [detail, setDetail] = useState<ProjectConversationSnapshot | null>(null);
  const [pageSize, setPageSize] = useState(100);
  const [busy, setBusy] = useState<"export" | "preview" | "import" | "read" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const snapshotRef = useRef<HTMLHeadingElement>(null);
  const listSeq = useRef(0);
  const inFlight = useRef(false);
  const active = useRef(true);
  const path = project.path;

  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (connected) void loadList();
    else {
      setPreview(null);
      setListLoading(false);
    }
    return () => { listSeq.current++; };
  }, [connected, path]);
  useEffect(() => { if (detail) snapshotRef.current?.focus({ preventScroll: true }); }, [detail?.id]);

  function explain(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async function loadList(before?: number) {
    const seq = ++listSeq.current;
    setListLoading(true);
    setListError(null);
    try {
      const incoming = await projectArchiveRpc.list(path, before);
      if (seq !== listSeq.current) return;
      setRows(previous => before === undefined ? incoming : [...previous, ...incoming.filter(row => !previous.some(item => row.id === item.id))]);
      setHasMore(incoming.length === ARCHIVE_PAGE_SIZE && incoming.at(-1)?.cursor !== before);
      setLoaded(true);
    } catch (err) {
      if (seq === listSeq.current) setListError(explain(err));
    } finally {
      if (seq === listSeq.current) setListLoading(false);
    }
  }

  async function run(action: NonNullable<typeof busy>, fn: () => Promise<void>) {
    if (inFlight.current || !connected) return;
    inFlight.current = true;
    setBusy(action);
    setLocked(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      if (active.current) setError(explain(err));
    } finally {
      inFlight.current = false;
      if (active.current) {
        setBusy(null);
        setLocked(false);
      }
    }
  }

  const pickFile = (file: File) => {
    setPreview(null);
    return run("preview", async () => {
      const archive = await readLocalProjectArchive(file);
      const result = await projectArchiveRpc.preview(path, archive);
      if (!result.confirmationToken) throw new Error(t("projectArchive.previewUnavailable"));
      if (active.current) setPreview({ archive, result, fileName: file.name });
    });
  };

  const exportArchive = () => run("export", async () => {
    const result = await projectArchiveRpc.export(path);
    if (!result.conversationCount) {
      setNotice(t("projectArchive.emptyExport"));
      return;
    }
    const saved = await saveProjectArchive(result.archive);
    if (active.current && saved !== "cancelled") setNotice(t(saved === "saved" ? "projectArchive.saved" : "projectArchive.download", {
      conversations: result.conversationCount, messages: result.messageCount
    }));
  });

  const confirmImport = () => {
    if (!preview || !preview.result.added) return;
    return run("import", async () => {
      // Tokens expire on sidecar restart/timeout; require a new preview after a failed import.
      setPreview(null);
      let result;
      try {
        result = await projectArchiveRpc.import(path, preview.archive, preview.result.confirmationToken);
      } catch (err) {
        throw new Error(t("projectArchive.importNotConfirmed", { error: explain(err) }));
      }
      if (!active.current) return;
      setNotice(t("projectArchive.imported", { added: result.added, skipped: result.skipped }));
      await loadList();
    });
  };

  const openSnapshot = (id: string) => run("read", async () => {
    const selected = await projectArchiveRpc.read(path, id);
    if (!active.current) return;
    setPageSize(100);
    setDetail(selected);
  });

  const removeSnapshot = (id: string) => run("delete", async () => {
    const result = await projectArchiveRpc.delete(path, id);
    if (!active.current) return;
    if (!result.deleted) {
      setDetail(null);
      await loadList();
      throw new Error(t("projectArchive.alreadyMissing"));
    }
    setDetail(null);
    setNotice(t("projectArchive.deleted"));
    await loadList();
  });

  const date = (time: number) => {
    const value = new Date(time);
    return Number.isFinite(value.valueOf()) ? value.toLocaleString(lang === "zh" ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" }) : "—";
  };
  const blocked = !connected || busy !== null;

  return <section aria-label={t("projectArchive.title")} className="grid min-w-0 gap-3">
    {error && <p className="m-0 break-words text-xs text-red" role="alert">{error}</p>}
    {notice && <p className="m-0 text-xs text-green" role="status">{notice}</p>}
    {detail ? (
      <div className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => { setDetail(null); setError(null); }} disabled={busy !== null}
            className="oc-button oc-button--subtle px-2 py-1 text-xs"><ArrowLeft size={13} aria-hidden />{t("projectArchive.back")}</button>
          <span className="text-xs text-fg-muted">{t("projectArchive.readOnly")}</span>
        </div>
        <h3 ref={snapshotRef} tabIndex={-1} className="m-0 break-words text-base font-semibold text-fg">{detail.title}</h3>
        <span className="text-xs text-fg-muted">{t(`projectArchive.kind.${detail.kind}`)} · {date(detail.updatedAt)}
          {detail.archived && ` · ${t("projectArchive.originalArchived")}`}</span>
        <ol className="m-0 grid list-none gap-2 p-0">
          {detail.messages.slice(0, pageSize).map((message, index) => (
            <li key={index} className="min-w-0 rounded-lg bg-subtle px-3 py-2">
              <div className="mb-1 flex flex-wrap items-baseline gap-2 text-[11px] text-fg-muted">
                <strong>{("author" in message && typeof message.author === "string" && message.author) ||
                  t(`projectArchive.role.${message.role}`)}</strong><span>{date(message.createdAt)}</span>
              </div>
              <p className="m-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">{message.text}</p>
            </li>
          ))}
        </ol>
        {pageSize < detail.messages.length && <Button onClick={() => setPageSize(first => first + 100)}>{t("projectArchive.more")}</Button>}
        <div className="flex justify-end">
          <DangerConfirm label={t("projectArchive.deleteCopy")} confirmLabel={t("projectArchive.confirmDelete")}
            onConfirm={() => void removeSnapshot(detail.id)} disabled={blocked} />
        </div>
      </div>
    ) : (
      <>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => void exportArchive()} disabled={blocked} busy={busy === "export"}>
            {busy !== "export" && <Download size={14} aria-hidden />}{t("projectArchive.export")}</Button>
          <Button onClick={() => fileInput.current?.click()} disabled={blocked} busy={busy === "preview"}>
            {busy !== "preview" && <Upload size={14} aria-hidden />}{t("projectArchive.chooseFile")}</Button>
          <input ref={fileInput} type="file" accept="application/json,.json" aria-label={t("projectArchive.chooseFile")}
            className="hidden" disabled={blocked} onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void pickFile(file);
            }} />
        </div>
        {preview && <div data-archive-preview className="grid min-w-0 gap-2 rounded-xl bg-subtle p-3">
          <h3 className="m-0 flex items-center gap-1.5 text-sm text-fg"><FileJson size={14} aria-hidden />{t("projectArchive.preview")}</h3>
          <p className="m-0 break-words text-xs text-fg-muted">{t("projectArchive.file", { file: preview.fileName })}</p>
          <p className="m-0 break-words text-xs text-fg">{t("projectArchive.fromTo", {
            from: preview.result.projectName, to: project.name || preview.result.destinationName
          })}</p>
          <p className="m-0 text-xs text-fg-muted">{t("projectArchive.previewCounts", {
            conversations: preview.result.conversationCount, messages: preview.result.messageCount,
            added: preview.result.added, skipped: preview.result.skipped
          })}</p>
          <p className="m-0 text-xs text-fg-muted">{t("projectArchive.noReplay")}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={() => setPreview(null)} disabled={busy !== null}>{t("common.cancel")}</Button>
            <Button variant="primary" onClick={() => void confirmImport()} disabled={blocked || preview.result.added === 0}
              busy={busy === "import"}>{t("projectArchive.confirmImport", { count: preview.result.added })}</Button>
          </div>
        </div>}
        <div className="flex items-center gap-2">
          <h3 className="m-0 min-w-0 flex-1 text-[13px] font-semibold text-fg">{t("projectArchive.importedTitle")}</h3>
          <button type="button" title={t("common.refresh")} aria-label={t("common.refresh")} disabled={blocked || listLoading}
            onClick={() => void loadList()} className="oc-button oc-button--icon size-7"><RefreshCw size={13} /></button>
        </div>
        {listError && <p className="m-0 break-words text-xs text-red" role="alert">{listError}</p>}
        {listLoading && !rows.length && <span className="text-xs text-fg-muted" role="status">{t("common.loading")}</span>}
        {loaded && !listLoading && !listError && !rows.length && <Note>{t("projectArchive.empty")}</Note>}
        <ul className="m-0 grid list-none gap-1 p-0">
          {rows.map(record => <li key={record.id} className="min-w-0">
            <button type="button" onClick={() => void openSnapshot(record.id)} disabled={blocked}
              className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover disabled:opacity-50">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-fg" title={record.title}>{record.title}</span>
                <span className="block text-[11px] text-fg-muted">{t(`projectArchive.kind.${record.kind}`)} · {t("projectArchive.messages", { count: record.messageCount })} · {date(record.updatedAt)}</span>
              </span><ChevronRight size={14} className="shrink-0 text-fg-muted" aria-hidden />
            </button>
          </li>)}
        </ul>
        {hasMore && <Button onClick={() => void loadList(rows.at(-1)?.cursor)} busy={listLoading} disabled={blocked}>{t("projectArchive.more")}</Button>}
      </>
    )}
  </section>;
}
