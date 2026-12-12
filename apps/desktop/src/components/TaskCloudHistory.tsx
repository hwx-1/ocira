import React, { useCallback, useEffect, useRef, useState } from "react";
import { Cloud, Loader2, RefreshCw, X } from "lucide-react";
import type { CloudSyncStatus } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { CloudHistoryError, listCloudTaskEvents } from "../lib/cloud-history-client";
import { useI18n } from "../lib/i18n";

interface TaskCloudHistoryProps {
  taskId: string;
  /** 仅作本地时间线参照，不用于推断云端完整事件总数。 */
  localLastSeq?: number;
  accountId?: string | null;
}

/** 任务头部的轻量云端历史入口：只读事件数量/seq，不还原或重放任务。 */
export function TaskCloudHistory({ taskId, localLastSeq = 0, accountId }: TaskCloudHistoryProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [status, setStatus] = useState<CloudSyncStatus | null>(null);
  const [eventCount, setEventCount] = useState<number | null>(null);
  const [lastSeq, setLastSeq] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const reset = useCallback(() => {
    generationRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus(null);
    setEventCount(null);
    setLastSeq(null);
    setError(null);
    setLoading(false);
  }, []);

  useEffect(() => {
    setOpen(false);
    setSupported(null);
    reset();
  }, [taskId, accountId, reset]);

  useEffect(() => {
    const onCloudChanged = () => {
      setOpen(false);
      reset();
    };
    window.addEventListener("myagent:cloud-changed", onCloudChanged);
    return () => window.removeEventListener("myagent:cloud-changed", onCloudChanged);
  }, [reset]);

  const load = useCallback(async () => {
    const generation = ++generationRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      let nextStatus: CloudSyncStatus;
      try {
        nextStatus = await daemonRpc.request<CloudSyncStatus>("history.syncStatus");
      } catch (err) {
        if (generation !== generationRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        if (/not found|not implemented|unknown method|method not found|不支持|未实现|404|501/i.test(message)) {
          setSupported(false);
          setOpen(false);
          return;
        }
        throw err;
      }
      if (generation !== generationRef.current) return;
      setStatus(nextStatus);
      setSupported(true);
      if (!nextStatus.linked || !nextStatus.installationId) {
        setEventCount(0);
        setLastSeq(null);
        return;
      }
      try {
        const page = await listCloudTaskEvents({
          deviceId: nextStatus.installationId,
          taskId,
          limit: 200,
          accountId,
          signal: controller.signal
        });
        if (generation !== generationRef.current) return;
        setEventCount(page.events.length);
        setLastSeq(page.lastSeq);
      } catch (err) {
        // 任务尚未上行时云端可能返回 404；保留同步状态，只把事件数视为暂不可用。
        if (err instanceof CloudHistoryError && err.status === 404) {
          setEventCount(0);
          setLastSeq(null);
          return;
        }
        throw err;
      }
    } catch (err) {
      if (controller.signal.aborted || generation !== generationRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(message.slice(0, 180));
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [accountId, taskId]);

  useEffect(() => {
    if (!open) return;
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => {
      window.clearInterval(timer);
      generationRef.current++;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, load]);

  if (supported === false) return null;

  // detail.lastSeq 只覆盖 reducer 可识别的事件，不能当作云端完整性的比较基准。
  const taskState = status?.lastError
    ? t("chat.sync.failed")
    : status?.syncing
      ? t("chat.sync.syncing")
      : lastSeq === null
        ? t("chat.sync.pending")
        : t("chat.sync.synced");

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        className={`flex h-[26px] items-center gap-1 rounded-md px-1.5 text-[11px] hover:bg-hover hover:text-fg disabled:opacity-40 ${
          open ? "bg-active text-fg" : "text-fg-muted"
        }`}
        title={t("task.cloudOpen")}
        onClick={() => {
          setOpen((value) => !value);
          if (!open) reset();
        }}
      >
        <Cloud size={14} />
        <span className="hidden max-[1180px]:hidden min-[1400px]:inline">{t("task.cloudHistory")}</span>
      </button>

      {open && (
        <>
          <button
            type="button"
            aria-label={t("task.cloudClose")}
            className="fixed inset-0 z-20 cursor-default bg-transparent"
            onClick={() => setOpen(false)}
          />
          <div className="absolute top-[32px] right-0 z-30 w-[290px] rounded-xl border border-line-strong bg-surface p-3 text-left shadow-[0_10px_35px_rgba(0,0,0,0.16)]">
            <div className="mb-2 flex items-center gap-1.5">
              <Cloud size={14} className="text-fg-muted" />
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-fg">
                {t("task.cloudHistoryTitle")}
              </span>
              <button
                type="button"
                className="rounded p-0.5 text-fg-faint hover:bg-hover hover:text-fg"
                title={t("common.refresh")}
                onClick={() => void load()}
                disabled={loading}
              >
                <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
              </button>
              <button
                type="button"
                className="rounded p-0.5 text-fg-faint hover:bg-hover hover:text-fg"
                title={t("task.cloudClose")}
                onClick={() => setOpen(false)}
              >
                <X size={13} />
              </button>
            </div>

            {loading && eventCount === null && (
              <div className="flex items-center gap-1.5 py-3 text-[11.5px] text-fg-faint">
                <Loader2 size={13} className="animate-spin" />
                {t("common.loading")}
              </div>
            )}

            {error && <div className="mb-2 text-[11px] leading-[1.5] text-red">{error}</div>}

            {status && !status.linked && (
              <div className="py-1 text-[11.5px] text-fg-faint">{t("chat.sync.local")}</div>
            )}

            {status?.linked && (
              <div className="space-y-1.5 text-[11.5px] text-fg-muted">
                <div className="flex items-center justify-between gap-3">
                  <span>{t("common.status")}</span>
                  <span className={status.lastError ? "text-red" : "text-fg"}>{taskState}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span>{t("task.cloudEventPage")}</span>
                  <span className="tabular-nums text-fg">{eventCount ?? "—"}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span>{t("task.cloudLastSeq")}</span>
                  <span className="tabular-nums text-fg">{lastSeq ?? "—"}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span>{t("task.cloudLocalSeq")}</span>
                  <span className="tabular-nums text-fg-faint">{localLastSeq}</span>
                </div>
                <div className="border-t border-line pt-1.5 text-[10.5px] leading-[1.5] text-fg-faint">
                  {t("task.cloudPending", { tasks: status.pendingTasks, events: status.pendingEvents })}
                </div>
                {status.lastError && (
                  <div className="break-words text-[10.5px] leading-[1.5] text-red" title={status.lastError}>
                    {status.lastError.slice(0, 160)}
                  </div>
                )}
                {!status.lastError && status.lastSuccessAt && (
                  <div className="text-[10.5px] text-fg-faint">
                    {t("task.cloudLastSuccess", { time: new Date(status.lastSuccessAt).toLocaleTimeString() })}
                  </div>
                )}
                {eventCount === 0 && !loading && (
                  <div className="text-[10.5px] leading-[1.5] text-fg-faint">{t("task.cloudUnavailable")}</div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
