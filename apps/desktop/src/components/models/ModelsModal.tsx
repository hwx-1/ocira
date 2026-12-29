import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, Cpu, Loader2, Plus, RefreshCw, X } from "lucide-react";
import type {
  AddPersonalModelInput,
  CreateEndpointInput,
  LogicalModel,
  ModelPoolSnapshot,
  TaskModelOption,
  UnimportLocalAgentInput,
  UpdatePersonalModelInput
} from "@myagent/protocol-sdk";
import { useDialogFocus } from "../../lib/dialog-focus";
import { useI18n } from "../../lib/i18n";
import { LocalAppsImportPanel } from "../LocalAppsImportPanel";
import { PlatformAccount } from "../PlatformAccount";
import { Button } from "../settings/primitives";
import { ModelChannelsPane } from "./ModelChannelsPane";
import { ModelDetailPane, type ProbeState } from "./ModelDetailPane";
import { ModelFormPane, type ModelFormState } from "./ModelFormPane";
import { ModelListPane } from "./ModelListPane";
import {
  DEFAULT_MODEL_FILTERS,
  buildModelCatalog,
  computeModelPoolStats,
  filterModelCatalog,
  groupModelCatalog,
  toggleHiddenId,
  type ModelCatalogFilters,
  type ModelCatalogItem
} from "./model-pool-view";

export type ModelPoolTab = "catalog" | "platform" | "local" | "channels";

export interface ModelsModalProps {
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  snapshot?: ModelPoolSnapshot | null;
  hiddenIds?: readonly string[];
  connected?: boolean;
  initialTab?: ModelPoolTab;
  onAddPersonal: (input: AddPersonalModelInput) => Promise<void>;
  onUpdatePersonal: (input: UpdatePersonalModelInput) => Promise<void>;
  onAddEndpoint?: (input: CreateEndpointInput) => Promise<void>;
  onDeleteEndpoint?: (endpointId: string) => Promise<void>;
  onProbeEndpoint?: (endpointId: string) => Promise<{ ok: boolean; latencyMs: number; message: string }>;
  onUnimportLocal?: (input: UnimportLocalAgentInput) => Promise<void>;
  onLoadRemoteModels: (input: Pick<AddPersonalModelInput, "providerType" | "baseUrl" | "apiKey">) => Promise<string[]>;
  onToggle: (id: string, enabled: boolean) => Promise<void>;
  onUpdateHiddenIds?: (hiddenIds: string[]) => Promise<void>;
  onOpenPlugins?: () => void;
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

const ICON_BTN = "oc-button oc-button--icon oc-button--compact";

export function ModelsModal({
  models,
  taskModels,
  snapshot,
  hiddenIds = [],
  connected = true,
  initialTab = "catalog",
  onAddPersonal,
  onUpdatePersonal,
  onAddEndpoint,
  onDeleteEndpoint,
  onProbeEndpoint,
  onUnimportLocal,
  onLoadRemoteModels,
  onToggle,
  onUpdateHiddenIds,
  onOpenPlugins,
  onClose,
  onRefresh
}: ModelsModalProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<ModelPoolTab>(initialTab);
  const [openedPlatform, setOpenedPlatform] = useState(initialTab === "platform");
  const [filters, setFilters] = useState<ModelCatalogFilters>(DEFAULT_MODEL_FILTERS);
  const [requestedKey, setRequestedKey] = useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [form, setForm] = useState<ModelFormState | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const headingId = useId();
  const detailId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const rightPaneRef = useRef<HTMLElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());

  const catalog = useMemo(
    () => buildModelCatalog({ models, taskModels, snapshot, hiddenIds }),
    [models, taskModels, snapshot, hiddenIds]
  );
  const endpoints = snapshot?.endpoints ?? [];
  const stats = useMemo(() => computeModelPoolStats(catalog, endpoints), [catalog, endpoints]);
  const platformCount = useMemo(() => catalog.filter((item) => item.group === "platform" && !item.hidden).length, [catalog]);
  const platformCountsByAccount = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of catalog) {
      if (item.group === "platform" && !item.hidden && item.platformAccountId) {
        counts[item.platformAccountId] = (counts[item.platformAccountId] ?? 0) + 1;
      }
    }
    return counts;
  }, [catalog]);
  const showPlatform = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const visibleItems = useMemo(() => filterModelCatalog(catalog, filters), [catalog, filters]);
  const groups = useMemo(() => groupModelCatalog(visibleItems), [visibleItems]);
  const orderedKeys = useMemo(() => groups.flatMap((g) => g.items.map((item) => item.key)), [groups]);

  const selectedKey = requestedKey && orderedKeys.includes(requestedKey) ? requestedKey : orderedKeys[0] ?? null;
  const selectedItem = visibleItems.find((item) => item.key === selectedKey) ?? null;
  const showingRightMobile = mobileDetail && (Boolean(form) || Boolean(selectedItem));

  const handleClose = useCallback(() => {
    if (busyKey !== null) return;
    if (form) {
      setForm(null);
      return;
    }
    onClose();
  }, [busyKey, form, onClose]);

  const dialogRef = useDialogFocus({
    onClose: handleClose,
    initialFocus: tab === "catalog" ? "input[type=search]" : undefined
  });

  useEffect(() => {
    if (rightPaneRef.current) rightPaneRef.current.scrollTop = 0;
  }, [selectedKey, form?.mode]);

  const refresh = async () => {
    if (!connected || refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const openAddForm = (prefill?: { modelId?: string; displayName?: string; appLabel?: string }) => {
    setTab("catalog");
    setForm({ mode: "add", prefill });
    setMobileDetail(true);
    setError(null);
    setNotice(null);
  };

  const openEditForm = (item: ModelCatalogItem) => {
    if (!item.taskModel?.personal) return;
    setTab("catalog");
    setForm({ mode: "edit", model: item.taskModel });
    setMobileDetail(true);
    setError(null);
    setNotice(null);
  };

  const openActivateForm = (item: ModelCatalogItem) => {
    if (!item.logicalModelId || !onAddEndpoint) {
      openAddForm({ modelId: item.modelId, displayName: item.name });
      return;
    }
    setTab("catalog");
    setForm({ mode: "activate", item });
    setMobileDetail(true);
    setError(null);
    setNotice(null);
  };

  const handleProbe = async (endpointId: string) => {
    if (!onProbeEndpoint || !connected) return;
    setProbes((prev) => ({ ...prev, [endpointId]: { busy: true } }));
    try {
      const result = await onProbeEndpoint(endpointId);
      setProbes((prev) => ({ ...prev, [endpointId]: { busy: false, result } }));
    } catch (err) {
      setProbes((prev) => ({
        ...prev,
        [endpointId]: {
          busy: false,
          result: { ok: false, latencyMs: 0, message: err instanceof Error ? err.message : String(err) }
        }
      }));
    }
  };

  const handleToggleEndpoint = async (endpointId: string, enabled: boolean, successMsg?: string) => {
    if (busyKey) return;
    setBusyKey(endpointId);
    setError(null);
    setNotice(null);
    try {
      await onToggle(endpointId, enabled);
      if (successMsg) setNotice(successMsg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteEndpoint = async (endpointId: string, name?: string) => {
    if (!onDeleteEndpoint || busyKey) return;
    setBusyKey(endpointId);
    setError(null);
    setNotice(null);
    try {
      await onDeleteEndpoint(endpointId);
      if (name) setNotice(t("models.detail.deleted", { name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleUnimport = async (item: ModelCatalogItem) => {
    if (!onUnimportLocal || busyKey) return;
    setBusyKey(item.key);
    setError(null);
    setNotice(null);
    try {
      await onUnimportLocal({
        endpointId: item.endpointId,
        logicalModelId: item.logicalModelId
      });
      setNotice(t("models.detail.unimported", { name: item.name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleVisibility = async (item: ModelCatalogItem, visible: boolean) => {
    if (!onUpdateHiddenIds || busyKey) return;
    setBusyKey(`vis:${item.key}`);
    setError(null);
    setNotice(null);
    try {
      const next = toggleHiddenId(hiddenIds, item, visible);
      await onUpdateHiddenIds(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const summaryText =
    stats.issues > 0
      ? t("models.summaryWithIssues", {
          available: stats.available,
          issues: stats.issues,
          pending: stats.pending
        })
      : t("models.summary", { available: stats.available, pending: stats.pending });

  return (
    <div
      role="presentation"
      className="oc-dialog-backdrop fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-5"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        data-page-navigation={!form && !busyKey}
        data-overview={!showingRightMobile && !form}
        data-models-modal
        className="oc-dialog-surface flex h-[min(680px,calc(100dvh-2rem))] w-[960px] max-w-full flex-col overflow-hidden"
      >
        {/* 顶栏 Header */}
        <header data-tauri-drag-region className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pt-3.5 pb-2.5 sm:px-5">
          <div className="flex min-w-[140px] flex-1 items-center gap-2.5">
            <Cpu size={20} className="shrink-0 text-fg-muted" aria-hidden />
            <div>
              <h2 id={headingId} className="m-0 text-[17px] font-semibold tracking-[-0.02em] text-fg">
                {t("models.title")}
              </h2>
              <p className="m-0 text-[11.5px] leading-relaxed text-fg-muted" role="status">
                {summaryText}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={ICON_BTN}
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
              disabled={!connected || refreshing}
              onClick={() => void refresh()}
            >
              {refreshing ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <RefreshCw size={14} />}
            </button>
            <Button variant="primary" disabled={!connected || busyKey !== null} onClick={() => openAddForm()}>
              <Plus size={14} aria-hidden />
              {t("models.addModel")}
            </Button>
            <button
              type="button"
              className={ICON_BTN}
              aria-label={t("common.close")}
              title={t("common.close")}
              onClick={handleClose}
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {/* 模型池视图切换 */}
        <div
          role="tablist"
          aria-label={t("models.title")}
          className="flex shrink-0 items-center gap-1 border-b border-line/60 px-4 pb-2 sm:px-5"
        >
          {(
            [
              { id: "catalog" as const, label: t("models.tab.catalog"), badge: stats.total - stats.hidden },
              ...(showPlatform ? [{ id: "platform" as const, label: t("platform.account"), badge: platformCount }] : []),
              { id: "local" as const, label: t("models.tab.local"), badge: stats.localImported },
              {
                id: "channels" as const,
                label: t("models.tab.channels"),
                badge: stats.issueChannels > 0 ? stats.issueChannels : endpoints.length,
                warn: stats.issueChannels > 0
              }
            ] as const
          ).map((entry) => {
            const active = tab === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setTab(entry.id);
                  if (entry.id === "platform") setOpenedPlatform(true);
                  if (entry.id !== "catalog") setForm(null);
                  setError(null);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
                  active ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <span>{entry.label}</span>
                {entry.badge > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-px text-[10.5px] tabular-nums ${
                      "warn" in entry && entry.warn
                        ? "bg-amber-bg text-amber"
                        : active
                          ? "bg-surface text-fg"
                          : "bg-subtle text-fg-muted"
                    }`}
                  >
                    {entry.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* 全局状态与错误条 */}
        {!connected && (
          <p role="status" className="m-0 bg-amber-bg/60 px-5 py-1.5 text-xs text-amber">
            {t("models.offline")}
          </p>
        )}
        {error && (
          <div role="alert" className="flex items-center justify-between gap-2 bg-red-bg/80 px-5 py-1.5 text-xs text-red">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="hover:underline">
              {t("common.close")}
            </button>
          </div>
        )}
        {notice && (
          <div role="status" className="flex items-center justify-between gap-2 bg-green-bg/80 px-5 py-1.5 text-xs text-green">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(null)} className="hover:underline">
              {t("common.close")}
            </button>
          </div>
        )}

        {/* Load on demand. Keep an in-progress authorization when switching tabs. */}
        {showPlatform && openedPlatform && (
          <div hidden={tab !== "platform"} className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
            <PlatformAccount count={platformCount} countsByAccount={platformCountsByAccount} connected={connected} />
          </div>
        )}

        {/* Tab 1: 模型目录（双栏 Master-Detail） */}
        {tab === "catalog" && (
          <>
            {!catalog.length && !form ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-auto px-6 pb-10 text-center">
                <Cpu size={32} aria-hidden className="text-fg-muted" />
                <h3 className="m-0 text-base font-semibold text-fg">{t("models.empty")}</h3>
                <p className="m-0 max-w-md text-xs leading-relaxed text-fg-muted">{t("models.emptyHint")}</p>
                <div className="mt-2 flex flex-wrap justify-center gap-2">
                  <Button variant="primary" disabled={!connected} onClick={() => openAddForm()}>
                    <Plus size={13} aria-hidden />
                    {t("models.addModel")}
                  </Button>
                  <Button onClick={() => setTab("local")}>{t("models.tab.local")}</Button>
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 min-w-0 flex-1">
                <ModelListPane
                  probes={probes}
                  groups={groups}
                  orderedKeys={orderedKeys}
                  selectedKey={selectedKey}
                  filters={filters}
                  hiddenCount={stats.hidden}
                  issueCount={stats.issues}
                  visible={!showingRightMobile}
                  searchRef={searchRef}
                  rowRefs={rowRefs}
                  detailId={detailId}
                  onFiltersChange={(next) => {
                    setFilters(next);
                    setMobileDetail(false);
                  }}
                  onSelect={(key) => {
                    setRequestedKey(key);
                    setForm(null);
                    setMobileDetail(true);
                  }}
                  onClearFilters={() => setFilters(DEFAULT_MODEL_FILTERS)}
                />

                <section
                  id={detailId}
                  ref={rightPaneRef}
                  tabIndex={-1}
                  aria-label={t("models.detail.aria")}
                  className={`min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pt-4 pb-6 outline-none min-[670px]:block min-[670px]:px-6 ${
                    showingRightMobile ? "block" : "hidden"
                  }`}
                >
                  <button
                    type="button"
                    className="oc-button oc-model-back oc-button--compact mb-3 min-[670px]:hidden"
                    onClick={() => {
                      setMobileDetail(false);
                      setForm(null);
                    }}
                  >
                    <ArrowLeft size={13} aria-hidden />
                    {t("models.backToList")}
                  </button>

                  {form ? (
                    <ModelFormPane
                      key={`${form.mode}:${form.mode === "edit" ? form.model.id : form.mode === "activate" ? form.item.key : form.prefill?.modelId ?? "new"}`}
                      form={form}
                      connected={connected}
                      onCancel={() => setForm(null)}
                      onLoadRemoteModels={onLoadRemoteModels}
                      onAddPersonal={onAddPersonal}
                      onUpdatePersonal={onUpdatePersonal}
                      onAddEndpoint={onAddEndpoint ?? (async () => {})}
                      onSuccess={(msg) => {
                        setForm(null);
                        setFilters(DEFAULT_MODEL_FILTERS);
                        setNotice(msg);
                      }}
                    />
                  ) : selectedItem ? (
                    <ModelDetailPane
                      key={selectedItem.key}
                      item={selectedItem}
                      connected={connected}
                      busyKey={busyKey}
                      probe={selectedItem.endpointId ? probes[selectedItem.endpointId] : undefined}
                      canManageVisibility={Boolean(onUpdateHiddenIds)}
                      onEdit={openEditForm}
                      onActivate={openActivateForm}
                      onToggle={(item) => {
                        const targetId = item.endpointId ?? item.key;
                        void handleToggleEndpoint(targetId, !item.enabled);
                      }}
                      onResetCircuit={(item) => {
                        if (!item.endpointId) return;
                        void handleToggleEndpoint(item.endpointId, true, t("models.detail.circuitReset"));
                      }}
                      onProbe={(endpointId) => void handleProbe(endpointId)}
                      onDelete={(item) => {
                        if (!item.endpointId) return;
                        void handleDeleteEndpoint(item.endpointId, item.name);
                      }}
                      onUnimport={(item) => void handleUnimport(item)}
                      onToggleVisibility={(item, visible) => void handleToggleVisibility(item, visible)}
                      onOpenPlugins={onOpenPlugins}
                    />
                  ) : (
                    <div className="py-12 text-center text-xs text-fg-muted">{t("models.noMatches")}</div>
                  )}
                </section>
              </div>
            )}
          </>
        )}

        {/* Tab 2: 本机接入（全宽扫描与导入） */}
        {tab === "local" && (
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3.5 pb-6">
            <LocalAppsImportPanel
              connected={connected}
              autoScan
              onChanged={onRefresh}
              onConfigureByok={(preset) => openAddForm(preset)}
            />
          </div>
        )}

        {/* Tab 3: 通道与健康 */}
        {tab === "channels" && (
          <ModelChannelsPane
            endpoints={endpoints}
            logicalModels={snapshot?.logicalModels ?? models}
            usageSummary={snapshot?.usageSummary}
            connected={connected}
            busyKey={busyKey}
            probes={probes}
            onProbe={handleProbe}
            onToggle={(id, enabled) => handleToggleEndpoint(id, enabled)}
            onDelete={(id) => handleDeleteEndpoint(id)}
          />
        )}
      </div>
    </div>
  );
}
