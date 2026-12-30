import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, RefreshCw, Sparkles, TriangleAlert, X } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { LEGACY_APPROVAL_LIMIT, MEMORY_TEXT_LIMIT as MEMORY_CONTENT_LIMIT } from "@myagent/protocol-sdk";
import { replacementOptions, type ManagedMemory, type ReplacementTarget } from "../lib/memory-manager";
import { useMemoryPages } from "../hooks/useMemoryPages";
import { readMemoryReference } from "../lib/memory-management-rpc";
import { daemonRpc } from "../lib/daemon-rpc";
import { decideMemoryCandidate, isMemoryMethodUnsupported, listMemoryCandidates, memoryTextValid,
  type MemoryCandidate } from "../lib/memory-review-rpc";
import type { ProjectInfo } from "../lib/workspace-types";
import { MemorySummaryEvidence } from "./MemorySummaryEvidence";
import { Button, Note, Select, TextArea } from "./settings/primitives";

interface Props {
  sessionId?: string;
  paging?: boolean;
  connected: boolean;
  projects: readonly ProjectInfo[];
  onMemorySaved: () => Promise<void>;
  memories: readonly ManagedMemory[];
}
type Draft = { id: string; revision: number; projectPath: string; content: string; replacement?: ReplacementTarget };
type Decision = "approve" | "reject";

/** Pending proposals are deliberately separate from the active memory list. */
export function MemoryCandidateReview({ connected, sessionId, paging, projects, onMemorySaved, memories }: Props) {
  const { t } = useI18n();
  const [candidates, setCandidates] = useState<MemoryCandidate[] | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [review, setDraft] = useState<Draft | "stale" | null>(null);
  const draft = review === "stale" ? null : review;
  const [busy, setBusy] = useState<Decision | null>(null);
  const [result, setResult] = useState<"approve" | "reject" | "error" | null>(null);
  const readVersion = useRef(0);
  const writing = useRef(false);

  const refresh = useCallback(async () => {
    if (!connected) return;
    const version = ++readVersion.current;
    try {
      const list = await listMemoryCandidates(sessionId);
      if (version !== readVersion.current) return;
      setCandidates(list);
      // Discard revoked content immediately but explain why the editor disappeared.
      setDraft(old => !old || old === "stale" || list.some(row => row.id === old.id &&
        row.revision === old.revision && row.projectPath === old.projectPath) ? old : "stale");
      setLoadFailed(false);
      setUnsupported(false);
    } catch (err) {
      if (version !== readVersion.current) return;
      setCandidates(null);
      setDraft(null);
      if (isMemoryMethodUnsupported(err)) setUnsupported(true);
      else setLoadFailed(true);
    }
  }, [connected, sessionId]);

  useEffect(() => {
    if (!connected) {
      setCandidates(null);
      setDraft(null);
      setResult(null);
      setLoadFailed(false);
      return;
    }
    void refresh();
    const off = daemonRpc.onEvent((event) => {
      if (event.type === "memory.updated" || event.type === "settings.updated" || event.type === "memory.thread_updated") void refresh();
    });
    return () => { ++readVersion.current; off(); };
  }, [connected, refresh]);

  const visible = (candidates ?? []).filter(candidate =>
    projects.some(project => project.path === candidate.projectPath));
  const current = visible.find(item => item.id === draft?.id);
  const stale = review === "stale" || (draft && (!current || current.revision !== draft.revision || current.projectPath !== draft.projectPath));

  const conflicts = current?.evidence.kind === "session-summary" ? current.evidence.conflicts : undefined;
  const choices = useMemoryPages(paging && current ? sessionId : undefined, memories, {
    projectPath: current?.projectPath, scope: "project", pinned: false
  });
  // A proposed replacement may be older than the first page. Fetch its
  // exact revision without reusing a result after a policy or account change.
  const [lookups, setLookups] = useState<{
    item: MemoryCandidate; generation: readonly ManagedMemory[]; rows: ManagedMemory[];
  }>();
  useEffect(() => {
    if (!paging || !sessionId || !current || !conflicts?.length) return;
    let canceled = false;
    void Promise.allSettled(conflicts.map(ref => readMemoryReference(sessionId, current.projectPath, ref))).then(results => {
      if (!canceled) setLookups({ item: current, generation: memories,
        rows: results.flatMap(result => result.status === "fulfilled" ? [result.value] : []) });
    });
    return () => { canceled = true; };
  }, [paging, current, conflicts, sessionId, memories]);
  const resolved = lookups && lookups.item === current && lookups.generation === memories ? lookups.rows : undefined;
  const loadingChoices = choices.loading || Boolean(paging && conflicts?.length && !resolved);
  const options = useMemo(() => {
    if (!current) return [];
    if (!paging) return replacementOptions(memories, current.projectPath, conflicts);
    const rows = new Map<string, ManagedMemory>();
    for (const row of resolved ?? []) rows.set(row.id, row);
    for (const row of choices.page?.records ?? []) rows.set(row.id, row);
    return replacementOptions([...rows.values()], current.projectPath, conflicts);
  }, [paging, memories, current, conflicts, resolved, choices.page]);
  const matches = options.filter(row => conflicts?.some(ref => ref.id === row.id && ref.updatedAt === row.updatedAt));
  const legacyLimit = !sessionId && (current?.content.length ?? 0) > LEGACY_APPROVAL_LIMIT;
  const selected = options.find(row => row.id === draft?.replacement?.id && row.updatedAt === draft.replacement.updatedAt);
  // Never turn a stale replacement into an ordinary approval without confirmation.
  const invalidTarget = Boolean(draft?.replacement && !selected);
  const selectTarget = (target?: ManagedMemory) => {
    if (!draft || busy || loadFailed) return;
    setDraft({ ...draft, replacement: target ? { id: target.id, updatedAt: target.updatedAt } : undefined });
    setResult(null);
  };

  const decide = async (item: MemoryCandidate, action: Decision) => {
    if (!draft || item !== current || stale || !connected || loadFailed || writing.current) return;
    if (action === "approve" && (legacyLimit || choices.error || loadingChoices || invalidTarget)) return;
    writing.current = true;
    setBusy(action);
    setResult(null);
    try {
      if (!await decideMemoryCandidate(item, action === "approve" ? { content: draft.content, replacement: draft.replacement } : "reject", sessionId)) {
        throw new Error("Unconfirmed memory decision");
      }
      // In-flight reads begun before settlement must not put a finished row back.
      ++readVersion.current;
      setCandidates(rows => rows?.filter(row => row.id !== item.id) ?? null);
      setDraft(null);
      setResult(action);
      if (action === "approve") void onMemorySaved().catch(() => undefined);
    } catch {
      // Preserve editable text while an ordinary failure is retriable. A fresh
      // version or a resolved row will explicitly require reopening the review.
      setResult("error");
      if (draft.replacement) void onMemorySaved().catch(() => undefined);
    } finally {
      await refresh();
      writing.current = false;
      setBusy(null);
    }
  };

  if (!connected || unsupported || (!candidates && !loadFailed) || (!visible.length && !review && !result && !loadFailed)) return null;
  return (
    <details data-memory-proposals className="group/candidate min-w-0 text-xs">
      <summary className="inline-flex cursor-pointer items-center gap-2 rounded-lg py-1 font-medium text-[var(--oc-running)]">
        <Sparkles size={14} aria-hidden />{t("memory.proposals.title")}{visible.length > 0 && <span className="tabular-nums">{visible.length}</span>}
        <ChevronDown size={13} className="group-open/candidate:rotate-180" aria-hidden />
      </summary>
      <p className="my-2 leading-relaxed text-fg-muted">{t("memory.proposals.hint")}</p>
      {loadFailed && <div className="flex flex-wrap items-center gap-2 text-red" role="alert">
        <span>{t("memory.proposals.loadFailed")}</span>
        <Button onClick={() => void refresh()} disabled={busy !== null}><RefreshCw size={13} aria-hidden />{t("common.refresh")}</Button>
      </div>}
      {result && <div className={result === "error" ? "text-red" : "text-green"} role={result === "error" ? "alert" : "status"}>{t(`memory.proposals.${result}`)}</div>}
      {stale && <div className="flex flex-wrap items-center gap-2 text-fg-muted" role="alert">
        <span>{t("memory.proposals.changed")}</span>
        <Button onClick={() => { setDraft(null); setResult(null); }} disabled={busy !== null}>{t("common.cancel")}</Button>
      </div>}
      {!visible.length && !loadFailed && !stale && <Note>{t("memory.proposals.empty")}</Note>}
      <ul className="my-2 list-none space-y-2 p-0">
        {visible.map(item => {
          const owner = projects.find(project => project.path === item.projectPath);
          if (!owner) return null;
          const active = draft?.id === item.id && !stale;
          const summary = item.evidence.kind === "session-summary" ? item.evidence : null;
          const hasConflicts = Boolean(summary?.conflicts?.length);
          const edited = active && draft.content.trim() !== item.content;
          return (
            <li key={item.id} className="grid min-w-0 grid-cols-1 gap-2 rounded-lg bg-surface p-2.5">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 leading-5 text-fg-muted">
                <span className="break-all font-semibold text-fg">{owner.name || owner.path.split(/[\\/]/).pop()}</span>
                {"sourceTaskId" in item ? <>
                  <span className="break-all">{t("memory.proposals.source", { id: item.sourceTaskId, round: item.sourceRound })}</span>
                  <span>{t("memory.proposals.verified")}</span>
                </> : <span>{t(summary?.sources.length === 1 ? "memory.insight.single" : "memory.summary.label")}</span>}
                {hasConflicts && <span className="inline-flex items-center gap-1 font-medium text-amber">
                  <TriangleAlert size={12} aria-hidden />{t("memory.conflict.suggestion")}
                </span>}
              </div>
              {summary && <MemorySummaryEvidence evidence={summary} />}
              {active ? <>
                <Note>{t("memory.proposals.scopeWarning")}</Note>
                {legacyLimit && <span role="alert">{t("memory.proposals.legacyLimit")}</span>}
                {!sessionId && !legacyLimit && <Note>{t("memory.proposals.legacyReview")}</Note>}
                <TextArea rows={summary?.insight ? 4 : 3} className="min-w-0 [overflow-wrap:anywhere]" autoFocus
                  aria-label={t("memory.proposals.edit")} aria-invalid={!memoryTextValid(draft.content)} value={draft.content}
                  readOnly={!sessionId} disabled={busy !== null} onChange={e => setDraft({ ...draft, content: e.target.value })} />
                {conflicts?.length ? <div data-memory-conflicts className="grid min-w-0 grid-cols-1 gap-1.5 text-xs leading-relaxed">
                  <p className="m-0 font-medium">{t("memory.conflict.compare")}</p>
                  {matches.map(row => <div key={row.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-subtle px-2 py-1.5">
                    <span className="min-w-0 flex-1 basis-44 whitespace-pre-wrap [overflow-wrap:anywhere]">{row.content}</span>
                    <Button disabled={busy !== null || loadFailed} onClick={() => selectTarget(row === selected ? undefined : row)}>
                      {row === selected ? <><Check size={12} aria-hidden />{t("memory.replace.reset")}</> : t("memory.conflict.select")}
                    </Button>
                  </div>)}
                  {!loadingChoices && matches.length < conflicts.length && <p className="m-0 text-fg-muted">{t("memory.conflict.unavailable")}</p>}
                  <p role="status" className="m-0 text-amber">
                    {t(edited ? "memory.conflict.edited" : selected && matches.includes(selected) && conflicts.length === 1
                      ? "memory.conflict.replacing" : "memory.conflict.keep")}
                  </p>
                </div> : null}
                {loadingChoices && <Note>{t("common.loading")}</Note>}
                {choices.error && <p role="alert" className="m-0 text-red">{choices.error}</p>}
                {choices.page?.next && <Button onClick={() => void choices.more()} disabled={choices.fetchingMore || busy !== null}>
                  {t("memory.more")}
                </Button>}
                {(options.length > 0 || draft.replacement) && <div className="grid min-w-0 grid-cols-1 gap-1">
                  <span className="text-fg-muted">{t("memory.replace.label")}</span>
                  <Select label={t("memory.replace.label")} value={selected?.id ?? ""} disabled={busy !== null || loadFailed}
                    className="min-w-0 w-full max-w-full"
                    options={[["", t("memory.replace.none")], ...options.map(row => [row.id,
                      row.content.length > 70 ? row.content.slice(0, 70) + "…" : row.content] as [string, string])]}
                    onChange={id => selectTarget(options.find(option => option.id === id))} />
                  {selected && <div className="flex min-w-0 flex-col gap-1 text-fg-muted" role="status">
                    {!matches.includes(selected) && <p className="m-0 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">{selected.content}</p>}
                    <span>{t("memory.replace.hint")}</span>
                  </div>}
                  {!loadingChoices && invalidTarget && <div className="flex flex-wrap items-center gap-2 text-red" role="alert">
                    <span>{t("memory.replace.stale")}</span>
                    <Button disabled={busy !== null} onClick={() => setDraft({ ...draft, replacement: undefined })}>
                      {t("memory.replace.reset")}
                    </Button>
                  </div>}
                </div>}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <span className={memoryTextValid(draft.content) ? "mr-auto text-fg-muted" : "mr-auto text-red"}>
                    {draft.content.trim().length}/{sessionId ? MEMORY_CONTENT_LIMIT : LEGACY_APPROVAL_LIMIT}
                  </span>
                  <Button disabled={busy !== null} onClick={() => { setDraft(null); setResult(null); }}>{t("common.cancel")}</Button>
                  <Button disabled={busy !== null || loadFailed} busy={busy === "reject"} onClick={() => void decide(item, "reject")}>
                    <X size={13} aria-hidden />{t("memory.proposals.rejectAction")}
                  </Button>
                  <Button variant="primary" disabled={busy !== null || loadFailed || Boolean(choices.error) || loadingChoices || invalidTarget || legacyLimit || !memoryTextValid(draft.content)}
                    busy={busy === "approve"} onClick={() => void decide(item, "approve")}>
                    <Check size={13} aria-hidden />{t(selected ? "memory.replace.approve"
                      : hasConflicts && !edited ? "memory.conflict.saveBoth" : "memory.proposals.approveAction")}
                  </Button>
                </div>
              </> : <>
                {!summary?.insight && <p className="m-0 whitespace-pre-wrap leading-relaxed text-fg [overflow-wrap:anywhere]">{item.content}</p>}
                <div className="flex justify-end">
                  <Button disabled={busy !== null || loadFailed || review !== null} onClick={() => {
                    setDraft({ id: item.id, revision: item.revision, projectPath: item.projectPath, content: item.content });
                    setResult(null);
                  }}>{t("memory.proposals.reviewAction")}</Button>
                </div>
              </>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
