import React, { useMemo, useState } from "react";
import { Activity, Loader2, Power, RotateCcw } from "lucide-react";
import { isPlatformRoute, type EndpointStatusView, type LogicalModel, type ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { useI18n } from "../../lib/i18n";
import { stripPlatformPrefix } from "../../lib/task-models";
import { formatCount } from "../../lib/workspace-types";
import { ModelIcon } from "../ModelIcon";
import { Button, DangerConfirm, Note } from "../settings/primitives";
import { canBatchProbe } from "./model-pool-view";
import type { ProbeState } from "./ModelDetailPane";

export interface ModelChannelsPaneProps {
  endpoints: EndpointStatusView[];
  logicalModels: LogicalModel[];
  usageSummary?: ModelPoolSnapshot["usageSummary"];
  connected: boolean;
  busyKey: string | null;
  probes: Record<string, ProbeState>;
  onProbe: (endpointId: string) => Promise<void>;
  onToggle: (endpointId: string, enabled: boolean) => Promise<void>;
  onDelete: (endpointId: string) => Promise<void>;
}

const CHIP = "inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap";

function statusRank(ep: EndpointStatusView): number {
  if (ep.enabled && ep.status === "circuit_open") return 0;
  if (ep.enabled && ep.status === "degraded") return 1;
  if (ep.enabled) return 2;
  return 3;
}

export function ModelChannelsPane({
  endpoints,
  logicalModels,
  usageSummary,
  connected,
  busyKey,
  probes,
  onProbe,
  onToggle,
  onDelete
}: ModelChannelsPaneProps) {
  const { t } = useI18n();
  const [probingAll, setProbingAll] = useState(false);

  const logicalById = useMemo(
    () => new Map(logicalModels.map((lm) => [lm.id, lm])),
    [logicalModels]
  );

  const sorted = useMemo(
    () => [...endpoints].sort((a, b) => statusRank(a) - statusRank(b) || a.logicalModelId.localeCompare(b.logicalModelId)),
    [endpoints]
  );

  const onlineCount = endpoints.filter((ep) => ep.enabled && ep.status === "healthy").length;
  const issueCount = endpoints.filter((ep) => ep.enabled && ep.status !== "healthy").length;
  const totalTokens = (usageSummary?.totalInputTokens ?? 0) + (usageSummary?.totalOutputTokens ?? 0);

  const batchTargets = sorted.filter(canBatchProbe);
  const probeAll = async () => {
    if (!connected || probingAll) return;
    setProbingAll(true);
    try {
      for (const ep of batchTargets) {
        await onProbe(ep.endpointId);
      }
    } finally {
      setProbingAll(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-6">
      {/* 顶部运行指标概览 */}
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl bg-subtle/50 px-3.5 py-2.5">
          <div className="text-[18px] font-semibold text-fg tabular-nums">{onlineCount}</div>
          <div className="mt-0.5 text-[11px] text-fg-muted">{t("models.channels.healthyCount")}</div>
        </div>
        <div className="rounded-xl bg-subtle/50 px-3.5 py-2.5">
          <div className={`text-[18px] font-semibold tabular-nums ${issueCount > 0 ? "text-amber" : "text-fg"}`}>
            {issueCount}
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">{t("models.channels.issueCount")}</div>
        </div>
        <div className="rounded-xl bg-subtle/50 px-3.5 py-2.5">
          <div className="text-[18px] font-semibold text-fg tabular-nums">
            {formatCount(usageSummary?.totalCalls ?? 0)}
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">{t("models.channels.totalCalls")}</div>
        </div>
        <div className="rounded-xl bg-subtle/50 px-3.5 py-2.5">
          <div className="text-[18px] font-semibold text-fg tabular-nums">{formatCount(totalTokens)}</div>
          <div className="mt-0.5 text-[11px] text-fg-muted">{t("models.channels.totalTokens")}</div>
        </div>
      </div>

      {/* 工具条 */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-fg">
          {t("models.tab.channels")} ({endpoints.length})
        </span>
        <Button
          disabled={!connected || probingAll || !batchTargets.length}
          title={t("models.channels.probeHint")}
          busy={probingAll}
          onClick={() => void probeAll()}
        >
          {!probingAll && <Activity size={13} aria-hidden />}
          {probingAll ? t("models.channels.probingAll") : t("models.channels.probeAll")}
        </Button>
      </div>

      {!sorted.length ? (
        <div className="rounded-xl bg-subtle/40 px-4 py-8 text-center text-xs text-fg-muted">
          {t("models.channels.empty")}
        </div>
      ) : (
        <div className="divide-y divide-line/60 rounded-xl bg-subtle/30">
          {sorted.map((ep) => {
            const logical = logicalById.get(ep.logicalModelId);
            const probe = probes[ep.endpointId];
            const isCloud = ep.providerType === "official-cloud";
            const isPlatform = isPlatformRoute(ep.logicalModelId);
            const canToggle = !isCloud && !isPlatform;
            const canDelete = !ep.official && !isCloud && !isPlatform;
            const statusText = !ep.enabled
              ? t("models.status.disabled")
              : ep.status === "circuit_open"
                ? t("models.status.circuitOpen", { sec: ep.circuitOpenRemainingSec })
                : ep.status === "degraded"
                  ? t("models.status.degraded")
                  : t("models.status.healthy");
            const statusCls = !ep.enabled
              ? `${CHIP} bg-subtle text-fg-muted`
              : ep.status === "circuit_open"
                ? `${CHIP} bg-red-bg text-red`
                : ep.status === "degraded"
                  ? `${CHIP} bg-amber-bg text-amber`
                  : `${CHIP} bg-green-bg text-green`;

            return (
              <div key={ep.endpointId} className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
                <ModelIcon
                  name={ep.actualModelName || logical?.displayName || ep.logicalModelId}
                  baseUrl={ep.baseUrl}
                  providerType={ep.providerType}
                  fallback={isCloud ? "cloud" : "byok"}
                  size={17}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-fg">
                      {stripPlatformPrefix(logical?.displayName ?? ep.logicalModelId, ep.platformLabel)}
                    </span>
                    <span className={statusCls}>{statusText}</span>
                    {ep.platformLabel && (
                      <span className={`${CHIP} bg-subtle text-fg-muted`}>{ep.platformLabel}</span>
                    )}
                    <span className={`${CHIP} bg-subtle text-fg-muted`}>{ep.providerType}</span>
                    <span className={`${CHIP} bg-subtle text-fg-muted`}>
                      {t("models.channels.weight", { w: ep.weight })}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-code text-[11px] text-fg-muted">
                    <span className="truncate">{ep.actualModelName}</span>
                    <span>·</span>
                    <span>{ep.maskedKey}</span>
                    {ep.totalCalls > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          {formatCount(ep.totalCalls)} / {ep.avgLatencyMs}ms
                        </span>
                      </>
                    )}
                  </div>
                  {probe && (
                    <div
                      className={`mt-1 text-[11px] ${
                        probe.busy ? "text-fg-muted" : probe.result?.ok ? "text-green" : "text-red"
                      }`}
                    >
                      {probe.busy ? (
                        <span className="inline-flex items-center gap-1">
                          <Loader2 size={11} className="animate-spin" />
                          {t("models.detail.probing")}
                        </span>
                      ) : probe.result?.ok ? (
                        t("models.detail.probeOk", { ms: probe.result.latencyMs })
                      ) : (
                        t("models.detail.probeFail", { message: probe.result?.message ?? "" })
                      )}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {ep.enabled && (
                    <Button
                      disabled={!connected || Boolean(probe?.busy)}
                      busy={Boolean(probe?.busy)}
                      onClick={() => void onProbe(ep.endpointId)}
                    >
                      {!probe?.busy && <Activity size={12} aria-hidden />}
                      {t("models.detail.probe")}
                    </Button>
                  )}
                  {ep.enabled && ep.status === "circuit_open" && canToggle && (
                    <Button
                      disabled={!connected || busyKey !== null}
                      onClick={() => void onToggle(ep.endpointId, true)}
                    >
                      <RotateCcw size={12} aria-hidden />
                      {t("models.detail.resetCircuit")}
                    </Button>
                  )}
                  {canToggle && (
                    <Button
                      disabled={!connected || busyKey !== null}
                      onClick={() => void onToggle(ep.endpointId, !ep.enabled)}
                    >
                      <Power size={12} aria-hidden />
                      {ep.enabled ? t("common.disable") : t("common.enable")}
                    </Button>
                  )}
                  {canDelete && (
                    <DangerConfirm
                      label={t("common.delete")}
                      confirmLabel={t("models.detail.deleteConfirm")}
                      disabled={!connected || busyKey !== null}
                      onConfirm={() => void onDelete(ep.endpointId)}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Note>{t("models.channels.gatewayNote")}</Note>
    </div>
  );
}
