import { useI18n } from "../../lib/i18n";
import type { ApprovalItem } from "../../lib/workspace-types";

/** Review the host-provided folder/path without resolving relative paths in UI
 * or inferring a target from the model's free-form summary. */
export function ApprovalBoundary({ approval }: { approval: ApprovalItem }) {
  const { t } = useI18n();
  const { filePath, rootPath, externalOutput, outputBytes } = approval.payload;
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
      {rootPath && !externalOutput && <div>
        <dt className="font-medium text-fg">{t("permission.approval.root")}</dt>
        <dd className="m-0 break-all font-code" dir="auto">{rootPath}</dd>
      </div>}
      {filePath && <div>
        <dt className="font-medium text-fg">{t("permission.approval.target")}</dt>
        <dd className="m-0 break-all font-code" dir="auto">{filePath}</dd>
      </div>}
    </dl>
  );
}

export function ApprovalOnceNote() {
  const { t } = useI18n();
  return <span className="text-[11px] leading-relaxed text-fg-muted">{t("permission.approval.onceScope")}</span>;
}
