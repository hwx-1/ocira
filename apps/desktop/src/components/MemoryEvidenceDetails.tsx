import type { MemorySummarySource, ProjectMemoryProvenance } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";

function EvidenceTime({ timestamp }: { timestamp: number }) {
  const { lang } = useI18n();
  const date = new Date(timestamp);
  return <time className="tabular-nums" dateTime={date.toISOString()}>{date.toLocaleString(lang === "zh" ? "zh-CN" : "en")}</time>;
}

/** Owner-local references only. Neither a transcript preview nor an action. */
export function SourceReferences({ sources }: { sources: readonly MemorySummarySource[] }) {
  const { t } = useI18n();
  return <ul className="m-0 list-none p-0">
    {sources.map(source => <li key={source.id} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 py-0.5">
      <span className="min-w-0 select-text [overflow-wrap:anywhere]">
        {t(source.kind === "chat" ? "memory.summary.chat" : "memory.proposals.source", { id: source.id, round: source.turn })}
      </span>
      <EvidenceTime timestamp={source.completedAt} />
      {source.verifiedRevision && <span className="w-full">
        {t("memory.proof.revision")} <code className="select-text break-all">{source.verifiedRevision}</code>
      </span>}
    </li>)}
  </ul>;
}

export function MemoryEvidenceDetails({ evidence }: { evidence: ProjectMemoryProvenance }) {
  const { t } = useI18n();
  const { sources, historicalCheck, supersededAt, supersededBy, edited } = evidence;
  if (!sources?.length && !historicalCheck && !supersededAt && !edited) return null;
  return <details data-memory-provenance className="min-w-0 text-[11px] leading-relaxed text-fg-muted">
    <summary className="cursor-pointer">
      {t("memory.proof.details")}{sources?.length ? " · " + sources.length : ""}
      {edited && <span className="ml-2">{t("memory.proof.edited")}</span>}
    </summary>
    {supersededAt && <p className="mb-1 mt-1.5 [overflow-wrap:anywhere]">
      <EvidenceTime timestamp={supersededAt} /> · {t("memory.proof.inactive")}
      {supersededBy && <> {t("memory.proof.successor")} <code className="select-text">{supersededBy}</code></>}
    </p>}
    {historicalCheck && <p className="mb-1 mt-1.5">
      <code className="select-text break-all font-mono text-fg">{historicalCheck}</code> · {t("memory.proof.historical")}
    </p>}
    {edited && <p className="mb-1 mt-1.5">{t("memory.proof.editedHelp")}</p>}
    {sources && <SourceReferences sources={sources} />}
  </details>;
}
