import React, { useEffect, useState } from "react";
import {
  Activity,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Package,
  Pencil,
  Power,
  RotateCcw
} from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { formatCount } from "../../lib/workspace-types";
import { Button, DangerConfirm, Note } from "../settings/primitives";
import { CatalogItemIcon } from "./ModelListPane";
import { formatContextWindow, type ModelCatalogItem, type ModelHealthStatus } from "./model-pool-view";

export interface ProbeState {
  busy: boolean;
  result?: { ok: boolean; latencyMs: number; message: string };
}

export interface ModelDetailPaneProps {
  item: ModelCatalogItem;
  connected: boolean;
  busyKey: string | null;
  probe?: ProbeState;
  canManageVisibility: boolean;
  onEdit: (item: ModelCatalogItem) => void;
  onActivate: (item: ModelCatalogItem) => void;
  onToggle: (item: ModelCatalogItem) => void;
  onResetCircuit: (item: ModelCatalogItem) => void;
  onProbe: (endpointId: string) => void;
  onDelete: (item: ModelCatalogItem) => void;
  onUnimport: (item: ModelCatalogItem) => void;
  onToggleVisibility: (item: ModelCatalogItem, visible: boolean) => void;
  onOpenPlugins?: () => void;
}

const SECTION_TITLE = "m-0 mb-2 text-[12.5px] font-semibold text-fg";
const CHIP = "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";

function statusChipStyle(status: ModelHealthStatus): string {
  if (status === "healthy") return `${CHIP} bg-green-bg text-green`;
  if (status === "circuit_open") return `${CHIP} bg-red-bg text-red`;
  if (status === "degraded" || status === "pending") return `${CHIP} bg-amber-bg text-amber`;
  return `${CHIP} bg-subtle text-fg-muted`;
}

function statusLabel(
  item: ModelCatalogItem,
  t: (key: string, vars?: Record<string, string | number>) => string
): string {
  if (item.status === "circuit_open") {
    return t("models.status.circuitOpen", { sec: item.endpoint?.circuitOpenRemainingSec ?? 0 });
  }
  return t(`models.status.${item.status}`);
}

function DetailField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(88px,30%)_1fr] gap-x-3 py-1 text-[12.5px] leading-relaxed">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="m-0 min-w-0 break-words text-fg [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function ModelDetailPane({
  item,
  connected,
  busyKey,
  probe,
  canManageVisibility,
  onEdit,
  onActivate,
  onToggle,
  onResetCircuit,
  onProbe,
  onDelete,
  onUnimport,
  onToggleVisibility,
  onOpenPlugins
}: ModelDetailPaneProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [item.key]);

  const locked = !connected || busyKey !== null;
  const probing = Boolean(probe?.busy);

  const copyId = () => {
    const id = item.modelId || item.logicalModelId || item.key;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(id).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      }).catch(() => undefined);
    }
  };

  return (
    <article data-model-detail={item.key} className="grid min-w-0 gap-5 [overflow-wrap:anywhere]">
      {/* 头部身份区 */}
      <header className="flex min-w-0 flex-wrap items-start gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-subtle">
          <CatalogItemIcon item={item} size={22} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-[19px] font-semibold leading-tight tracking-[-0.02em] text-fg">{item.name}</h3>
            <span className={statusChipStyle(item.status)}>{statusLabel(item, t)}</span>
            <span className={`${CHIP} bg-subtle text-fg-muted`}>
              {item.platformLabel ?? t(`models.source.${item.group}`)}
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-muted">
            <code className="rounded bg-subtle px-1.5 py-0.5 font-code text-[11px] text-fg">{item.modelId}</code>
            {item.group !== "platform" && item.logicalModelId && item.logicalModelId !== item.modelId && (
              <code className="rounded bg-subtle px-1.5 py-0.5 font-code text-[11px] text-fg-muted">
                {item.logicalModelId}
              </code>
            )}
            <button
              type="button"
              onClick={copyId}
              title={t("models.detail.copyId")}
              aria-label={t("models.detail.copyId")}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
            >
              {copied ? <Check size={11} className="text-green" /> : <Copy size={11} />}
              <span>{copied ? t("common.copied") : t("common.copy")}</span>
            </button>
          </div>
          {item.description && (
            <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-fg-muted">{item.description}</p>
          )}
        </div>
      </header>

      {/* 状态与权限提示 */}
      {item.hidden && <Note tone="warn">{t("models.detail.hiddenNotice")}</Note>}
      {item.pending && !item.hidden && <Note tone="warn">{t("models.detail.pendingNotice")}</Note>}
      {!item.pending && !item.hidden && item.unavailableReason && (
        <Note tone="warn">{item.unavailableReason}</Note>
      )}
      {item.group === "official" && !item.pending && !item.hidden && (
        <Note>{t("models.detail.officialReadonly")}</Note>
      )}
      {item.group === "platform" && !item.hidden && (
        <Note>{t("models.detail.platformReadonly")}</Note>
      )}
      {item.providerId && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-subtle/60 px-3 py-2 text-xs text-fg-muted">
          <span>{t("models.detail.pluginNotice", { plugin: item.providerId })}</span>
          {onOpenPlugins && (
            <Button onClick={onOpenPlugins}>
              <Package size={13} aria-hidden />
              {t("models.detail.openPlugins")}
            </Button>
          )}
        </div>
      )}

      {/* 主操作栏 */}
      <div className="flex flex-wrap items-center gap-2 border-y border-line/60 py-3">
        {item.canActivate && (
          <Button variant="primary" disabled={locked} onClick={() => onActivate(item)}>
            <KeyRound size={13} aria-hidden />
            {t("models.detail.activate")}
          </Button>
        )}
        {item.canProbe && item.endpointId && (
          <Button
            variant={item.canEdit ? "outline" : "primary"}
            disabled={!connected || probing}
            busy={probing}
            onClick={() => onProbe(item.endpointId!)}
          >
            {!probing && <Activity size={13} aria-hidden />}
            {probing ? t("models.detail.probing") : t("models.detail.probe")}
          </Button>
        )}
        {item.canResetCircuit && (
          <Button disabled={locked} onClick={() => onResetCircuit(item)}>
            <RotateCcw size={13} aria-hidden />
            {t("models.detail.resetCircuit")}
          </Button>
        )}
        {item.canEdit && (
          <Button disabled={locked} onClick={() => onEdit(item)}>
            <Pencil size={13} aria-hidden />
            {t("common.edit")}
          </Button>
        )}
        {item.canToggle && (
          <Button disabled={locked} onClick={() => onToggle(item)}>
            <Power size={13} aria-hidden />
            {item.enabled ? t("common.disable") : t("common.enable")}
          </Button>
        )}
        {canManageVisibility && (
          <Button disabled={locked} onClick={() => onToggleVisibility(item, item.hidden)}>
            {item.hidden ? <Eye size={13} aria-hidden /> : <EyeOff size={13} aria-hidden />}
            {item.hidden ? t("models.detail.show") : t("models.detail.hide")}
          </Button>
        )}
        {item.canDelete && (
          <DangerConfirm
            label={t("common.delete")}
            confirmLabel={t("models.detail.deleteConfirm")}
            disabled={locked}
            onConfirm={() => onDelete(item)}
          />
        )}
        {item.canUnimport && (
          <DangerConfirm
            label={t("models.detail.unimport")}
            confirmLabel={t("models.detail.unimportConfirm")}
            disabled={locked}
            onConfirm={() => onUnimport(item)}
          />
        )}
      </div>

      {/* 实时连通探测结果 */}
      {probe && (
        <div
          role={probe.result?.ok === false ? "alert" : "status"}
          className={`flex items-center gap-2 rounded-xl px-3 py-2 text-xs ${
            probe.busy
              ? "bg-subtle text-fg-muted"
              : probe.result?.ok
                ? "bg-green-bg text-green"
                : "bg-red-bg text-red"
          }`}
        >
          {probe.busy && <Loader2 size={13} className="animate-spin shrink-0" />}
          <span>
            {probe.busy
              ? t("models.detail.probing")
              : probe.result?.ok
                ? t("models.detail.probeOk", { ms: probe.result.latencyMs })
                : t("models.detail.probeFail", { message: probe.result?.message ?? "" })}
          </span>
        </div>
      )}

      {/* 能力与规格 */}
      <section>
        <h4 className={SECTION_TITLE}>{t("models.detail.specs")}</h4>
        <dl className="m-0 grid min-w-0 divide-y divide-line/40 rounded-xl bg-subtle/40 px-3.5 py-1.5">
          <DetailField label={t("models.detail.contextWindow")}>
            {item.windowEstimated
              ? t("models.detail.windowEstimated")
              : item.contextWindow
                ? `${formatContextWindow(item.contextWindow)} (${item.contextWindow.toLocaleString()} tokens)`
                : "—"}
          </DetailField>
          <DetailField label={t("models.detail.capabilities")}>
            <div className="flex flex-wrap gap-1">
              {item.capabilities.length > 0 ? (
                item.capabilities.map((cap) => (
                  <span key={cap} className="rounded-md bg-surface px-1.5 py-0.5 text-[11px] text-fg">
                    {t(`models.cap.${cap}`)}
                  </span>
                ))
              ) : (
                <span className="text-fg-faint">—</span>
              )}
            </div>
          </DetailField>
          {(item.pricing || item.priceTier) && (
            <DetailField label={t("models.detail.pricing")}>
              {item.pricing
                ? item.pricing.input_per_1k === 0 && item.pricing.output_per_1k === 0
                  ? t("models.tier.free")
                  : t("models.detail.pricingRate", {
                      in: item.pricing.input_per_1k,
                      out: item.pricing.output_per_1k
                    })
                : item.priceTier
                  ? t(`models.tier.${item.priceTier}`)
                  : "—"}
            </DetailField>
          )}
          {item.reasoningEfforts && item.reasoningEfforts.length > 0 && (
            <DetailField label={t("models.detail.reasoningEfforts")}>
              <div className="flex flex-wrap gap-1">
                {item.reasoningEfforts.map((effort) => (
                  <code key={effort} className="rounded bg-surface px-1.5 py-0.5 font-code text-[11px]">
                    {effort}
                  </code>
                ))}
              </div>
            </DetailField>
          )}
          {item.upstreamModelIds && item.upstreamModelIds.length > 0 && (
            <DetailField label={t("models.detail.upstreamIds")}>
              <span className="font-code text-[11.5px]">{item.upstreamModelIds.join(" / ")}</span>
            </DetailField>
          )}
          {item.fallbackIds.length > 0 && (
            <DetailField label={t("models.detail.fallbacks")}>
              <span className="font-code text-[11.5px]">{item.fallbackIds.join(" → ")}</span>
            </DetailField>
          )}
        </dl>
      </section>

      {/* 连接与运行健康 */}
      {item.endpoint && (
        <section>
          <h4 className={SECTION_TITLE}>{t("models.detail.health")}</h4>
          <dl className="m-0 grid min-w-0 divide-y divide-line/40 rounded-xl bg-subtle/40 px-3.5 py-1.5">
            <DetailField label={t("models.detail.provider")}>
              <code className="font-code text-[11.5px]">{item.endpoint.providerType}</code>
            </DetailField>
            {item.endpoint.baseUrl && item.endpoint.providerType !== "official-cloud" && (
              <DetailField label={t("models.detail.endpointUrl")}>
                <code className="font-code text-[11.5px] break-all">{item.endpoint.baseUrl}</code>
              </DetailField>
            )}
            <DetailField label={t("models.detail.credential")}>
              <span className="font-code text-[11.5px] text-fg-muted">{item.endpoint.maskedKey || "—"}</span>
            </DetailField>
            <DetailField label={t("models.detail.calls")}>
              <span className="tabular-nums">{formatCount(item.endpoint.totalCalls)}</span>
            </DetailField>
            <DetailField label={t("models.detail.avgLatency")}>
              <span className="tabular-nums">
                {item.endpoint.avgLatencyMs > 0 ? `${item.endpoint.avgLatencyMs} ms` : "—"}
              </span>
            </DetailField>
            {item.endpoint.consecutiveFailures > 0 && (
              <DetailField label={t("models.detail.failures")}>
                <span className="font-medium text-amber tabular-nums">{item.endpoint.consecutiveFailures}</span>
              </DetailField>
            )}
          </dl>
        </section>
      )}
    </article>
  );
}
