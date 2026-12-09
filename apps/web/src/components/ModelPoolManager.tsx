"use client";

import { useState } from "react";
import {
  Activity,
  Check,
  CheckCircle2,
  CloudDownload,
  Copy,
  Cpu,
  KeyRound,
  Laptop,
  Layers,
  LayoutGrid,
  Loader2,
  PlugZap,
  Plus,
  Power,
  Search,
  Table2,
  Trash2,
  XCircle,
  Zap
} from "lucide-react";
import {
  PROVIDER_PRESETS,
  type CreateEndpointInput,
  type CreateLogicalModelInput,
  type EndpointExtraConfig,
  type ImportLocalAgentInput,
  type LocalAgentInfo,
  type LocalCliKind,
  type LocalScanResult,
  type ModelCapability,
  type ModelPoolSnapshot,
  type ProviderType
} from "@myagent/protocol-sdk";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { VENDOR_GROUPS, vendorKeyOf, vendorMetaOf, type VendorKey } from "@/lib/model-vendor";

const ALL_CAPABILITIES: ModelCapability[] = ["reasoning", "coding", "fast", "vision", "tool_use", "structured_output"];

const CAP_LABEL: Record<ModelCapability, string> = {
  reasoning: "推理",
  coding: "编码",
  fast: "快速",
  vision: "视觉",
  tool_use: "工具",
  structured_output: "结构化输出"
};

const PRICE_LABEL: Record<string, string> = { free: "免费", low: "低价", standard: "标准", premium: "旗舰" };

interface ModelPoolManagerProps {
  snapshot: ModelPoolSnapshot | null;
  connected: boolean;
  onAddEndpoint: (input: CreateEndpointInput) => Promise<void>;
  onToggleEndpoint: (endpointId: string, enabled: boolean) => Promise<void>;
  onDeleteEndpoint: (endpointId: string) => Promise<void>;
  onProbeEndpoint: (endpointId: string) => Promise<{ ok: boolean; latencyMs: number; message: string }>;
  onCreateLogicalModel: (input: CreateLogicalModelInput) => Promise<void>;
  onDeleteLogicalModel: (logicalModelId: string) => Promise<void>;
  onFetchRemoteModels: (input: {
    providerType: ProviderType;
    baseUrl?: string;
    apiKey?: string;
    extraConfig?: EndpointExtraConfig;
  }) => Promise<{ ok: boolean; models: string[]; message: string }>;
  onScanLocalAgents: () => Promise<LocalScanResult>;
  onImportLocalAgent: (input: ImportLocalAgentInput) => Promise<void>;
}

export function ModelPoolManager({
  snapshot,
  connected,
  onAddEndpoint,
  onToggleEndpoint,
  onDeleteEndpoint,
  onProbeEndpoint,
  onCreateLogicalModel,
  onDeleteLogicalModel,
  onFetchRemoteModels,
  onScanLocalAgents,
  onImportLocalAgent
}: ModelPoolManagerProps) {
  // ---------- 新增通道表单 ----------
  const [showAddForm, setShowAddForm] = useState(false);
  const [presetId, setPresetId] = useState("deepseek");
  const [logicalModelId, setLogicalModelId] = useState("deepseek-coder");
  const [providerType, setProviderType] = useState<ProviderType>("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com/v1");
  const [actualModelName, setActualModelName] = useState("deepseek-chat");
  const [apiKey, setApiKey] = useState("");
  const [weight, setWeight] = useState(10);
  const [keyHint, setKeyHint] = useState(PROVIDER_PRESETS[0]?.keyHint ?? "");
  // Azure / Bedrock 原生协议附加配置
  const [azureResourceName, setAzureResourceName] = useState("");
  const [azureApiVersion, setAzureApiVersion] = useState("");
  const [bedrockRegion, setBedrockRegion] = useState("");
  const [bedrockAccessKeyId, setBedrockAccessKeyId] = useState("");
  const [bedrockSecretAccessKey, setBedrockSecretAccessKey] = useState("");
  const [bedrockSessionToken, setBedrockSessionToken] = useState("");
  // 远程模型列表拉取
  const [fetchingModels, setFetchingModels] = useState(false);
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [fetchMessage, setFetchMessage] = useState<string | null>(null);

  // ---------- 新建逻辑模型表单 ----------
  const [showModelForm, setShowModelForm] = useState(false);
  const [newModelId, setNewModelId] = useState("");
  const [newModelName, setNewModelName] = useState("");
  const [newModelCaps, setNewModelCaps] = useState<ModelCapability[]>(["coding", "tool_use"]);
  const [newModelCtx, setNewModelCtx] = useState(128000);
  const [newModelFallbacks, setNewModelFallbacks] = useState<string[]>([]);
  const [creatingModel, setCreatingModel] = useState(false);
  const [confirmDeleteModelId, setConfirmDeleteModelId] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // ---------- 模型广场：搜索 / 厂商·能力筛选 / 卡片·表格视图 / 一键复制（中转站式设计） ----------
  const [search, setSearch] = useState("");
  const [vendorFilter, setVendorFilter] = useState<VendorKey | "all">("all");
  const [capFilter, setCapFilter] = useState<ModelCapability | "all">("all");
  const [viewMode, setViewMode] = useState<"card" | "table">("card");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // ---------- 本机 Agent 扫描与接入（Orca 式本地配置读取） ----------
  const [localScan, setLocalScan] = useState<LocalScanResult | null>(null);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [importingKind, setImportingKind] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  if (!connected || !snapshot) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-10 text-center text-sm text-muted-foreground">
        请先启动并连接本地 Agent Daemon 后管理 Orca 多模型聚合池。
      </div>
    );
  }

  const errorMessage = (err: unknown, fallback: string) =>
    err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null && "message" in err
        ? String((err as { message: unknown }).message)
        : fallback;

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1500);
  };

  const modelNosOf = (id: string) => snapshot.endpoints.filter((e) => e.logicalModelId === id);
  const q = search.trim().toLowerCase();
  const filteredModels = snapshot.logicalModels.filter((lm) => {
    if (vendorFilter !== "all" && vendorKeyOf(lm.id) !== vendorFilter) return false;
    if (capFilter !== "all" && !lm.capabilities.includes(capFilter)) return false;
    if (!q) return true;
    const nos = modelNosOf(lm.id).map((e) => e.actualModelName).join(" ");
    return `${lm.displayName} ${lm.id} ${nos}`.toLowerCase().includes(q);
  });
  const presentVendors = VENDOR_GROUPS.filter((v) => snapshot.logicalModels.some((lm) => vendorKeyOf(lm.id) === v.key));
  const chipCls = (active: boolean) =>
    `inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
      active ? "border-foreground/30 bg-surface font-medium text-foreground" : "border-border text-muted-foreground hover:bg-surface"
    }`;

  const applyPreset = (id: string) => {
    setPresetId(id);
    const preset = PROVIDER_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    setProviderType(preset.providerType);
    setBaseUrl(preset.baseUrl ?? "");
    setActualModelName(preset.suggestedModels[0] ?? "");
    setKeyHint(preset.keyHint);
    setRemoteModels([]);
    setFetchMessage(null);
  };

  const buildExtraConfig = (): EndpointExtraConfig | undefined => {
    if (providerType === "azure") {
      return {
        azureResourceName: azureResourceName.trim() || undefined,
        azureApiVersion: azureApiVersion.trim() || undefined
      };
    }
    if (providerType === "bedrock") {
      return {
        bedrockRegion: bedrockRegion.trim() || undefined,
        bedrockAccessKeyId: bedrockAccessKeyId.trim() || undefined,
        bedrockSecretAccessKey: bedrockSecretAccessKey.trim() || undefined,
        bedrockSessionToken: bedrockSessionToken.trim() || undefined
      };
    }
    return undefined;
  };

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setFetchMessage(null);
    try {
      const res = await onFetchRemoteModels({
        providerType,
        baseUrl: baseUrl.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        extraConfig: buildExtraConfig()
      });
      setRemoteModels(res.models);
      setFetchMessage(res.message);
    } catch (err) {
      setFetchMessage(errorMessage(err, "拉取模型列表失败"));
    } finally {
      setFetchingModels(false);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actualModelName.trim()) return;
    if (providerType !== "bedrock" && !apiKey.trim()) return;
    setSubmitting(true);
    setActionError(null);
    try {
      await onAddEndpoint({
        logicalModelId,
        providerType,
        baseUrl: baseUrl.trim() || undefined,
        actualModelName: actualModelName.trim(),
        apiKey: apiKey.trim(),
        weight,
        extraConfig: buildExtraConfig()
      });
      setApiKey("");
      setBedrockSecretAccessKey("");
      setBedrockSessionToken("");
      setShowAddForm(false);
    } catch (err) {
      setActionError(errorMessage(err, "新增通道失败，请检查 Daemon 连接与参数"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateModel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newModelId.trim() || !newModelName.trim() || newModelCaps.length === 0) return;
    setCreatingModel(true);
    setActionError(null);
    try {
      await onCreateLogicalModel({
        id: newModelId.trim(),
        displayName: newModelName.trim(),
        capabilities: newModelCaps,
        contextWindow: newModelCtx,
        fallbackIds: newModelFallbacks
      });
      setNewModelId("");
      setNewModelName("");
      setNewModelFallbacks([]);
      setShowModelForm(false);
    } catch (err) {
      setActionError(errorMessage(err, "新建逻辑模型失败"));
    } finally {
      setCreatingModel(false);
    }
  };

  const handleDeleteModel = async (id: string) => {
    setBusyId(id);
    setActionError(null);
    try {
      await onDeleteLogicalModel(id);
      setConfirmDeleteModelId(null);
    } catch (err) {
      setActionError(errorMessage(err, "删除逻辑模型失败"));
    } finally {
      setBusyId(null);
    }
  };

  const handleProbe = async (endpointId: string) => {
    setProbingId(endpointId);
    try {
      const res = await onProbeEndpoint(endpointId);
      setProbeResults((prev) => ({ ...prev, [endpointId]: { ok: res.ok, message: res.message } }));
    } catch (err) {
      setProbeResults((prev) => ({
        ...prev,
        [endpointId]: { ok: false, message: errorMessage(err, "探针请求失败") }
      }));
    } finally {
      setProbingId(null);
    }
  };

  const handleToggle = async (endpointId: string, enabled: boolean) => {
    setBusyId(endpointId);
    setActionError(null);
    try {
      await onToggleEndpoint(endpointId, enabled);
    } catch (err) {
      setActionError(errorMessage(err, "切换通道状态失败"));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (endpointId: string) => {
    setBusyId(endpointId);
    setActionError(null);
    try {
      await onDeleteEndpoint(endpointId);
      setConfirmDeleteId(null);
    } catch (err) {
      setActionError(errorMessage(err, "删除通道失败"));
    } finally {
      setBusyId(null);
    }
  };

  const toggleCap = (cap: ModelCapability) =>
    setNewModelCaps((prev) => (prev.includes(cap) ? prev.filter((c) => c !== cap) : [...prev, cap]));

  const toggleFallback = (id: string) =>
    setNewModelFallbacks((prev) => (prev.includes(id) ? prev.filter((f) => f !== id) : [...prev, id]));

  const handleScanLocal = async () => {
    setScanningLocal(true);
    setLocalError(null);
    try {
      const res = await onScanLocalAgents();
      setLocalScan(res);
    } catch (err) {
      setLocalError(errorMessage(err, "扫描本机 Agent 失败，请检查 Daemon 连接"));
    } finally {
      setScanningLocal(false);
    }
  };

  const handleImportLocal = async (agent: LocalAgentInfo) => {
    if (!agent.binPath) return;
    setImportingKind(agent.kind);
    setLocalError(null);
    try {
      await onImportLocalAgent({
        kind: agent.kind as LocalCliKind,
        binPath: agent.binPath,
        model: agent.defaultModel || undefined
      });
      // 接入成功：本地标记已接入，避免重复扫描
      setLocalScan((prev) =>
        prev
          ? {
              ...prev,
              agents: prev.agents.map((a) =>
                a.kind === agent.kind ? { ...a, logicalModelId: `local-${agent.kind}` } : a
              )
            }
          : prev
      );
    } catch (err) {
      setLocalError(errorMessage(err, "接入本机 Agent 失败"));
    } finally {
      setImportingKind(null);
    }
  };

  const authBadge = (agent: LocalAgentInfo) => {
    switch (agent.authStatus) {
      case "logged_in":
        return <Badge variant="success" className="text-[10px] px-1.5 py-0">已登录</Badge>;
      case "api_key":
        return <Badge variant="secondary" className="text-[10px] px-1.5 py-0">API Key</Badge>;
      case "not_logged_in":
        return <Badge variant="warning" className="text-[10px] px-1.5 py-0">未登录</Badge>;
      default:
        return <Badge variant="outline" className="text-[10px] px-1.5 py-0">状态未知</Badge>;
    }
  };

  const detectedAgents = localScan?.agents.filter((a) => a.installed || a.configPaths.length > 0) ?? [];
  const missingAgents = localScan?.agents.filter((a) => !a.installed && a.configPaths.length === 0) ?? [];

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-4">
      {/* 1. 顶部实时用量与模型池概览统计卡片 */}
      <div className="grid sm:grid-cols-3 gap-3">
        <Card>
          <CardContent className="py-4">
            <div className="text-xs text-muted-foreground">累计调用次数</div>
            <div className="text-2xl font-bold text-foreground">{snapshot.usageSummary.totalCalls}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="py-4">
            <div className="text-xs text-muted-foreground">输入 Tokens</div>
            <div className="text-2xl font-bold text-foreground">{snapshot.usageSummary.totalInputTokens.toLocaleString()}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="py-4">
            <div className="text-xs text-muted-foreground">输出 Tokens</div>
            <div className="text-2xl font-bold text-foreground">{snapshot.usageSummary.totalOutputTokens.toLocaleString()}</div>
          </CardContent>
        </Card>
      </div>

      {actionError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{actionError}</div>
      )}

      {/* 2. 逻辑模型能力目录与自动降级链（支持用户自定义新建/删除） */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Layers className="h-4 w-4 text-foreground" />
              逻辑模型能力目录与自动降级链
            </CardTitle>
            <CardDescription>按厂商分类展示；每个模型列出绑定的真实型号，失败时按 fallback 链自动切换。</CardDescription>
          </div>
          <Button size="sm" onClick={() => setShowModelForm((v) => !v)} className="gap-1">
            <Plus className="h-4 w-4" />
            新建逻辑模型
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {showModelForm && (
            <form onSubmit={handleCreateModel} className="rounded-lg border border-border bg-surface p-3 space-y-2">
              <div className="grid sm:grid-cols-2 gap-2">
                <Input
                  placeholder="模型 ID（如 kimi-k2，字母/数字/横线）"
                  value={newModelId}
                  onChange={(e) => setNewModelId(e.target.value)}
                  className="bg-background border-border"
                />
                <Input
                  placeholder="显示名称（如 Moonshot Kimi K2）"
                  value={newModelName}
                  onChange={(e) => setNewModelName(e.target.value)}
                  className="bg-background border-border"
                />
                <Input
                  type="number"
                  placeholder="上下文窗口（tokens）"
                  value={newModelCtx}
                  onChange={(e) => setNewModelCtx(Number(e.target.value) || 128000)}
                  className="bg-background border-border"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>能力标签:</span>
                {ALL_CAPABILITIES.map((cap) => (
                  <label key={cap} className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={newModelCaps.includes(cap)}
                      onChange={() => toggleCap(cap)}
                      className="h-3 w-3"
                    />
                    {cap}
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>降级链（可多选，按勾选顺序）:</span>
                {snapshot.logicalModels
                  .filter((lm) => lm.id !== newModelId.trim())
                  .map((lm) => (
                    <label key={lm.id} className="flex items-center gap-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newModelFallbacks.includes(lm.id)}
                        onChange={() => toggleFallback(lm.id)}
                        className="h-3 w-3"
                      />
                      {lm.id}
                    </label>
                  ))}
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setShowModelForm(false)}>
                  取消
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={creatingModel || !newModelId.trim() || !newModelName.trim() || newModelCaps.length === 0}
                  className="gap-1.5"
                >
                  {creatingModel ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                  {creatingModel ? "创建中..." : "创建模型"}
                </Button>
              </div>
            </form>
          )}

          {/* 模型广场工具栏：搜索 + 厂商/能力筛选 + 卡片/表格切换（中转站式） */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1">
                <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索模型名 / ID / 型号…"
                  className="pl-8 bg-background border-border"
                />
              </div>
              <div className="flex overflow-hidden rounded-lg border border-border">
                <button
                  type="button"
                  onClick={() => setViewMode("card")}
                  title="卡片视图"
                  className={`flex h-9 w-9 items-center justify-center ${viewMode === "card" ? "bg-surface text-foreground" : "text-muted-foreground hover:bg-surface"}`}
                >
                  <LayoutGrid className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("table")}
                  title="表格视图"
                  className={`flex h-9 w-9 items-center justify-center border-l border-border ${viewMode === "table" ? "bg-surface text-foreground" : "text-muted-foreground hover:bg-surface"}`}
                >
                  <Table2 className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" onClick={() => setVendorFilter("all")} className={chipCls(vendorFilter === "all")}>全部厂商</button>
              {presentVendors.map((v) => (
                <button
                  key={v.key}
                  type="button"
                  onClick={() => setVendorFilter(vendorFilter === v.key ? "all" : v.key)}
                  className={chipCls(vendorFilter === v.key)}
                >
                  {v.Icon ? <v.Icon size={14} /> : <Laptop className="h-3.5 w-3.5" />}
                  {v.label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" onClick={() => setCapFilter("all")} className={chipCls(capFilter === "all")}>全部能力</button>
              {ALL_CAPABILITIES.map((c) => (
                <button key={c} type="button" onClick={() => setCapFilter(capFilter === c ? "all" : c)} className={chipCls(capFilter === c)}>
                  {CAP_LABEL[c]}
                </button>
              ))}
            </div>
          </div>

          {filteredModels.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-6">没有匹配的模型，试试调整搜索或筛选条件。</p>
          ) : viewMode === "table" ? (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-left text-[12px]">
                <thead className="bg-surface text-[10px] uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">模型</th>
                    <th className="px-3 py-2 font-medium">厂商</th>
                    <th className="px-3 py-2 font-medium">型号</th>
                    <th className="px-3 py-2 font-medium">上下文</th>
                    <th className="px-3 py-2 font-medium">价格档</th>
                    <th className="px-3 py-2 font-medium">状态</th>
                    <th className="px-3 py-2 font-medium">复制</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredModels.map((lm) => {
                    const meta = vendorMetaOf(lm.id);
                    const bound = modelNosOf(lm.id);
                    const usable = bound.some((e) => e.enabled);
                    return (
                      <tr key={lm.id} className="border-t border-border align-top">
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-2">
                            {meta.Icon ? <meta.Icon size={16} /> : <Laptop className="h-4 w-4 shrink-0 text-muted-foreground" />}
                            <div className="min-w-0">
                              <div className="font-medium text-foreground">{lm.displayName}</div>
                              <div className="font-mono text-[10px] text-muted-foreground">{lm.id}</div>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">{meta.label}</td>
                        <td className="px-3 py-2 font-mono text-[11px] text-foreground">{bound.length ? bound.map((e) => e.actualModelName).join(", ") : "—"}</td>
                        <td className="px-3 py-2 text-muted-foreground">{(lm.contextWindow / 1000).toFixed(0)}k</td>
                        <td className="px-3 py-2 text-muted-foreground">{lm.priceTier ? PRICE_LABEL[lm.priceTier] : "—"}</td>
                        <td className="px-3 py-2">
                          {usable ? <Badge variant="success" className="text-[10px] px-1.5 py-0">可用</Badge> : <Badge variant="warning" className="text-[10px] px-1.5 py-0">待激活</Badge>}
                        </td>
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            onClick={() => copyText(bound[0]?.actualModelName || lm.id, `t-${lm.id}`)}
                            className="text-muted-foreground hover:text-foreground"
                            title="复制模型型号"
                          >
                            {copiedKey === `t-${lm.id}` ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <>
          {VENDOR_GROUPS.map((vendor) => {
            const models = filteredModels.filter((lm) => vendorKeyOf(lm.id) === vendor.key);
            if (models.length === 0) return null;
            return (
              <div key={vendor.key} className="space-y-2">
                <div className="flex items-center gap-2 pt-1">
                  {vendor.Icon ? <vendor.Icon size={18} /> : <Laptop className="h-4 w-4 text-muted-foreground" />}
                  <span className="text-sm font-semibold text-foreground">{vendor.label}</span>
                  <span className="text-[11px] text-muted-foreground">{models.length} 个模型</span>
                </div>
                <div className="grid sm:grid-cols-2 gap-3">
            {models.map((lm) => (
              <div key={lm.id} className="rounded-lg border border-border bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-medium text-foreground text-sm">{lm.displayName}</div>
                  <div className="flex items-center gap-1.5">
                    {lm.official ? (
                      <Badge variant="success" className="text-[10px] px-1.5 py-0">官方</Badge>
                    ) : lm.builtIn ? (
                      <Badge variant="secondary" className="text-[10px] px-1.5 py-0">内置</Badge>
                    ) : confirmDeleteModelId === lm.id ? (
                      <>
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() => handleDeleteModel(lm.id)}
                          disabled={busyId === lm.id}
                          className="h-6 px-2 text-[10px]"
                        >
                          确认删除
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirmDeleteModelId(null)}
                          className="h-6 px-1.5 text-[10px]"
                        >
                          取消
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setConfirmDeleteModelId(lm.id)}
                        className="h-6 px-1.5 text-[10px] text-muted-foreground hover:text-red-600"
                        title="删除自定义逻辑模型（需先移除其下通道）"
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    )}
                    <span className="text-[10px] font-mono text-muted-foreground">{lm.id}</span>
                    <button
                      type="button"
                      onClick={() => copyText(lm.id, `id-${lm.id}`)}
                      className="text-muted-foreground hover:text-foreground"
                      title="复制逻辑模型 ID"
                    >
                      {copiedKey === `id-${lm.id}` ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1 mt-2">
                  {lm.capabilities.slice(0, 3).map((c) => (
                    <Badge key={c} variant="secondary" className="text-[10px] px-1.5 py-0">
                      {CAP_LABEL[c]}
                    </Badge>
                  ))}
                  {lm.capabilities.length > 3 && (
                    <Badge variant="outline" className="text-[10px] px-1.5 py-0" title={lm.capabilities.slice(3).map((c) => CAP_LABEL[c]).join("、")}>
                      +{lm.capabilities.length - 3}
                    </Badge>
                  )}
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                    ctx {(lm.contextWindow / 1000).toFixed(0)}k
                  </Badge>
                  {lm.priceTier && (
                    <Badge variant={lm.priceTier === "free" ? "success" : "outline"} className="text-[10px] px-1.5 py-0">
                      {lm.priceTier === "free" ? "免费" : lm.priceTier === "low" ? "低价" : lm.priceTier === "standard" ? "标准" : "旗舰"}
                    </Badge>
                  )}
                  {!snapshot.endpoints.some((e) => e.logicalModelId === lm.id && e.enabled) && (
                    <Badge variant="warning" className="text-[10px] px-1.5 py-0">待激活</Badge>
                  )}
                </div>
                {lm.description && (
                  <div className="text-[11px] text-muted-foreground mt-1.5">{lm.description}</div>
                )}
                {(() => {
                  const bound = snapshot.endpoints.filter((e) => e.logicalModelId === lm.id);
                  return (
                    <div className="mt-1.5">
                      <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">型号（绑定通道）</div>
                      {bound.length === 0 ? (
                        <div className="text-[11px] text-amber-600">未绑定通道 · 待激活</div>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {bound.map((e) => (
                            <button
                              key={e.endpointId}
                              type="button"
                              onClick={() => copyText(e.actualModelName, `c-${e.endpointId}`)}
                              title={`${e.providerType} · ${e.enabled ? "启用" : "禁用"} · 点击复制型号`}
                              className={`inline-flex items-center gap-1 rounded border border-border px-1.5 py-px font-mono text-[10px] cursor-pointer hover:border-foreground/30 ${
                                e.enabled ? "bg-background text-foreground" : "bg-surface text-muted-foreground line-through"
                              }`}
                            >
                              <span className={`h-1.5 w-1.5 rounded-full ${e.enabled ? "bg-emerald-500" : "bg-zinc-300"}`} />
                              {e.actualModelName}
                              {copiedKey === `c-${e.endpointId}` && <Check className="h-3 w-3 text-emerald-600" />}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}
                {lm.fallbackIds.length > 0 && (
                  <div className="text-[11px] text-muted-foreground mt-1.5">↳ 降级链: {lm.fallbackIds.join(" → ")}</div>
                )}
              </div>
            ))}
                </div>
              </div>
            );
          })}
            </>
          )}
        </CardContent>
      </Card>

      {/* 2.5 本机 Agent：读取用户电脑配置，Orca 式接入本地 Claude Code / Codex / Gemini CLI */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Laptop className="h-4 w-4 text-foreground" />
              本机 Agent（复用你电脑上的订阅与登录态）
            </CardTitle>
            <CardDescription>
              扫描本机已安装的 Claude Code / Codex / Gemini CLI 等，读取版本、登录态与默认模型；一键接入后与平台模型池一样可选，无需再填 API Key。
            </CardDescription>
          </div>
          <Button size="sm" variant="outline" onClick={handleScanLocal} disabled={scanningLocal} className="gap-1 shrink-0">
            {scanningLocal ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
            {scanningLocal ? "扫描中..." : "扫描本机"}
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {localError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{localError}</div>
          )}
          {!localScan ? (
            <p className="text-sm text-muted-foreground text-center py-4">
              点击「扫描本机」检测已安装的 AI CLI（含 Homebrew / npm / Orca 运行时 / 桌面端内置等安装形态）。
            </p>
          ) : (
            <>
              {detectedAgents.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-4">
                  未检测到本机 AI CLI。可安装 Claude Code / Codex / Gemini CLI 后重新扫描，或继续使用上方平台模型池。
                </p>
              ) : (
                <div className="grid sm:grid-cols-2 gap-3">
                  {detectedAgents.map((agent) => (
                    <div key={agent.kind} className="rounded-lg border border-border bg-surface p-3 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground text-sm">{agent.label}</span>
                        <div className="flex items-center gap-1.5">
                          {agent.installed ? (
                            <Badge variant="success" className="text-[10px] px-1.5 py-0">已安装</Badge>
                          ) : (
                            <Badge variant="outline" className="text-[10px] px-1.5 py-0">仅发现配置</Badge>
                          )}
                          {authBadge(agent)}
                        </div>
                      </div>
                      <div className="text-[11px] text-muted-foreground font-mono break-all">
                        {agent.version ? `v${agent.version.replace(/^v/i, "")}` : "版本未知"}
                        {agent.binPath ? ` · ${agent.binPath}` : ""}
                      </div>
                      {agent.authHint && <div className="text-[11px] text-muted-foreground">{agent.authHint}</div>}
                      {agent.defaultModel && (
                        <div className="text-[11px] text-muted-foreground">
                          默认模型: <span className="font-mono">{agent.defaultModel}</span>
                        </div>
                      )}
                      <div className="pt-1">
                        {agent.logicalModelId ? (
                          <Badge variant="secondary" className="text-[10px] px-1.5 py-0 gap-1">
                            <CheckCircle2 className="h-3 w-3" />
                            已接入 · {agent.logicalModelId}
                          </Badge>
                        ) : agent.importable && agent.installed && agent.binPath ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => handleImportLocal(agent)}
                            disabled={importingKind === agent.kind}
                            className="h-7 gap-1 text-[11px]"
                          >
                            {importingKind === agent.kind ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <PlugZap className="h-3 w-3" />
                            )}
                            接入模型池
                          </Button>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">
                            {agent.installed ? "暂支持检测展示，该 CLI 尚未开放 headless 接入" : "发现配置但未找到可执行文件，请确认已安装并加入 PATH"}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {missingAgents.length > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  未检测到: {missingAgents.map((a) => a.label).join("、")}
                </p>
              )}
              <p className="text-[10px] text-muted-foreground">
                🔒 仅读取版本、登录方式与默认模型等非敏感配置，不会读取或上传你的 API Key / OAuth Token。
              </p>
            </>
          )}
        </CardContent>
      </Card>

      {/* 3. 物理 API 通道池管理（三方厂商预设 + Azure/Bedrock 原生协议） */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <KeyRound className="h-4 w-4 text-foreground" />
              物理 API 通道池 ({snapshot.endpoints.length})
            </CardTitle>
            <CardDescription>选厂商预设自动填地址，支持多 Key 负载均衡、健康探针与启停控制。</CardDescription>
          </div>
          <Button size="sm" onClick={() => setShowAddForm((v) => !v)} className="gap-1">
            <Plus className="h-4 w-4" />
            新增通道
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {showAddForm && (
            <form onSubmit={handleAdd} className="rounded-lg border border-border bg-surface p-3 space-y-2">
              <div className="grid sm:grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">三方厂商预设</span>
                  <select
                    value={presetId}
                    onChange={(e) => applyPreset(e.target.value)}
                    className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
                  >
                    {PROVIDER_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">挂靠逻辑模型（用户选择器中展示的条目）</span>
                  <select
                    value={logicalModelId}
                    onChange={(e) => setLogicalModelId(e.target.value)}
                    className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
                  >
                    {snapshot.logicalModels.map((lm) => (
                      <option key={lm.id} value={lm.id}>{lm.displayName} ({lm.id})</option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">协议类型</span>
                  <select
                    value={providerType}
                    onChange={(e) => setProviderType(e.target.value as ProviderType)}
                    className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
                  >
                    <option value="openai-compatible">openai-compatible（DeepSeek/Kimi/通义/智谱等）</option>
                    <option value="anthropic">anthropic</option>
                    <option value="google">google</option>
                    <option value="azure">azure（Azure OpenAI 原生）</option>
                    <option value="bedrock">bedrock（AWS Bedrock 原生）</option>
                    <option value="official-cloud">official-cloud（官方云网关 · 用户 token）</option>
                  </select>
                </label>
                <Input
                  placeholder={providerType === "azure" ? "Base URL（可选，如 https://xxx.openai.azure.com）" : "Base URL"}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  className="bg-background border-border"
                />
                <div className="space-y-1">
                  <div className="flex gap-2">
                    <Input
                      placeholder={providerType === "azure" ? "部署名 Deployment Name" : "实际模型名（如 deepseek-chat）"}
                      value={actualModelName}
                      onChange={(e) => setActualModelName(e.target.value)}
                      className="bg-background border-border"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={handleFetchModels}
                      disabled={fetchingModels}
                      className="h-9 gap-1 shrink-0 text-[11px]"
                      title="调用厂商 /models 接口自动拉取可用模型列表"
                    >
                      {fetchingModels ? <Loader2 className="h-3 w-3 animate-spin" /> : <CloudDownload className="h-3 w-3" />}
                      拉取模型
                    </Button>
                  </div>
                  {remoteModels.length > 0 && (
                    <select
                      value=""
                      onChange={(e) => e.target.value && setActualModelName(e.target.value)}
                      className="h-8 w-full rounded-lg border border-input bg-background px-3 text-[11px] text-foreground"
                    >
                      <option value="">从拉取结果中选择模型（{remoteModels.length} 个）...</option>
                      {remoteModels.map((m) => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  )}
                  {fetchMessage && <p className="text-[10px] text-muted-foreground">{fetchMessage}</p>}
                </div>
                {providerType !== "bedrock" && (
                  <Input
                    placeholder="API Key"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    type="password"
                    className="bg-background border-border"
                  />
                )}
                <Input
                  type="number"
                  placeholder="权重 (1-100)"
                  value={weight}
                  onChange={(e) => setWeight(Number(e.target.value) || 10)}
                  className="bg-background border-border"
                />
              </div>

              {providerType === "azure" && (
                <div className="grid sm:grid-cols-2 gap-2">
                  <Input
                    placeholder="Azure 资源名 resourceName（与 Base URL 二选一）"
                    value={azureResourceName}
                    onChange={(e) => setAzureResourceName(e.target.value)}
                    className="bg-background border-border"
                  />
                  <Input
                    placeholder="API 版本（可选，如 2024-10-21）"
                    value={azureApiVersion}
                    onChange={(e) => setAzureApiVersion(e.target.value)}
                    className="bg-background border-border"
                  />
                </div>
              )}

              {providerType === "bedrock" && (
                <div className="grid sm:grid-cols-2 gap-2">
                  <Input
                    placeholder="AWS Region（如 us-east-1）"
                    value={bedrockRegion}
                    onChange={(e) => setBedrockRegion(e.target.value)}
                    className="bg-background border-border"
                  />
                  <Input
                    placeholder="AWS Access Key ID"
                    value={bedrockAccessKeyId}
                    onChange={(e) => setBedrockAccessKeyId(e.target.value)}
                    className="bg-background border-border"
                  />
                  <Input
                    placeholder="AWS Secret Access Key"
                    value={bedrockSecretAccessKey}
                    onChange={(e) => setBedrockSecretAccessKey(e.target.value)}
                    type="password"
                    className="bg-background border-border"
                  />
                  <Input
                    placeholder="Session Token（可选，临时凭据时填写）"
                    value={bedrockSessionToken}
                    onChange={(e) => setBedrockSessionToken(e.target.value)}
                    type="password"
                    className="bg-background border-border"
                  />
                </div>
              )}

              {keyHint && <p className="text-[10px] text-muted-foreground">💡 {keyHint}</p>}

              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setShowAddForm(false)}>
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={submitting} className="gap-1.5">
                  {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                  {submitting ? "保存中..." : "保存通道"}
                </Button>
              </div>
            </form>
          )}

          {snapshot.endpoints.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-6">尚未配置任何物理 API 通道，请点击「新增通道」添加。</p>
          ) : (
            snapshot.endpoints.map((ep) => (
              <div key={ep.endpointId} className="rounded-lg border border-border bg-surface p-3 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={
                      ep.status === "healthy" ? "success" : ep.status === "degraded" ? "warning" : "destructive"
                    }
                    className="text-[10px] px-1.5 py-0"
                  >
                    {ep.status === "healthy" ? "健康" : ep.status === "degraded" ? "降级中" : "熔断中"}
                  </Badge>
                  {ep.official && (
                    <Badge variant="success" className="text-[10px] px-1.5 py-0">官方供给</Badge>
                  )}
                  <span className="font-medium text-foreground text-sm">{ep.logicalModelId}</span>
                  <span className="text-[11px] font-mono text-muted-foreground">{ep.endpointId}</span>
                  <span className="text-[11px] text-muted-foreground ml-auto">{ep.maskedKey}</span>
                </div>
                <div className="text-[11px] text-muted-foreground font-mono">
                  {ep.providerType} · {ep.actualModelName} {ep.baseUrl ? `@ ${ep.baseUrl}` : ""}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Activity className="h-3 w-3" /> {ep.totalCalls} 次 · {ep.avgLatencyMs}ms
                  </span>
                  <span className="flex items-center gap-1">
                    <Zap className="h-3 w-3" /> weight {ep.weight}
                  </span>
                  {ep.circuitOpenRemainingSec > 0 && (
                    <span className="text-red-600">熔断剩余 {ep.circuitOpenRemainingSec}s</span>
                  )}
                  {probeResults[ep.endpointId] && (
                    <span className={probeResults[ep.endpointId].ok ? "text-emerald-700" : "text-red-600"}>
                      {probeResults[ep.endpointId].ok ? <CheckCircle2 className="inline h-3 w-3" /> : <XCircle className="inline h-3 w-3" />}
                      {" "}
                      {probeResults[ep.endpointId].message}
                    </span>
                  )}
                </div>
                <div className="flex gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleProbe(ep.endpointId)}
                    disabled={probingId === ep.endpointId}
                    className="h-7 gap-1 text-[11px]"
                  >
                    {probingId === ep.endpointId ? <Loader2 className="h-3 w-3 animate-spin" /> : <Cpu className="h-3 w-3" />}
                    探针
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleToggle(ep.endpointId, !ep.enabled)}
                    disabled={busyId === ep.endpointId}
                    className="h-7 gap-1 text-[11px]"
                  >
                    <Power className="h-3 w-3" />
                    {ep.enabled ? "禁用" : "启用"}
                  </Button>
                  {ep.official ? (
                    <span className="text-[10px] text-muted-foreground self-center" title="官方供给通道由运营方配置，不可删除，可禁用">
                      官方通道 · 不可删除
                    </span>
                  ) : confirmDeleteId === ep.endpointId ? (
                    <>
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => handleDelete(ep.endpointId)}
                        disabled={busyId === ep.endpointId}
                        className="h-7 gap-1 text-[11px]"
                      >
                        {busyId === ep.endpointId ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                        确认删除
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setConfirmDeleteId(null)}
                        className="h-7 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        取消
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => setConfirmDeleteId(ep.endpointId)}
                      disabled={busyId === ep.endpointId}
                      className="h-7 gap-1 text-[11px]"
                    >
                      <Trash2 className="h-3 w-3" />
                      删除
                    </Button>
                  )}
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
