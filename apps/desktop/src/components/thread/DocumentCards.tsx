import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "../../lib/dialog-focus";
import {
  Box, Calendar, Code2, Columns2, Download, ExternalLink, Eye, File, FileArchive, FileCode2, FileSpreadsheet,
  FileText, FolderCheck, Loader2, Monitor, PenTool, Presentation, RefreshCw, Smartphone, Tablet, Workflow, X
} from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { daemonRpc } from "../../lib/daemon-rpc";
import { loadPrefs } from "../../lib/prefs";
import {
  artifactCategory, artifactPreviewMode, attachmentFormat, attachmentSize,
  type ArtifactDisplayCategory, type ArtifactPreviewMode, type AttachmentDisplay
} from "../../lib/document-attachments";
import {
  isVisualPreviewKind,
  type PreviewKind,
  type PreviewViewport,
  type PreviewViewMode
} from "../../lib/preview-types";
import type { FsReadResult } from "../../lib/workspace-types";
import { usePreviewStore } from "../../store/preview";
import { HighlightedSourceView } from "../preview/HighlightedSourceView";
import { UnifiedPreviewBody } from "../preview/UnifiedPreviewBody";

const CATEGORY_STYLE: Record<ArtifactDisplayCategory, { Icon: typeof File; color: string }> = {
  document: { Icon: FileText, color: "bg-blue/10 text-blue" },
  presentation: { Icon: Presentation, color: "bg-amber-bg text-amber" },
  spreadsheet: { Icon: FileSpreadsheet, color: "bg-green/10 text-green" },
  data: { Icon: FileCode2, color: "bg-blue/10 text-blue" },
  design: { Icon: PenTool, color: "bg-purple-500/10 text-purple-500" },
  diagram: { Icon: Workflow, color: "bg-indigo-500/10 text-indigo-500" },
  model3d: { Icon: Box, color: "bg-cyan-500/10 text-cyan-600" },
  cad: { Icon: Box, color: "bg-cyan-500/10 text-cyan-600" },
  schedule: { Icon: Calendar, color: "bg-amber-bg text-amber" },
  archive: { Icon: FileArchive, color: "bg-subtle text-fg-muted" },
  other: { Icon: File, color: "bg-blue/10 text-blue" }
};

function toPreviewKind(mode: Exclude<ArtifactPreviewMode, "none">): PreviewKind {
  return mode === "svg-image" ? "svg" : mode;
}

function readTheme(): "light" | "dark" {
  if (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark") return "dark";
  return "light";
}

function FileLabel({ file }: { file: AttachmentDisplay }) {
  const format = attachmentFormat(file);
  const size = attachmentSize(file.size);
  const category = artifactCategory(file);
  const { Icon, color } = format === "PDF"
    ? { Icon: FileText, color: "bg-red-bg text-red" }
    : CATEGORY_STYLE[category];
  return <>
    <span className={`inline-flex size-7 shrink-0 items-center justify-center rounded-lg ${color}`}><Icon size={14} aria-hidden /></span>
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5">
        <span className="truncate text-xs font-medium text-fg" title={file.relativePath ?? file.name}>{file.name}</span>
        {file.savedToWorkspace && (
          <span
            className="inline-flex shrink-0 items-center gap-0.5 rounded bg-green-bg px-1 py-px text-[9.5px] font-medium text-green"
            title={file.relativePath ? `已写入项目：${file.relativePath}` : "已写入项目目录"}
          >
            <FolderCheck size={9.5} aria-hidden />
            已入项目
          </span>
        )}
      </span>
      <span className="block truncate text-[10.5px] text-fg-muted" title={file.relativePath}>
        {file.relativePath ? `${file.relativePath}${size ? ` · ${size}` : ""}` : `${format}${size && ` · ${size}`}`}
      </span>
    </span>
  </>;
}

export function DocumentDraftChip({ file, onRemove }: { file: AttachmentDisplay; onRemove: () => void }) {
  return (
    <span className="inline-flex h-[52px] min-w-0 max-w-full items-center gap-2 rounded-xl bg-subtle px-2.5">
      <FileLabel file={file} />
      <button type="button" aria-label={`移除附件 ${file.name}`} title="移除附件"
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
        onClick={onRemove}><X size={13} aria-hidden /></button>
    </span>
  );
}

type PreviewPayload = { kind: PreviewKind; text: string; language?: string };

function ArtifactPreviewDialog({ file, payload, onClose, onSave }: {
  file: AttachmentDisplay; payload: PreviewPayload; onClose: () => void; onSave: () => void;
}) {
  const ref = useDialogFocus({ onClose, initialFocus: "[aria-label=关闭]" });
  const canVisual = isVisualPreviewKind(payload.kind);
  const [viewMode, setViewMode] = useState<PreviewViewMode>(() => (canVisual ? "preview" : "code"));
  const [viewport, setViewport] = useState<PreviewViewport>("responsive");
  const [reloadNonce, setReloadNonce] = useState(0);
  const theme = readTheme();

  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/45 p-4 sm:p-6" onClick={onClose}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={file.name}
        onClick={event => event.stopPropagation()}
        className="flex h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-line bg-surface text-fg shadow-2xl">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <FileLabel file={file} />
          </div>
          {canVisual && (
            <div role="tablist" aria-label="文档预览视图" className="inline-flex shrink-0 items-center rounded-lg bg-subtle p-0.5">
              {(
                [
                  { id: "preview", label: "预览", Icon: Eye },
                  { id: "split", label: "分屏", Icon: Columns2 },
                  { id: "code", label: "源码", Icon: Code2 }
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={viewMode === id}
                  onClick={() => setViewMode(id)}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors ${
                    viewMode === id ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  <Icon size={12} />
                  {label}
                </button>
              ))}
            </div>
          )}
          {payload.kind === "html" && viewMode !== "code" && (
            <div className="inline-flex shrink-0 items-center rounded-lg bg-subtle p-0.5" role="group" aria-label="视口尺寸">
              {(
                [
                  { id: "responsive", label: "自适应", Icon: Columns2 },
                  { id: "desktop", label: "桌面", Icon: Monitor },
                  { id: "tablet", label: "平板", Icon: Tablet },
                  { id: "mobile", label: "手机", Icon: Smartphone }
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  title={label}
                  aria-pressed={viewport === id}
                  onClick={() => setViewport(id)}
                  className={`rounded-md p-1 transition-colors ${
                    viewport === id ? "bg-surface text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  <Icon size={12} />
                </button>
              ))}
              <button
                type="button"
                title="刷新预览"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="rounded-md p-1 text-fg-muted hover:text-fg"
              >
                <RefreshCw size={12} />
              </button>
            </div>
          )}
          <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-blue hover:bg-hover" onClick={onSave}>
            <Download size={14} />保存
          </button>
          <button type="button" aria-label="关闭" className="rounded-lg p-1.5 hover:bg-hover" onClick={onClose}><X size={16} /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          {viewMode === "code" ? (
            <HighlightedSourceView source={payload.text} language={payload.language ?? payload.kind} />
          ) : viewMode === "split" ? (
            <div className="flex h-full min-h-0 flex-col sm:flex-row">
              <div className="min-h-0 min-w-0 flex-1 border-b border-line sm:border-r sm:border-b-0">
                <HighlightedSourceView source={payload.text} language={payload.language ?? payload.kind} />
              </div>
              <div className="min-h-0 min-w-0 flex-1">
                <UnifiedPreviewBody
                  kind={payload.kind}
                  content={payload.text}
                  title={file.name}
                  language={payload.language}
                  theme={theme}
                  viewport={viewport}
                  reloadNonce={reloadNonce}
                  compact
                />
              </div>
            </div>
          ) : (
            <UnifiedPreviewBody
              kind={payload.kind}
              content={payload.text}
              title={file.name}
              language={payload.language}
              theme={theme}
              viewport={viewport}
              reloadNonce={reloadNonce}
            />
          )}
        </div>
      </div>
    </div>, document.body);
}

export function DocumentLink({ file, children }: { file: AttachmentDisplay; children?: ReactNode }) {
  const previewMode = artifactPreviewMode(file);
  const previewable = previewMode !== "none";
  const [preview, setPreview] = useState<PreviewPayload>();
  const [state, setState] = useState<"idle" | "loading" | "saved">("idle");
  const [error, setError] = useState("");

  async function open(read = false) {
    if (state === "loading") return;
    setError("");
    setState("loading");
    try {
      if (read && previewMode !== "none") {
        let text: string | null = null;
        let boundFilePath: string | undefined;
        let fileSize = file.size;
        // 若产物已直接写入项目目录，优先读取真实工作区文件，预览画布支持实时编辑与热更新
        if (file.workspacePath) {
          try {
            const disk = await daemonRpc.request<FsReadResult>("fs.read", { path: file.workspacePath });
            if (!disk.binary) {
              text = disk.content;
              boundFilePath = file.workspacePath;
              fileSize = disk.size;
            }
          } catch {
            // 文件可能已被用户移动/删除，降级读会话附件副本
          }
        }
        if (text === null) {
          const records = await daemonRpc.request<Array<{ id: string; name: string; dataUrl: string }>>("attachment.get", { ids: [file.id] });
          const record = records?.find((item) => item.id === file.id);
          const data = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/.exec(record?.dataUrl ?? "")?.[1];
          if (!data) throw new Error("文件不在本机，或已被清理。");
          const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        const kind = toPreviewKind(previewMode);
        const language = attachmentFormat(file).toLowerCase();
        const previewStore = usePreviewStore.getState();
        if (previewStore.dockMounted) {
          previewStore.openPreview({
            title: file.name,
            kind,
            content: text,
            language,
            source: boundFilePath ? "file" : "artifact",
            filePath: boundFilePath,
            artifactId: boundFilePath ? undefined : file.id,
            mimeType: file.mimeType,
            size: fileSize,
            readOnly: !boundFilePath,
            initialMode: isVisualPreviewKind(kind) ? "preview" : "code"
          });
        } else {
          setPreview({ kind, text, language });
        }
        setState("idle");
        return;
      }
      const records = await daemonRpc.request<Array<{ id: string; name: string; dataUrl: string }>>("attachment.get", { ids: [file.id] });
      const record = records?.find((item) => item.id === file.id);
      const data = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/.exec(record?.dataUrl ?? "")?.[1];
      if (!data) throw new Error("文件不在本机，或已被清理。");
      let saved: boolean;
      if (isTauri()) {
        saved = await invoke<boolean>("save_attachment_download", { fileName: record!.name, data });
      } else {
        // 不用附件自报的媒体类型进入活动 DOM，也不将任意内容作为页面打开。
        const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = record!.name.replace(/[\\/\u0000-\u001f]/g, "_") || "attachment";
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
        saved = true;
      }
      setState(saved ? "saved" : "idle");
    } catch (err) {
      setError(`${read ? "无法预览" : "无法下载"}：${err instanceof Error ? err.message : String(err)}`);
      setState("idle");
    }
  }

  const loading = state === "loading";
  const saveLabel = `下载 ${file.name}`;
  const action = previewable ? `预览 ${file.name}` : saveLabel;
  const downloadIcon = loading ? <Loader2 size={15} className="shrink-0 animate-spin text-fg-muted" /> :
    <Download size={15} className="shrink-0 text-fg-muted" aria-hidden />;
  const status = <>
    {state === "saved" && <span className="px-1 text-[10.5px] text-fg-muted" role="status">{isTauri() ? "已保存文件" : "已发起下载"}</span>}
    {error && <span className="px-1 text-[11px] break-words text-red" role="alert">{error}</span>}
    {preview !== undefined && <ArtifactPreviewDialog file={file} payload={preview} onClose={() => setPreview(undefined)}
      onSave={() => { setPreview(undefined); void open(); }} />}
  </>;
  if (children) return <>
    <button type="button" className="inline text-left text-blue hover:underline aria-disabled:cursor-wait"
      title={action} onClick={() => void open(previewable)} aria-disabled={loading}>
      <FileText size={14} className="mr-1 inline align-text-bottom" aria-hidden />{children}
    </button>{status}
  </>;
  const openInExternalEditor = async () => {
    if (!file.workspacePath || state === "loading") return;
    setError("");
    try {
      await daemonRpc.request("fs.openExternal", {
        path: file.workspacePath,
        app: loadPrefs().defaultFileOpener || undefined
      });
    } catch (err) {
      setError(`无法外部打开：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return <div className="min-w-0 max-w-full">
    <div className="flex w-[min(320px,100%)] items-stretch overflow-hidden rounded-xl bg-subtle">
      <button type="button" className="flex min-h-12 min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-hover aria-disabled:cursor-wait"
        title={action} aria-label={action} onClick={() => void open(previewable)} aria-disabled={loading}>
        <FileLabel file={file} />
        {previewable && !loading && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-surface/80 px-1.5 py-0.5 text-[10.5px] text-fg-muted">
            <Eye size={11} aria-hidden />
            预览
          </span>
        )}
        {!previewable && downloadIcon}
      </button>
      {file.workspacePath && (
        <button
          type="button"
          className="px-2 text-fg-muted hover:bg-hover hover:text-fg"
          title={`在外部应用中打开 ${file.relativePath ?? file.name}`}
          aria-label={`外部打开 ${file.name}`}
          onClick={() => void openInExternalEditor()}
        >
          <ExternalLink size={14} aria-hidden />
        </button>
      )}
      {previewable && <button type="button" className="px-2.5 hover:bg-hover aria-disabled:cursor-wait" title={saveLabel}
        aria-label={saveLabel} onClick={() => void open()} aria-disabled={loading}>{downloadIcon}</button>}
    </div>
    {status}
  </div>;
}

export function DocumentCards({ files, alignEnd = false }: { files: AttachmentDisplay[]; alignEnd?: boolean }) {
  if (!files.length) return null;
  return <div className={`flex w-full min-w-0 flex-wrap gap-1.5 ${alignEnd ? "justify-end" : ""}`} aria-label="文档附件">
    {files.map((file) => <DocumentLink key={file.id} file={file} />)}
  </div>;
}
