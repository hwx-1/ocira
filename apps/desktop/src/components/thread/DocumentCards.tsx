import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "../../lib/dialog-focus";
import { ArtifactLinks, Markdown } from "./Markdown";
import {
  Box, Calendar, Download, File, FileArchive, FileCode2, FileSpreadsheet,
  FileText, Loader2, PenTool, Presentation, Workflow, X
} from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { daemonRpc } from "../../lib/daemon-rpc";
import {
  artifactCategory, artifactPreviewMode, attachmentFormat, attachmentSize,
  type ArtifactDisplayCategory, type ArtifactPreviewMode, type AttachmentDisplay
} from "../../lib/document-attachments";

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
      <span className="block truncate text-xs font-medium text-fg" title={file.name}>{file.name}</span>
      <span className="block text-[10.5px] text-fg-muted">{format}{size && ` · ${size}`}</span>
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

type PreviewPayload = { mode: Exclude<ArtifactPreviewMode, "none">; text: string; svgDataUrl?: string };

function ArtifactPreviewDialog({ file, payload, onClose, onSave }: {
  file: AttachmentDisplay; payload: PreviewPayload; onClose: () => void; onSave: () => void;
}) {
  const ref = useDialogFocus({ onClose, initialFocus: "[aria-label=关闭]" });
  const [showSvgSource, setShowSvgSource] = useState(false);
  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/40 p-5" onClick={onClose}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={file.name}
        onClick={event => event.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-line bg-surface text-fg shadow-2xl">
        <div className="flex items-center gap-3 border-b border-line px-5 py-3">
          <FileLabel file={file} />
          {payload.mode === "svg-image" && (
            <button type="button" className="rounded-lg px-2 py-1.5 text-xs text-fg-muted hover:bg-hover hover:text-fg"
              onClick={() => setShowSvgSource(v => !v)}>
              {showSvgSource ? "查看预览" : "查看源码"}
            </button>
          )}
          <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-blue hover:bg-hover" onClick={onSave}>
            <Download size={14} />保存
          </button>
          <button type="button" aria-label="关闭" className="rounded-lg p-1.5 hover:bg-hover" onClick={onClose}><X size={16} /></button>
        </div>
        <div className="min-h-0 overflow-auto break-words px-6 py-5 text-[14px] leading-[1.78] sm:px-10">
          {payload.mode === "markdown" && (
            <ArtifactLinks.Provider value={null}><Markdown text={payload.text} /></ArtifactLinks.Provider>
          )}
          {payload.mode === "svg-image" && !showSvgSource && payload.svgDataUrl && (
            <div className="flex items-center justify-center rounded-xl border border-line bg-subtle p-6">
              {/* Render SVG strictly via <img> so embedded scripts/handlers can never execute in the app DOM. */}
              <img src={payload.svgDataUrl} alt={file.name} className="max-h-[60vh] max-w-full object-contain" />
            </div>
          )}
          {(payload.mode === "code" || (payload.mode === "svg-image" && showSvgSource)) && (
            <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-xl bg-subtle p-4 font-mono text-xs leading-relaxed text-fg">
              <code>{payload.text}</code>
            </pre>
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
      const records = await daemonRpc.request<Array<{ id: string; name: string; dataUrl: string }>>("attachment.get", { ids: [file.id] });
      const record = records?.find((item) => item.id === file.id);
      const data = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/.exec(record?.dataUrl ?? "")?.[1];
      if (!data) throw new Error("文件不在本机，或已被清理。");
      if (read && previewMode !== "none") {
        const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        setPreview({
          mode: previewMode,
          text,
          svgDataUrl: previewMode === "svg-image" ? `data:image/svg+xml;base64,${data}` : undefined
        });
        setState("idle");
        return;
      }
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
  const action = previewable ? `查看 ${file.name}` : saveLabel;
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
  return <div className="min-w-0 max-w-full">
    <div className="flex w-[min(270px,100%)] items-stretch overflow-hidden rounded-xl bg-subtle">
      <button type="button" className="flex min-h-12 min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-hover aria-disabled:cursor-wait"
        title={action} aria-label={action} onClick={() => void open(previewable)} aria-disabled={loading}>
        <FileLabel file={file} />
        {!previewable && downloadIcon}
      </button>
      {previewable && <button type="button" className="px-3 hover:bg-hover aria-disabled:cursor-wait" title={saveLabel}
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
