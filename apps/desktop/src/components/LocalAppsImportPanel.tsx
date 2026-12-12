import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  KeyRound,
  Loader2,
  RefreshCw,
  Server,
  Terminal,
  Trash2
} from "lucide-react";
import type {
  LocalAgentAuthStatus,
  LocalAgentInfo,
  LocalAppCategory,
  LocalDiscoveredModel,
  LocalScanResult
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";

export interface LocalAppsImportPanelProps {
  connected?: boolean;
  /** 导入或取消导入成功后回调（例如刷新外层 models.snapshot） */
  onChanged?: () => void | Promise<void>;
  /** 点击桌面端仅识别模型的「用 Key 接入」时回调，便于预填 BYOK 表单 */
  onConfigureByok?: (prefill: { modelId: string; displayName: string; appLabel: string }) => void;
  /** 紧凑布局（用于 Modal 内嵌） */
  compact?: boolean;
}

const CATEGORY_LABEL: Record<LocalAppCategory, string> = {
  editor: "AI 编辑器",
  cli: "CLI 工具",
  "desktop-app": "桌面应用",
  "local-service": "本地服务"
};

const ORIGIN_LABEL: Record<LocalDiscoveredModel["origin"], string> = {
  service: "本地服务",
  config: "本机配置",
  catalog: "应用内置"
};

const CHIP_BASE = "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium leading-none";
const CHIP_GRAY = `${CHIP_BASE} bg-surface text-fg-muted border border-line`;
const CHIP_GREEN = `${CHIP_BASE} bg-green/10 text-green border border-green/25`;
const CHIP_AMBER = `${CHIP_BASE} bg-amber/10 text-amber border border-amber/25`;
const CHIP_BLUE = `${CHIP_BASE} bg-accent/10 text-accent border border-accent/25`;

const BTN_SM =
  "inline-flex items-center gap-1 rounded-md border border-line bg-bg px-2 py-1 text-[11.5px] text-fg transition hover:bg-surface disabled:opacity-50";
const BTN_PRIMARY_SM =
  "inline-flex items-center gap-1 rounded-md bg-fg px-2 py-1 text-[11.5px] font-medium text-bg transition hover:opacity-90 disabled:opacity-50";
const BTN_IMPORTED_SM =
  "inline-flex items-center gap-1 rounded-md border border-green/30 bg-green/10 px-2 py-1 text-[11.5px] font-medium text-green transition hover:border-red/35 hover:bg-red/10 hover:text-red disabled:opacity-50";

function CategoryIcon({ category }: { category?: LocalAppCategory }) {
  if (category === "editor") return <Code2 size={14} className="shrink-0 text-fg-muted" />;
  if (category === "desktop-app") return <AppWindow size={14} className="shrink-0 text-fg-muted" />;
  if (category === "local-service") return <Server size={14} className="shrink-0 text-fg-muted" />;
  return <Terminal size={14} className="shrink-0 text-fg-muted" />;
}

function authBadge(status: LocalAgentAuthStatus, category?: LocalAppCategory): { label: string; cls: string } {
  if (status === "logged_in") {
    return { label: category === "local-service" ? "服务在线" : "已登录", cls: CHIP_GREEN };
  }
  if (status === "api_key") return { label: "API Key", cls: CHIP_GREEN };
  if (status === "not_logged_in") return { label: "未登录", cls: CHIP_AMBER };
  return { label: "已安装", cls: CHIP_GRAY };
}

export function LocalAppsImportPanel({
  connected = true,
  onChanged,
  onConfigureByok,
  compact = false
}: LocalAppsImportPanelProps) {
  const [scan, setScan] = useState<LocalScanResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | LocalAppCategory>("all");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showUninstalled, setShowUninstalled] = useState(false);

  const runScan = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setError(null);
    try {
      const res = await daemonRpc.request<LocalScanResult>("local.scanAgents", {});
      setScan(res);
      setExpanded((prev) => {
        const next = { ...prev };
        for (const agent of res.agents) {
          if (agent.installed && next[agent.kind] === undefined) {
            next[agent.kind] = true;
          }
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    void runScan();
  }, [runScan]);

  const agents = scan?.agents ?? [];

  const filteredAgents = useMemo(() => {
    if (filter === "all") return agents;
    return agents.filter((a) => (a.category ?? "cli") === filter);
  }, [agents, filter]);

  const installedAgents = useMemo(() => filteredAgents.filter((a) => a.installed), [filteredAgents]);
  const uninstalledAgents = useMemo(() => filteredAgents.filter((a) => !a.installed), [filteredAgents]);

  const stats = useMemo(() => {
    let installedCount = 0;
    let modelCount = 0;
    let importedCount = 0;
    for (const a of agents) {
      if (!a.installed) continue;
      installedCount += 1;
      const models = a.models ?? [];
      modelCount += models.length;
      const importedInModels = models.filter((m) => m.imported).length;
      importedCount += importedInModels > 0 ? importedInModels : a.importedEndpointIds?.length ?? 0;
    }
    return { installedCount, modelCount, importedCount };
  }, [agents]);

  const importModel = async (agent: LocalAgentInfo, model?: LocalDiscoveredModel) => {
    const key = `${agent.kind}:${model?.id ?? "default"}`;
    if (busyKey) return;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const mode =
        model?.baseUrl || agent.importMode === "openai-local" ? "openai-local" : "local-cli";
      const modelId = model?.id ?? agent.defaultModel ?? "default";
      const shortApp = agent.label.split("（")[0].trim();
      const displayName =
        model?.label && model.label !== model.id
          ? `${shortApp} · ${model.label}`
          : modelId === "default"
            ? `${shortApp}（本机默认）`
            : `${shortApp} · ${modelId}`;

      await daemonRpc.request("local.importAgent", {
        kind: agent.kind,
        importMode: mode,
        binPath: agent.binPath,
        baseUrl: model?.baseUrl || agent.baseUrl,
        model: modelId,
        displayName
      });
      setNotice(`已导入 ${displayName}，现在可以在任务与对话模型选择器中直接使用。`);
      await runScan();
      await onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const unimportModel = async (agent: LocalAgentInfo, model?: LocalDiscoveredModel) => {
    const key = `${agent.kind}:${model?.id ?? "default"}`;
    if (busyKey) return;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await daemonRpc.request("local.unimportAgent", {
        endpointId: model?.endpointId,
        logicalModelId: model?.logicalModelId ?? agent.logicalModelId
      });
      setNotice(`已取消导入 ${model?.label || model?.id || agent.label}。`);
      await runScan();
      await onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className={compact ? "flex flex-col gap-2.5" : "flex flex-col gap-3"}>
      {/* 顶部统计 + 分类筛选 + 重新扫描 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-fg-muted">
          {scan ? (
            <>
              已识别 <strong className="text-fg">{stats.installedCount}</strong> 个本机 AI 应用 ·{" "}
              <strong className="text-fg">{stats.modelCount}</strong> 个模型 · 已导入{" "}
              <strong className="text-green">{stats.importedCount}</strong> 个
            </>
          ) : (
            "正在扫描本机已安装的 AI 编辑器、桌面应用与模型服务…"
          )}
        </div>
        <button
          type="button"
          className={BTN_SM}
          disabled={!connected || loading}
          onClick={() => void runScan()}
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : undefined} />
          {loading ? "扫描中" : "重新扫描"}
        </button>
      </div>

      {/* 分类过滤条 */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ["all", "全部"],
            ["editor", "AI 编辑器"],
            ["cli", "CLI 工具"],
            ["desktop-app", "桌面应用"],
            ["local-service", "本地服务"]
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setFilter(id)}
            className={`rounded-full px-2.5 py-1 text-[11px] transition ${
              filter === id
                ? "bg-fg font-medium text-bg"
                : "border border-line bg-surface text-fg-muted hover:text-fg"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red/30 bg-red/5 px-3 py-2 text-xs text-red">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg border border-green/30 bg-green/5 px-3 py-2 text-xs text-green">
          {notice}
        </div>
      )}

      {/* 已安装应用列表 */}
      {installedAgents.length === 0 && scan && (
        <div className="rounded-lg border border-line bg-surface px-3 py-4 text-center text-xs text-fg-faint">
          当前分类下未检测到已安装的本机 AI 应用。
        </div>
      )}

      <div className="flex flex-col gap-2">
        {installedAgents.map((agent) => {
          const isOpen = Boolean(expanded[agent.kind]);
          const badge = authBadge(agent.authStatus, agent.category);
          const models = agent.models ?? [];
          const importedInApp =
            models.filter((m) => m.imported).length || (agent.importedEndpointIds?.length ?? 0);
          const defaultKey = `${agent.kind}:default`;
          const hasDefaultImported = Boolean(agent.logicalModelId && agent.logicalModelId === `local-${agent.kind}`);

          return (
            <div key={agent.kind} className="overflow-hidden rounded-lg border border-line bg-bg">
              {/* 应用头部 */}
              <div className="flex items-start justify-between gap-2 px-3 py-2.5">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-start gap-2 text-left"
                  onClick={() => setExpanded((prev) => ({ ...prev, [agent.kind]: !prev[agent.kind] }))}
                >
                  <span className="mt-0.5 text-fg-faint">
                    {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>
                  <span className="mt-0.5">
                    <CategoryIcon category={agent.category} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12.5px] font-semibold text-fg">{agent.label}</span>
                      {agent.category && <span className={CHIP_GRAY}>{CATEGORY_LABEL[agent.category]}</span>}
                      <span className={badge.cls}>{badge.label}</span>
                      {agent.version && <span className={CHIP_GRAY}>{agent.version}</span>}
                      {importedInApp > 0 && <span className={CHIP_BLUE}>已导入 {importedInApp}</span>}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-fg-faint" title={agent.appPath || agent.binPath}>
                      {[agent.authHint, agent.appPath || agent.binPath].filter(Boolean).join(" · ") || "已检测到本机安装"}
                    </div>
                  </div>
                </button>

                {/* 应用级快捷导入（适用于 local-cli 默认模型） */}
                {agent.importable && agent.importMode === "local-cli" && (
                  <div className="shrink-0">
                    {hasDefaultImported ? (
                      <button
                        type="button"
                        className={BTN_IMPORTED_SM}
                        disabled={busyKey !== null}
                        onClick={() => void unimportModel(agent)}
                        title="点击取消导入默认模型"
                      >
                        {busyKey === defaultKey ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Check size={12} />
                        )}
                        已导入默认
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={BTN_SM}
                        disabled={busyKey !== null}
                        onClick={() => void importModel(agent)}
                        title="导入该 CLI 的默认配置模型"
                      >
                        {busyKey === defaultKey ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Download size={12} />
                        )}
                        导入默认
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* 展开的模型列表 */}
              {isOpen && (
                <div className="border-t border-line bg-surface/50 px-3 py-2">
                  {models.length > 0 ? (
                    <div className="flex flex-col divide-y divide-line">
                      {models.map((model) => {
                        const rowKey = `${agent.kind}:${model.id}`;
                        const canImportThis = Boolean(
                          agent.importable && (agent.importMode === "local-cli" || model.baseUrl || agent.baseUrl)
                        );
                        return (
                          <div key={model.id} className="flex items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-code text-[12px] text-fg">
                                  {model.label && model.label !== model.id ? model.label : model.id}
                                </span>
                                {model.label && model.label !== model.id && (
                                  <span className="truncate font-code text-[10.5px] text-fg-faint">{model.id}</span>
                                )}
                                {model.isDefault && <span className={CHIP_BLUE}>默认</span>}
                                <span className={CHIP_GRAY}>{ORIGIN_LABEL[model.origin]}</span>
                              </div>
                            </div>
                            <div className="shrink-0">
                              {canImportThis ? (
                                model.imported ? (
                                  <button
                                    type="button"
                                    className={BTN_IMPORTED_SM}
                                    disabled={busyKey !== null}
                                    onClick={() => void unimportModel(agent, model)}
                                    title="点击取消导入此模型"
                                  >
                                    {busyKey === rowKey ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : (
                                      <Trash2 size={11} />
                                    )}
                                    已导入
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className={BTN_PRIMARY_SM}
                                    disabled={busyKey !== null}
                                    onClick={() => void importModel(agent, model)}
                                  >
                                    {busyKey === rowKey ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : (
                                      <Download size={11} />
                                    )}
                                    导入
                                  </button>
                                )
                              ) : onConfigureByok ? (
                                <button
                                  type="button"
                                  className={BTN_SM}
                                  onClick={() =>
                                    onConfigureByok({
                                      modelId: model.id,
                                      displayName: model.label || model.id,
                                      appLabel: agent.label
                                    })
                                  }
                                  title="该桌面端暂不支持无头 CLI，点击使用 API Key 接入"
                                >
                                  <KeyRound size={11} />
                                  用 Key 接入
                                </button>
                              ) : (
                                <span className={CHIP_GRAY}>仅识别</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-[11.5px] text-fg-faint">
                      暂未读取到具体模型列表（{agent.authHint || "启动服务或完成登录后重新扫描"}）。
                    </div>
                  )}

                  {agent.importHint && (
                    <div className="mt-2 border-t border-line pt-1.5 text-[11px] text-fg-faint">
                      {agent.importHint}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* 折叠的未安装应用列表 */}
      {uninstalledAgents.length > 0 && (
        <div className="rounded-lg border border-line bg-surface/40">
          <button
            type="button"
            className="flex w-full items-center justify-between px-3 py-2 text-xs text-fg-muted hover:text-fg"
            onClick={() => setShowUninstalled((v) => !v)}
          >
            <span className="flex items-center gap-1.5">
              {showUninstalled ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              未检测到的支持应用（{uninstalledAgents.length}）
            </span>
          </button>
          {showUninstalled && (
            <div className="grid grid-cols-2 gap-1.5 border-t border-line px-3 py-2">
              {uninstalledAgents.map((agent) => (
                <div
                  key={agent.kind}
                  className="flex items-center gap-1.5 rounded border border-line/70 bg-bg px-2 py-1.5 text-[11.5px] text-fg-muted"
                >
                  <CategoryIcon category={agent.category} />
                  <span className="truncate">{agent.label}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
