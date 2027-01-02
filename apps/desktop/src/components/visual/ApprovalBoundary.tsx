import { Terminal } from "lucide-react";
import { FileTypeIcon } from "../../lib/file-icons";
import { useI18n } from "../../lib/i18n";
import type { ApprovalItem } from "../../lib/workspace-types";

/** Review the host-provided folder/path without resolving relative paths in UI
 * or inferring a target from the model's free-form summary. */
export function ApprovalBoundary({ approval }: { approval: ApprovalItem }) {
  const { t, lang } = useI18n();
  const { filePath, rootPath, externalOutput, outputBytes, escalated, justification } = approval.payload;
  if (approval.actionType === "pty.execCommand" && (rootPath || escalated)) {
    return (
      <div className="grid min-w-0 gap-1.5">
        {escalated && (
          <div data-approval-escalated className="rounded-md bg-amber-bg px-2.5 py-1.5 text-xs leading-5 text-fg">
            <div className="font-medium">
              {lang === "en" ? "Unsandboxed host execution (single command)" : "单次脱沙箱本机执行（真机 / 宿主环境）"}
            </div>
            {justification && (
              <div className="mt-0.5 select-text whitespace-pre-wrap break-words text-fg-muted">{justification}</div>
            )}
            <div className="mt-0.5 text-[11px] text-fg-muted">
              {lang === "en"
                ? "Runs directly outside the OS sandbox for this command only. Global sandbox settings stay unchanged."
                : "仅本条命令直接在本机宿主环境运行，不更改全局沙箱设置。"}
            </div>
          </div>
        )}
        {rootPath && (
          <div className="flex min-w-0 items-start gap-2 text-[13px] leading-6 text-fg-muted">
            <Terminal size={15} className="mt-1 shrink-0" aria-hidden />
            <span className="sr-only">{lang === "en" ? "Working directory" : "工作目录"}</span>
            <bdi className="select-text break-all">{rootPath}</bdi>
          </div>
        )}
      </div>
    );
  }
  if (approval.actionType === "mcp.tool" && !approval.payload.command && approval.payload.args !== undefined) {
    return <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-subtle p-2 font-code text-xs">
      {JSON.stringify(approval.payload.args, null, 2)}
    </pre>;
  }
  if (approval.actionType !== "fs.writeFile" || !filePath && !rootPath) return null;
  return (
    <dl className="m-0 mb-1 grid min-w-0 gap-1 text-[11px] leading-relaxed text-fg-muted">
      {externalOutput && <div className="rounded-md bg-amber-bg px-2 py-1 text-fg">
        {t("permission.approval.externalOutput")}
        {typeof outputBytes === "number" && <span className="block font-code">{outputBytes.toLocaleString()} B</span>}
      </div>}
      {rootPath && !externalOutput && <div className="flex min-w-0 items-start gap-2">
        <dt className="shrink-0 font-medium text-fg">{t("permission.approval.root")}</dt>
        <dd className="m-0 break-all font-code" dir="auto">{rootPath}</dd>
      </div>}
      {filePath && <div className="flex min-w-0 items-start gap-2">
        <dt className="mt-px shrink-0">
          <FileTypeIcon name={filePath} size={15} />
          <span className="sr-only">{t("permission.approval.target")}</span>
        </dt>
        <dd className="m-0 break-all font-code" dir="auto">{filePath}</dd>
      </div>}
    </dl>
  );
}

export function ApprovalOnceNote({ compact = false }: { compact?: boolean }) {
  const { t, lang } = useI18n();
  return <span className={compact ? "text-fg-muted" : "text-[11px] leading-relaxed text-fg-muted"}>
    {compact ? (lang === "en" ? "Once only. Sandbox settings stay unchanged." : "仅本次有效，不更改沙箱设置。") : t("permission.approval.onceScope")}
  </span>;
}
