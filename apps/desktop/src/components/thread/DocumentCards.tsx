import { useState } from "react";
import { Download, File, FileText, Loader2, Presentation, X } from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { daemonRpc } from "../../lib/daemon-rpc";
import { attachmentFormat, attachmentSize, type AttachmentDisplay } from "../../lib/document-attachments";

function FileLabel({ file }: { file: AttachmentDisplay }) {
  const format = attachmentFormat(file);
  const size = attachmentSize(file.size);
  const Icon = format === "PPTX" ? Presentation : format === "PDF" || format === "DOCX" ? FileText : File;
  const color = format === "PPTX" ? "bg-amber-bg text-amber" : format === "PDF" ? "bg-red-bg text-red" : "bg-blue/10 text-blue";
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

function AttachmentCard({ file }: { file: AttachmentDisplay }) {
  const [state, setState] = useState<"idle" | "loading" | "saved">("idle");
  const [error, setError] = useState("");
  async function download() {
    if (state === "loading") return;
    setError("");
    setState("loading");
    try {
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
      setError(`无法下载：${err instanceof Error ? err.message : String(err)}`);
      setState("idle");
    }
  }

  return (
    <div className="min-w-0 max-w-full">
      <button type="button" className="flex min-h-12 w-[min(270px,100%)] min-w-0 items-center gap-2 rounded-xl bg-subtle px-2.5 py-1.5 text-left hover:bg-hover disabled:cursor-wait"
        title={`下载 ${file.name}`} aria-label={`下载 ${file.name}`} onClick={() => void download()} disabled={state === "loading"}>
        <FileLabel file={file} />
        {state === "loading" ? <Loader2 size={15} className="shrink-0 animate-spin text-fg-muted" /> :
          <Download size={15} className="shrink-0 text-fg-muted" aria-hidden />}
      </button>
      {state === "saved" && <div className="mt-0.5 px-1 text-[10.5px] text-fg-muted" role="status">{isTauri() ? "已保存文件" : "已发起下载"}</div>}
      {error && <div className="mt-0.5 px-1 text-[11px] break-words text-red" role="alert">{error}</div>}
    </div>
  );
}

export function DocumentCards({ files, alignEnd = false }: { files: AttachmentDisplay[]; alignEnd?: boolean }) {
  if (!files.length) return null;
  return <div className={`flex w-full min-w-0 flex-wrap gap-1.5 ${alignEnd ? "justify-end" : ""}`} aria-label="文档附件">
    {files.map((file) => <AttachmentCard key={file.id} file={file} />)}
  </div>;
}
