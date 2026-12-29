import React, { useCallback, useEffect, useRef, useState } from "react";
import { Database, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import type { MemoryIndexStatus, MemoryPolicyView, MemoryUsageAction, MemoryUsageEntry } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import {
  clearMemoryUsageLog,
  loadMemoryIndexStatus,
  loadMemoryUsage,
  rebuildMemoryIndex
} from "../lib/memory-management-rpc";
import { useI18n } from "../lib/i18n";
import { Button, Note } from "./settings/primitives";

interface MemoryActivityPanelProps {
  policy: MemoryPolicyView;
  connected: boolean;
  thread?: { threadKind: "chat" | "task"; threadId: string };
  compact?: boolean;
}

const ACTION_TONE: Record<MemoryUsageAction, string> = {
  recalled: "text-blue",
  tool_read: "text-blue",
  auto_saved: "text-green",
  auto_updated: "text-green",
  tool_saved: "text-green",
  tool_forgotten: "text-amber"
};

export function MemoryActivityPanel({ policy, connected, thread, compact }: MemoryActivityPanelProps) {
  const { lang, t } = useI18n();
  const [entries, setEntries] = useState<MemoryUsageEntry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [indexStatus, setIndexStatus] = useState<MemoryIndexStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const readVersion = useRef(0);

  const refresh = useCallback(async () => {
    if (!connected || !policy.usageAudit) return;
    const version = ++readVersion.current;
    try {
      const [usage, index] = await Promise.all([
        loadMemoryUsage(policy.sessionId, {
          ...(thread ? { threadKind: thread.threadKind, threadId: thread.threadId } : {}),
          limit: compact ? 15 : 50
        }),
        !compact && policy.indexControl ? loadMemoryIndexStatus(policy.sessionId).catch(() => null) : Promise.resolve(null)
      ]);
      if (version !== readVersion.current) return;
      setEntries(usage.entries);
      setTotal(usage.total);
      if (index) setIndexStatus(index);
      setError(null);
    } catch (err) {
      if (version !== readVersion.current) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [connected, policy.sessionId, policy.usageAudit, policy.indexControl, thread?.threadKind, thread?.threadId, compact]);

  useEffect(() => {
    void refresh();
    const off = daemonRpc.onEvent(event => {
      if (event.type === "memory.updated" || event.type === "settings.updated") void refresh();
    });
    return () => { ++readVersion.current; off(); };
  }, [refresh]);

  const handleRebuild = async () => {
    if (busy || !connected || !policy.indexControl || !policy.memoryEnabled) return;
    setBusy("rebuild");
    setError(null);
    setStatus(null);
    try {
      const result = await rebuildMemoryIndex(policy, policy.semantic !== "off");
      setStatus(t("memory.index.rebuilt", { count: result.lexicalIndexed }));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleClear = async () => {
    if (busy || !connected || !entries?.length) return;
    setBusy("clear");
    setError(null);
    setStatus(null);
    try {
      const res = await clearMemoryUsageLog(policy, thread);
      setStatus(t("memory.activity.cleared", { count: res.cleared }));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  if (!policy.usageAudit) return null;

  return (
    <div className={compact ? "mt-2 border-t border-line pt-2 text-xs" : "grid gap-3 text-xs"} data-memory-activity>
      {!compact && indexStatus && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-subtle px-3 py-2.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="inline-flex items-center gap-1.5 font-semibold text-fg">
              <Database size={13} aria-hidden />
              {t("memory.index.title")}
            </span>
            <span className="text-fg-muted tabular-nums">
              {t("memory.index.stats", {
                lexical: indexStatus.lexicalIndexed,
                total: indexStatus.totalActive,
                semantic: indexStatus.semanticIndexed,
                mode: t(`memory.index.mode.${indexStatus.semanticMode}`)
              })}
            </span>
          </div>
          <Button disabled={!connected || busy !== null || !policy.memoryEnabled} busy={busy === "rebuild"}
            onClick={() => void handleRebuild()}>
            <RefreshCw size={12} aria-hidden />
            {t("memory.index.rebuild")}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-fg">
          <Sparkles size={13} aria-hidden />
          {t(compact ? "memory.activity.threadTitle" : "memory.activity.title")}
          {total > 0 && <span className="font-normal tabular-nums text-fg-muted">({total})</span>}
        </span>
        <div className="flex items-center gap-1.5">
          <Button disabled={!connected || busy !== null} onClick={() => void refresh()}>
            <RefreshCw size={12} aria-hidden />
            {t("common.refresh")}
          </Button>
          {total > 0 && (
            <Button disabled={!connected || busy !== null} busy={busy === "clear"} onClick={() => void handleClear()}>
              <Trash2 size={12} aria-hidden />
              {t("memory.activity.clear")}
            </Button>
          )}
        </div>
      </div>
      {error && <p className="m-0 text-red" role="alert">{error}</p>}
      {status && <p className="m-0 text-green" role="status">{status}</p>}
      {entries === null && !error && <Note>{t("common.loading")}</Note>}
      {entries && entries.length === 0 && <Note>{t(compact ? "memory.activity.threadEmpty" : "memory.activity.empty")}</Note>}
      {entries && entries.length > 0 && (
        <ul className={`m-0 list-none space-y-1.5 p-0 ${compact ? "max-h-48 overflow-y-auto" : ""}`}>
          {entries.map(item => (
            <li key={item.id} className="grid gap-1 rounded-lg bg-subtle px-2.5 py-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
                <span className={`font-semibold ${ACTION_TONE[item.action]}`}>
                  {t(`memory.activity.action.${item.action}`)}
                </span>
                <span>{t(`personalization.scope.${item.scope}`)}</span>
                <span className="rounded bg-active px-1.5 py-0.5">{t(`memory.category.${item.category}`)}</span>
                <span className="ml-auto tabular-nums">{new Date(item.createdAt).toLocaleString(lang)}</span>
              </div>
              <p className="m-0 text-fg [overflow-wrap:anywhere]">
                {item.preview ?? t("memory.activity.deletedPreview")}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
