import React, { useEffect, useRef, useState } from "react";
import { Brain } from "lucide-react";
import { Popover } from "radix-ui";
import { MemoryPolicyViewSchema, type MemoryPolicyView } from "@myagent/protocol-sdk";
import { useI18n } from "../lib/i18n";
import { daemonRpc } from "../lib/daemon-rpc";
import { isMemoryMethodUnsupported, readThreadMemory, updateThreadMemory,
  type ThreadMemory, type ThreadMemoryPatch, type ThreadMemoryTarget } from "../lib/memory-review-rpc";
import { MemoryActivityPanel } from "./MemoryActivityPanel";
import { Button, Row, Switch } from "./settings/primitives";

/** Key the control by its persistent target so a late reply can never update another thread. */
export function ThreadMemoryControls({ target, disabled }: { target: ThreadMemoryTarget; disabled?: boolean }) {
  return <Controls key={target.kind + ":" + target.id} target={target} disabled={disabled} />;
}

type MemoryProps = { target: ThreadMemoryTarget; disabled?: boolean };

function Controls({ target, disabled }: MemoryProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open && !disabled} onOpenChange={setOpen}>
      <Popover.Trigger type="button" disabled={disabled} className="oc-button oc-button--icon size-7 shrink-0"
        aria-label={t("memory.thread.title")} title={t("memory.thread.title")}>
        <Brain size={15} aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content sideOffset={8} align="end" aria-label={t("memory.thread.title")}
          className="oc-dialog-surface z-[100] w-80 max-w-[calc(100vw-24px)] p-3">
          <ThreadMemoryPanel target={target} disabled={disabled} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Mounted only in an open popover, shared by chat and the task action menu. */
export function ThreadMemoryPanel({ target, disabled }: MemoryProps) {
  const { t } = useI18n();
  const { id, kind } = target;
  const [state, setState] = useState<ThreadMemory | null>(null);
  const [policy, setPolicy] = useState<MemoryPolicyView | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const readVersion = useRef(0);
  const writing = useRef(false);
  const refresh = React.useCallback(async () => {
    const version = ++readVersion.current;
    setLoading(true);
    try {
      const [result, rawPolicy] = await Promise.all([
        readThreadMemory({ id, kind }),
        daemonRpc.request("memory.v2.policy", { op: "get" }).then(res => MemoryPolicyViewSchema.safeParse(res)).catch(() => null)
      ]);
      if (version !== readVersion.current) return;
      setState(result);
      setPolicy(rawPolicy?.success ? rawPolicy.data : null);
      setFailed(false);
    } catch (error) {
      if (version !== readVersion.current) return;
      if (isMemoryMethodUnsupported(error)) setUnsupported(true);
      else { setState(null); setFailed(true); }
    } finally {
      if (version === readVersion.current) setLoading(false);
    }
  }, [id, kind]);

  useEffect(() => {
    if (disabled) return;
    void refresh();
    const off = daemonRpc.onEvent(event => {
      if ((event.type === "settings.updated" || event.type === "memory.updated"
        || (event.type === "memory.thread_updated" && event.kind === kind && event.id === id)) && !writing.current) void refresh();
    });
    return () => { ++readVersion.current; off(); };
  }, [disabled, id, kind, refresh]);

  const write = async (patch: ThreadMemoryPatch) => {
    if (writing.current || disabled || loading || !state) return;
    writing.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const saved = await updateThreadMemory({ id, kind }, patch);
      setState(saved);
    } catch {
      setFailed(true);
      setState(null);
    } finally {
      setBusy(false);
      writing.current = false;
    }
  };

  if (unsupported) return <p role="status" className="m-0 text-xs text-fg-muted">{t("thread.actions.noMemory")}</p>;
  return (
    <div data-thread-memory>
      <h3 className="m-0 mb-1 text-[13px] font-semibold text-fg">{t("memory.thread.title")}</h3>
      <p className="my-1 text-xs leading-relaxed text-fg-muted">{t("memory.thread.scope")}</p>
      {failed && <div className="flex flex-wrap items-center gap-2 text-xs text-red" role="alert">
        <span>{t("memory.thread.failed")}</span>
        <Button onClick={() => void refresh()} disabled={loading || busy}>{t("common.refresh")}</Button>
      </div>}
      {loading && !state && <p role="status" className="text-xs text-fg-muted">{t("common.loading")}</p>}
      {state && <>
        <Row label={t("memory.thread.read")} desc={t(state.read && !state.effectiveRead ? "memory.thread.disabled" : "memory.thread.readHint")}>
          <Switch checked={state.read} disabled={loading || busy} onChange={read => void write({ read })} />
        </Row>
        <Row label={t(state.contributionMode === "candidate" ? "memory.thread.suggest" : "memory.thread.remember")} desc={t(state.contribute && !state.effectiveContribute ? "memory.thread.disabled" :
          state.contributionMode === "candidate" ? "memory.thread.taskHint" : "memory.thread.chatHint")}>
          <Switch checked={state.contribute} disabled={loading || busy} onChange={contribute => void write({ contribute })} />
        </Row>
        {state.summarize !== undefined && <Row label={t("memory.summary.thread")}
          desc={t(!state.summaryProjectEnabled ? "memory.summary.first" : !state.read || !state.contribute || !state.effectiveRead
            ? "memory.summary.require" : "memory.summary.threadHint")}>
          <Switch checked={state.summarize}
            disabled={loading || busy || (!state.summarize && (!state.summaryProjectEnabled || !state.effectiveRead || !state.contribute))}
            onChange={summarize => void write({ summarize })} />
        </Row>}
        {policy?.usageAudit && (
          <MemoryActivityPanel policy={policy} connected={!disabled} thread={{ threadKind: kind, threadId: id }} compact />
        )}
      </>}
    </div>
  );
}
