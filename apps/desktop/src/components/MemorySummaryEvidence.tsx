import { MEMORY_SUMMARY_LABELS, type SummaryCandidate } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";
import { SourceReferences } from "./MemoryEvidenceDetails";

/** Keep the original proof visible during editing. Sources are local references,
 * not transcript previews, and commands are plain text, never action buttons. */
export function MemorySummaryEvidence({ evidence }: { evidence: SummaryCandidate["evidence"] }) {
  const { lang, t } = useI18n();
  const { insight, sources } = evidence;
  const label = (value: string) => lang === "en" ? MEMORY_SUMMARY_LABELS[value] ?? value : value;
  const count = sources.length;
  return (
    <div data-memory-insight={insight?.kind ?? "preference"} className="grid min-w-0 grid-cols-1 gap-1.5 leading-relaxed">
      {insight && (insight.kind === "verification" ? <>
        <p className="m-0 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="font-medium text-fg">{t("memory.insight.verification")}</span>
          <span className="text-fg-muted">{label(insight.purpose)}</span>
          <code className="select-text break-all font-mono text-fg">{insight.check}</code>
        </p>
        <p className="m-0 text-fg-muted">{t("memory.insight.passed", { count })}</p>
      </> : insight.kind === "incident" ? <>
        <dl className="m-0 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="text-fg-muted">{t("memory.insight.symptom")}</dt>
          <dd className="m-0 [overflow-wrap:anywhere]">
            <strong className="font-medium text-fg">{label(insight.symptom)}</strong>
            <span className="ml-2 text-fg-muted">{label(insight.topic)}</span>
          </dd>
          <dt className="text-fg-muted">{t("memory.insight.cause")}</dt>
          <dd className="m-0 text-fg [overflow-wrap:anywhere]">{label(insight.cause)}</dd>
          <dt className="text-fg-muted">{t("memory.insight.remedy")}</dt>
          <dd className="m-0 text-fg [overflow-wrap:anywhere]">{label(insight.remedy)}</dd>
        </dl>
        <p className="m-0 text-fg-muted">{t("memory.insight.incidentHelp")}</p>
      </> : <dl className="m-0 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-fg-muted">{t(insight.kind === "decision" ? "memory.insight.decision" : "memory.insight.ruledOut")}</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          <strong className="font-medium text-fg">{label(insight.choice)}</strong>
          <span className="ml-2 text-fg-muted">{label(insight.topic)}</span>
        </dd>
        <dt className="text-fg-muted">{t("memory.insight.why")}</dt>
        <dd className="m-0 text-fg [overflow-wrap:anywhere]">{label(insight.kind === "decision" ? insight.rationale : insight.reason)}</dd>
      </dl>)}
      <details className="min-w-0 text-fg-muted">
        <summary className="cursor-pointer">{t("memory.summary.sources")} · {count}</summary>
        {insight && <p className="mb-1 mt-1.5">{t(insight.kind === "verification" ? "memory.insight.receipts"
          : count === 1 || insight.kind === "incident" ? "memory.insight.ownerStatement" : "memory.insight.statements")}</p>}
        <SourceReferences sources={sources} />
      </details>
    </div>
  );
}
