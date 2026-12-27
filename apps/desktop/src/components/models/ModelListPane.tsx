import React from "react";
import { ChevronRight, Eye, EyeOff, Search } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { ModelIcon, ProviderBrandIcon } from "../ModelIcon";
import {
  formatContextWindow,
  selectModelByOffset,
  type ModelCatalogFilters,
  type ModelCatalogGroup,
  type ModelCatalogItem,
  type ModelHealthStatus,
  type ModelStatusFilter
} from "./model-pool-view";

function statusDotClass(status: ModelHealthStatus): string {
  if (status === "healthy") return "bg-green";
  if (status === "circuit_open") return "bg-red";
  if (status === "degraded" || status === "pending") return "bg-amber";
  return "bg-fg-faint/50";
}

function itemSubtitle(item: ModelCatalogItem, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (item.hidden) return t("models.status.hidden");
  if (item.pending) return t("models.status.pending");
  if (item.status === "circuit_open") {
    return t("models.status.circuitOpen", { sec: item.endpoint?.circuitOpenRemainingSec ?? 0 });
  }
  if (item.status === "disabled") return t("models.status.disabled");
  if (item.status === "degraded") return t("models.status.degraded");
  if (item.pricing) {
    if (item.pricing.input_per_1k === 0 && item.pricing.output_per_1k === 0) return t("models.tier.free");
    return `${item.pricing.input_per_1k}/${item.pricing.output_per_1k}`;
  }
  if (item.priceTier) return t(`models.tier.${item.priceTier}`);
  return item.modelId;
}

export function CatalogItemIcon({ item, size = 16 }: { item: ModelCatalogItem; size?: number }) {
  const fallback =
    item.source === "byok" ? "byok" : item.source === "official" || item.source === "platform" ? "cloud" : "lm-studio";
  return (
    <ModelIcon
      name={item.upstreamModelIds?.[0] || item.modelId || item.name}
      baseUrl={item.taskModel?.personal?.baseUrl ?? item.endpoint?.baseUrl}
      providerType={item.taskModel?.personal?.providerType ?? item.endpoint?.providerType}
      fallback={fallback}
      size={size}
    />
  );
}

export interface ModelListPaneProps {
  probes?: Record<string, { result?: { ok: boolean; latencyMs: number } }>;
  groups: ModelCatalogGroup[];
  orderedKeys: string[];
  selectedKey: string | null;
  filters: ModelCatalogFilters;
  hiddenCount: number;
  issueCount: number;
  visible: boolean;
  searchRef: React.RefObject<HTMLInputElement | null>;
  rowRefs: React.MutableRefObject<Map<string, HTMLButtonElement>>;
  detailId: string;
  onFiltersChange: (next: ModelCatalogFilters) => void;
  onSelect: (key: string) => void;
  onClearFilters: () => void;
}

export function ModelListPane({
  probes, groups,
  orderedKeys,
  selectedKey,
  filters,
  hiddenCount,
  issueCount,
  visible,
  searchRef,
  rowRefs,
  detailId,
  onFiltersChange,
  onSelect,
  onClearFilters
}: ModelListPaneProps) {
  const { t, lang } = useI18n();
  const hasFilters =
    filters.query.trim().length > 0 ||
    filters.status !== "all" ||
    filters.visionOnly ||
    filters.showHidden;

  const statusTabs: Array<[ModelStatusFilter, string]> = [
    ["all", t("models.filter.all")],
    ["available", t("models.filter.available")],
    ["pending", t("models.filter.pending")],
    ...(issueCount > 0 || filters.status === "issues" ? ([["issues", t("models.filter.issues")]] as Array<[ModelStatusFilter, string]>) : [])
  ];

  return (
    <section
      data-model-list
      aria-label={t("models.detail.listAria")}
      className={`min-h-0 w-full shrink-0 flex-col border-r border-line/60 bg-subtle/40 min-[670px]:flex min-[670px]:w-[300px] ${
        visible ? "flex" : "hidden"
      }`}
    >
      <div className="shrink-0 space-y-2 px-3 pt-2.5 pb-2">
        <label className="oc-field flex items-center gap-2 px-2.5 py-1.5 text-xs text-fg-muted">
          <Search size={13} aria-hidden className="shrink-0" />
          <input
            ref={searchRef}
            type="search"
            aria-label={t("models.search")}
            placeholder={t("models.searchPlaceholder")}
            value={filters.query}
            onChange={(e) => onFiltersChange({ ...filters, query: e.target.value })}
            className="oc-field-inner w-full min-w-0 text-xs text-fg"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !orderedKeys.length) return;
              if (e.key === "ArrowDown" || e.key === "Enter") {
                const target = selectedKey && orderedKeys.includes(selectedKey) ? selectedKey : orderedKeys[0];
                if (!target) return;
                e.preventDefault();
                rowRefs.current.get(target)?.focus();
                if (e.key === "Enter") onSelect(target);
              }
            }}
          />
        </label>

        <div className="flex flex-wrap items-center gap-1">
          {statusTabs.map(([id, label]) => {
            const active = filters.status === id;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => onFiltersChange({ ...filters, status: id })}
                className={`rounded-full px-2 py-0.5 text-[11px] transition-colors ${
                  active ? "bg-accent font-medium text-accent-contrast" : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
                }`}
              >
                {label}
              </button>
            );
          })}
          <button
            type="button"
            aria-pressed={filters.visionOnly}
            onClick={() => onFiltersChange({ ...filters, visionOnly: !filters.visionOnly })}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-colors ${
              filters.visionOnly ? "bg-active font-medium text-fg" : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            <Eye size={10.5} aria-hidden />
            {t("models.filter.vision")}
          </button>
          {(hiddenCount > 0 || filters.showHidden) && (
            <button
              type="button"
              aria-pressed={filters.showHidden}
              onClick={() => onFiltersChange({ ...filters, showHidden: !filters.showHidden })}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-colors ${
                filters.showHidden ? "bg-active font-medium text-fg" : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <EyeOff size={10.5} aria-hidden />
              {t("models.filter.showHidden")}
              {hiddenCount > 0 ? ` (${hiddenCount})` : ""}
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <div className="oc-catalog-head">
          {(lang === "en" ? ["Model", "Channel", "Context", "Status", "Latency"] : ["模型", "服务渠道", "上下文", "状态", "响应时间"])
            .map(label => <span key={label}>{label}</span>)}
        </div>
        {groups.map((entry) => {
          const groupTitle = entry.label ?? t(`models.group.${entry.group}`);
          return (
          <div key={entry.id} className="mb-3 last:mb-0" role="group" aria-label={groupTitle}>
            <div className="flex items-center justify-between gap-1.5 px-2 py-1 text-[11px] font-medium text-fg-faint">
              <span className="flex min-w-0 items-center gap-1.5">
                {entry.iconId && <ProviderBrandIcon id={entry.iconId} size={12} />}
                <span className="truncate">{groupTitle}</span>
              </span>
              <span className="shrink-0 tabular-nums">{entry.items.length}</span>
            </div>
            <div className="space-y-0.5">
              {entry.items.map((item) => {
                const selected = item.key === selectedKey;
                const sub = itemSubtitle(item, t);
                const result = item.endpointId ? probes?.[item.endpointId]?.result : undefined;
                const health = item.status === "circuit_open" ? sub : t(`models.status.${item.status}`);
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-model-select={item.key}
                    ref={(node) => {
                      if (node) rowRefs.current.set(item.key, node);
                      else rowRefs.current.delete(item.key);
                    }}
                    aria-controls={detailId}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => onSelect(item.key)}
                    onKeyDown={(event) => {
                      const nextKey = selectModelByOffset(orderedKeys, item.key, event.key);
                      if (!nextKey) return;
                      event.preventDefault();
                      onSelect(nextKey);
                      rowRefs.current.get(nextKey)?.focus();
                    }}
                    className={`flex w-full min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                      selected ? "bg-active text-fg" : "hover:bg-hover text-fg"
                    } ${item.hidden || item.status === "disabled" ? "opacity-65" : ""}`}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-3">
                      <CatalogItemIcon item={item} size={17} />
                      <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[12.5px] font-medium text-fg">{item.name}</span>
                        {item.capabilities.includes("vision") && (
                          <Eye size={11} className="shrink-0 text-fg-faint" aria-hidden />
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-fg-muted">{sub}</span>
                    </span>
                    </span>
                    <span
                      className={`oc-health-dot h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(item.status)}`}
                      aria-hidden
                    />
                    <span className="oc-cell truncate" title={groupTitle}>{groupTitle}</span>
                    <span className="oc-cell">{item.windowEstimated ? "≈ " : ""}{formatContextWindow(item.contextWindow)}</span>
                    <span className="oc-cell truncate" data-health={item.status} title={health}>{health}</span>
                    <span className="oc-cell tabular-nums">{result?.ok ? result.latencyMs + " ms" : "—"}</span>
                    <ChevronRight size={12} className="shrink-0 text-fg-faint" aria-hidden />
                  </button>
                );
              })}
            </div>
          </div>
          );
        })}

        {!orderedKeys.length && (
          <div className="grid justify-items-start gap-2 px-2.5 py-4 text-xs text-fg-muted" role="status">
            <span>{t("models.noMatches")}</span>
            {hasFilters && (
              <button
                type="button"
                className="font-medium text-fg hover:underline"
                onClick={() => {
                  onClearFilters();
                  searchRef.current?.focus();
                }}
              >
                {t("models.clearFilters")}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
