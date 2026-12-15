import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Pencil,
  RefreshCw,
  Search
} from "lucide-react";
import type {
  LocalAgentInfo,
  LocalDiscoveredModel,
  LocalScanResult,
  LogicalModel,
  ModelPoolSnapshot,
  TaskModelOption
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { buildPendingLocal, localModelChoices, poolChoicesForBot, type PendingLocalSelection } from "../lib/local-model-selection";
import { useI18n } from "../lib/i18n";
import { MODEL_BRAND_LABEL, MODEL_BRAND_ORDER, modelBrandOf, type ModelBrandId } from "../lib/model-brand";
import { isPersonalModelId } from "../lib/personal-model";
import { ProviderBrandIcon } from "./ModelBrandIcon";
import { PersonalModelEditorModal } from "./PersonalModelEditorModal";

export { ProviderBrandIcon } from "./ModelBrandIcon";

export type ReasoningEffort = "default" | "minimal" | "low" | "medium" | "high";

export { buildPendingLocal, type PendingLocalSelection } from "../lib/local-model-selection";

export interface BotModelSelectorProps {
  /** 当前选中的逻辑模型 ID；空字符串表示「聊天默认（自动路由）」 */
  value: string;
  /** 若选择了尚未导入的本机 CLI / 本地服务模型，回调透出待导入信息 */
  pendingLocal?: PendingLocalSelection | null;
  models: LogicalModel[];
  taskModels?: TaskModelOption[] | null;
  /** 外部缓存的 localScan（可选）；若未传入则组件内部自动按需扫描 */
  localScan?: LocalScanResult | null;
  onLocalScanChange?: (scan: LocalScanResult) => void;
  /** 选择变更回调；若选了待导入的本机模型，会附带 pending 参数 */
  onChange: (logicalModelId: string, pending: PendingLocalSelection | null) => void;
  /** 是否在点击未导入本机模型时立即调用 local.importAgent（适用于 Bot 对话内即时切换） */
  autoImportOnSelect?: boolean;
  /** 推理强度（视觉与偏好配置） */
  reasoningEffort?: ReasoningEffort;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  /** 触发器样式：field = 表单下拉框（新建/设置页），compact = 聊天栏紧凑触发器 */
  variant?: "field" | "compact";
  disabled?: boolean;
  align?: "left" | "right";
  className?: string;
}

interface ProviderGroup {
  id: string;
  label: string;
  labelEn: string;
  /** 图标：缺省用 id；品牌分组用品牌 id 展示对应公司标识 */
  iconId?: string;
  badge?: string;
  badgeTone?: "green" | "amber" | "muted";
  kind: "local" | "byok" | "cloud";
  brand?: ModelBrandId;
  agent?: LocalAgentInfo;
  items: ModelEntry[];
}

interface ModelEntry {
  key: string;
  logicalModelId: string;
  label: string;
  sub?: string;
  tag?: string;
  tagTone?: "green" | "amber" | "muted";
  disabled?: boolean;
  brand?: ModelBrandId;
  /** 自己添加的模型（personal-*）：支持编辑配置 */
  personalModelId?: string;
  localAgent?: LocalAgentInfo;
  localModel?: LocalDiscoveredModel;
  imported?: boolean;
}

const EFFORT_OPTIONS: Array<{ id: ReasoningEffort; zh: string; en: string }> = [
  { id: "default", zh: "默认", en: "Default" },
  { id: "minimal", zh: "Minimal", en: "Minimal" },
  { id: "low", zh: "Low", en: "Low" },
  { id: "medium", zh: "Medium", en: "Medium" },
  { id: "high", zh: "High", en: "High" }
];

/** 轻量级前端缓存，避免多个 BotModelSelector 实例重复触发 local.scanAgents */
let cachedLocalScan: { data: LocalScanResult; at: number } | null = null;
const SCAN_TTL_MS = 30_000;

export async function importPendingLocalSelection(pending: PendingLocalSelection): Promise<string> {
  if (pending.imported) return pending.logicalModelId;
  const snapshot = await daemonRpc.request<ModelPoolSnapshot>("local.importAgent", pending.input);
  cachedLocalScan = null;
  const { logicalModelId, input } = pending;
  const endpoint = snapshot.endpoints.find((ep) =>
    ep.logicalModelId === logicalModelId && ep.actualModelName === input.model && ep.enabled);
  if (!endpoint && !snapshot.taskModels?.some((m) =>
    m.source === "local" && m.logicalModelId === logicalModelId && m.actualModelName === input.model && m.enabled)) {
    throw new Error(`未找到刚接入的本机通道 ${pending.displayName}，请重新扫描后再试。`);
  }
  return logicalModelId;
}

export function BotModelSelector({
  value,
  pendingLocal,
  models,
  taskModels,
  localScan: externalScan,
  onLocalScanChange,
  onChange,
  autoImportOnSelect = false,
  reasoningEffort = "default",
  onReasoningEffortChange,
  variant = "field",
  disabled = false,
  align = "left",
  className = ""
}: BotModelSelectorProps) {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeGroupId, setActiveGroupId] = useState<string>("");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [internalScan, setInternalScan] = useState<LocalScanResult | null>(
    () => externalScan ?? (cachedLocalScan && Date.now() - cachedLocalScan.at < SCAN_TTL_MS ? cachedLocalScan.data : null)
  );
  const [scanning, setScanning] = useState(false);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  /** 正在编辑的自建模型（点击列表里的铅笔按钮打开） */
  const [editingPersonal, setEditingPersonal] = useState<{ logicalModelId: string; taskModel?: TaskModelOption } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({ top: 0, left: 0, ready: false });

  const localScan = externalScan ?? internalScan;

  const refreshScan = useCallback(async (force = false) => {
    if (!force && cachedLocalScan && Date.now() - cachedLocalScan.at < SCAN_TTL_MS) {
      setInternalScan(cachedLocalScan.data);
      onLocalScanChange?.(cachedLocalScan.data);
      return;
    }
    setScanning(true);
    try {
      const res = await daemonRpc.request<LocalScanResult>("local.scanAgents", {});
      cachedLocalScan = { data: res, at: Date.now() };
      setInternalScan(res);
      onLocalScanChange?.(res);
      setImportError(null);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }, [onLocalScanChange]);

  useEffect(() => {
    if (!localScan) void refreshScan(false);
  }, [localScan, refreshScan]);

  useEffect(() => {
    if (!open || externalScan) return;
    if (!cachedLocalScan || Date.now() - cachedLocalScan.at >= SCAN_TTL_MS) {
      void refreshScan(false);
    }
  }, [open, externalScan, refreshScan]);

  const taskModelByLogical = useMemo(() => poolChoicesForBot(taskModels), [taskModels]);

  // 组装 Orca 式左侧 Provider 分组：可运行的本机 CLI / 本地服务 → 自带 Key (BYOK) → 云端官方
  const groups = useMemo<ProviderGroup[]>(() => {
    const result: ProviderGroup[] = [];
    const coveredLogicalIds = new Set<string>();

    const installedLocalAgents = (localScan?.agents ?? [])
      .filter((a) => a.installed)
      .sort((a, b) => Number(b.importable) - Number(a.importable));

    for (const agent of installedLocalAgents) {
      const shortName = agent.label.split("（")[0].trim();
      const authed = agent.authStatus === "logged_in" || agent.authStatus === "api_key";
      const items: ModelEntry[] = [];

      const discovered = localModelChoices(agent);
      if (!agent.importable) {
        for (const m of discovered) {
          items.push({
            key: `${agent.kind}:${m.id}`,
            logicalModelId: `detected:${agent.kind}:${m.id}`,
            label: m.label || m.id,
            sub: isEn
              ? "Detected app · configure API Key in Model Pool to run"
              : "已识别本机应用 · 暂不支持无头 CLI，请在模型池配 Key",
            tag: isEn ? "Detected" : "仅识别",
            tagTone: "muted",
            disabled: true
          });
        }
        if (!items.length) continue;
        result.push({
          id: agent.kind,
          label: shortName,
          labelEn: shortName,
          badge: isEn ? "Detected" : "仅识别",
          badgeTone: "muted",
          kind: "local",
          agent,
          items
        });
        continue;
      }

      // 默认模型入口（沿用 CLI 自身当前配置，零参数冲突）
      const defaultPending = buildPendingLocal(agent, undefined, taskModels);
      const { logicalModelId: defaultLogicalId, imported: defaultImported, disabled: defaultDisabled } = defaultPending;

      if (discovered.length > 0) {
        for (const m of discovered) {
          const pending = buildPendingLocal(agent, m, taskModels);
          const lid = pending.logicalModelId;
          coveredLogicalIds.add(lid);
          items.push({
            key: `${agent.kind}:${m.id}`,
            logicalModelId: lid,
            label: m.label || m.id,
            sub: m.isDefault ? (isEn ? "Default in CLI" : "本机默认") : undefined,
            tag: pending.disabled
              ? (isEn ? "Disabled" : "已停用")
              : pending.imported
                ? (isEn ? "Connected" : "已接入")
                : (isEn ? "Local" : "本机"),
            tagTone: pending.disabled ? "amber" : pending.imported ? "green" : "muted",
            localAgent: agent,
            localModel: m,
            disabled: pending.disabled,
            imported: pending.imported
          });
        }
      }
      // 本地 HTTP 服务必须指定实际模型，只有 CLI 才能不传型号。
      if (agent.importMode === "local-cli") {
        coveredLogicalIds.add(defaultLogicalId);
        items.push({
          key: `${agent.kind}:__default__`,
          logicalModelId: defaultLogicalId,
          label: isEn ? `${shortName} Default` : `${shortName} 本机默认`,
          sub: isEn ? "Uses CLI's active model" : "沿用该 CLI 当前登录与默认模型",
          tag: defaultDisabled
            ? (isEn ? "Disabled" : "已停用")
            : defaultImported
              ? (isEn ? "Connected" : "已接入")
              : (isEn ? "Auto-connect" : "免 Key"),
          tagTone: defaultDisabled ? "amber" : defaultImported ? "green" : "muted",
          localAgent: agent,
          disabled: defaultDisabled,
          imported: defaultImported
        });
      }
      if (!items.length) continue;

      result.push({
        id: agent.kind,
        label: shortName,
        labelEn: shortName,
        badge: authed ? (isEn ? "Signed in" : "已登录") : (isEn ? "Local CLI" : "本机 CLI"),
        badgeTone: authed ? "green" : "amber",
        kind: "local",
        agent,
        items
      });
    }

    // 自带 Key / 已接入的其它模型：按品牌（公司）分组，图标栏展示对应公司标识
    const byokByBrand = new Map<ModelBrandId, ModelEntry[]>();
    const cloudItems: ModelEntry[] = [];

    for (const m of models) {
      if (coveredLogicalIds.has(m.id)) continue;
      const options = taskModelByLogical.get(m.id);
      if (taskModels && !options) continue;
      if (!taskModels && m.id.startsWith("local-")) continue;
      const isCloud = m.id.startsWith("cloud-") || options?.some((o) => o.source === "official");
      const available = options ? options.some((o) => o.enabled && o.available) : true;
      const primary = options?.[0];
      const brand = modelBrandOf({
        providerType: primary?.providerType,
        baseUrl: primary?.baseUrl,
        actualModelName: primary?.actualModelName,
        logicalModelId: m.id,
        displayName: m.displayName
      });

      if (isCloud) {
        cloudItems.push({
          key: `cloud:${m.id}`,
          logicalModelId: m.id,
          label: m.displayName,
          brand,
          // 描述与价格文案不展示：列表只保留图标 + 名称，不可用时才提示原因
          sub: available ? undefined : primary?.unavailableReason,
          disabled: !available
        });
      } else {
        const entry: ModelEntry = {
          key: `byok:${m.id}`,
          logicalModelId: m.id,
          label: m.displayName.replace(/\s*[（(][^）)]*[）)]\s*$/, ""),
          brand,
          sub: available ? undefined : primary?.unavailableReason,
          disabled: !available,
          personalModelId: isPersonalModelId(m.id) ? m.id : undefined
        };
        const list = byokByBrand.get(brand);
        if (list) list.push(entry);
        else byokByBrand.set(brand, [entry]);
      }
    }

    for (const brand of MODEL_BRAND_ORDER) {
      const items = byokByBrand.get(brand);
      if (!items || items.length === 0) continue;
      // 可用通道排在前面
      items.sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)));
      const readyCount = items.filter((i) => !i.disabled).length;
      result.push({
        id: `byok:${brand}`,
        iconId: brand,
        brand,
        label: MODEL_BRAND_LABEL[brand].zh,
        labelEn: MODEL_BRAND_LABEL[brand].en,
        badge: readyCount > 0 ? (isEn ? `${readyCount} ready` : `${readyCount} 个可用`) : (isEn ? "Needs Key" : "待配置"),
        badgeTone: readyCount > 0 ? "green" : "muted",
        kind: "byok",
        items
      });
    }

    if (cloudItems.length > 0) {
      result.push({
        id: "cloud",
        label: "云端官方",
        labelEn: "Official Cloud",
        badge: isEn ? "Unlimited" : "无限使用",
        badgeTone: "green",
        kind: "cloud",
        items: cloudItems
      });
    }

    return result;
  }, [localScan, models, taskModels, taskModelByLogical, isEn]);

  // 默认激活包含当前选中模型的 Provider，否则优先已登录的本机 CLI
  useEffect(() => {
    if (!groups.length) return;
    if (activeGroupId && groups.some((g) => g.id === activeGroupId)) return;
    if (value) {
      const matched = groups.find((g) => g.items.some((i) => i.logicalModelId === value));
      if (matched) {
        setActiveGroupId(matched.id);
        return;
      }
    }
    const readyLocal = groups.find((g) => g.kind === "local" && g.badgeTone === "green");
    setActiveGroupId(readyLocal?.id ?? groups[0].id);
  }, [groups, activeGroupId, value]);

  // 动态定位浮层，避免在弹窗或底部输入栏里溢出屏幕
  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popW = Math.min(468, window.innerWidth - 24);
    const popH = 396;
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const openUp = spaceBelow < popH + 12 && spaceAbove > spaceBelow;
    const top = openUp
      ? Math.max(12, rect.top - popH - 8)
      : Math.min(window.innerHeight - popH - 12, rect.bottom + 8);
    let left = align === "right" ? rect.right - popW : rect.left;
    left = Math.max(12, Math.min(window.innerWidth - popW - 12, left));
    setPos({ top, left, ready: true });
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onResize = () => updatePosition();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (importingKey) return;
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !importingKey) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, importingKey]);

  const activeGroup = groups.find((g) => g.id === activeGroupId) ?? groups[0] ?? null;

  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const list: Array<{ group: ProviderGroup; item: ModelEntry }> = [];
    for (const group of groups) {
      for (const item of group.items) {
        const hay = `${group.label} ${group.labelEn} ${item.label} ${item.logicalModelId} ${item.sub ?? ""}`.toLowerCase();
        if (q.split(/\s+/).every((part) => hay.includes(part) || hay.replace(/\s/g, "").includes(part))) list.push({ group, item });
      }
    }
    return list;
  }, [groups, query]);

  // 计算触发器上展示的精简标签与图标
  const selectedDisplay = useMemo(() => {
    if (pendingLocal) {
      return {
        providerId: pendingLocal.agent.kind,
        label: pendingLocal.displayName,
        isDefault: false
      };
    }
    if (!value) {
      return {
        providerId: null,
        label: isEn ? "Chat default" : "聊天默认",
        isDefault: true
      };
    }
    for (const g of groups) {
      const found = g.items.find((i) => i.logicalModelId === value);
      if (found) {
        return {
          providerId: g.iconId ?? g.id,
          label: found.label,
          isDefault: false
        };
      }
    }
    const model = models.find((m) => m.id === value);
    if (value.startsWith("local-antigravity-")) {
      const label = model?.displayName ?? value;
      return {
        providerId: "antigravity",
        label: localScan ? label + (isEn ? " · Not listed" : " · 当前未列出") : label,
        isDefault: false
      };
    }
    const primary = taskModelByLogical.get(value)?.[0];
    return {
      providerId: value.startsWith("cloud-")
        ? "cloud"
        : modelBrandOf({
          providerType: primary?.providerType,
          baseUrl: primary?.baseUrl,
          actualModelName: primary?.actualModelName,
          logicalModelId: value,
          displayName: model?.displayName
        }),
      label: model ? model.displayName.replace(/\s*[（(][^）)]*[）)]\s*$/, "") : value,
      isDefault: false
    };
  }, [pendingLocal, value, groups, models, localScan, taskModelByLogical, isEn]);

  const handleSelectItem = async (item: ModelEntry) => {
    if (item.disabled || importingKey) return;
    setImportError(null);
    if (item.localAgent) {
      const pending = buildPendingLocal(item.localAgent, item.localModel, taskModels);
      if (autoImportOnSelect && !pending.imported) {
        setImportingKey(item.key);
        try {
          const importedId = await importPendingLocalSelection(pending);
          void refreshScan(true);
          onChange(importedId, null);
          setOpen(false);
        } catch (err) {
          setImportError(err instanceof Error ? err.message : String(err));
        } finally {
          setImportingKey(null);
        }
        return;
      }
      onChange(pending.logicalModelId, pending.imported ? null : pending);
      setOpen(false);
      return;
    }
    onChange(item.logicalModelId, null);
    setOpen(false);
  };

  const effortSuffix = selectedDisplay.providerId !== "antigravity" && reasoningEffort !== "default" ? ` · ${EFFORT_OPTIONS.find((e) => e.id === reasoningEffort)?.en ?? reasoningEffort}` : "";

  const popoverNode = open && pos.ready ? createPortal(
    <div
      ref={popoverRef}
      style={{ top: pos.top, left: pos.left, width: "min(468px, calc(100vw - 24px))" }}
      className="fixed z-[260] overflow-hidden rounded-2xl bg-surface text-fg shadow-[0_18px_52px_rgba(15,23,42,0.16)] ring-1 ring-line"
    >
      {/* 顶部「聊天默认」快捷项 */}
      <button
        type="button"
        disabled={Boolean(importingKey)}
        onClick={() => {
          if (importingKey) return;
          setImportError(null);
          onChange("", null);
          setOpen(false);
        }}
        className={`flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
          !value && !pendingLocal ? "bg-subtle/80 font-medium text-fg" : "text-fg hover:bg-hover/60"
        }`}
      >
        <span className="flex items-center gap-2 min-w-0">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fg-faint" />
          <span className="truncate">{isEn ? "Chat default" : "聊天默认"}</span>
          <span className="truncate text-[11px] font-normal text-fg-faint">
            {isEn ? "Auto · prefers connected local engines" : "自动路由 · 优先本机已接入引擎"}
          </span>
        </span>
        {!value && !pendingLocal && <Check size={14} className="shrink-0 text-fg" />}
      </button>

      {/* 搜索框 */}
      <div className="px-3 py-2">
        <div className="flex h-8 items-center gap-2 rounded-lg bg-subtle px-2.5 focus-within:bg-hover/70">
          <Search size={13} className="shrink-0 text-fg-faint" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isEn ? "Search all agents & models..." : "搜索所有智能体与模型…"}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-fg outline-none placeholder:text-fg-faint"
          />
          <button
            type="button"
            title={isEn ? "Rescan local AI tools" : "重新扫描本机 AI 工具"}
            onClick={() => void refreshScan(true)}
            disabled={scanning}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
          >
            <RefreshCw size={11} className={scanning ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {importError && (
        <div className="mx-3 mb-1 rounded-lg bg-red-bg px-3 py-1.5 text-[11px] text-red">
          {importError}
        </div>
      )}

      {/* 主体：搜索态为跨分组列表；常规态为 Orca 三栏（Provider 图标栏 + 模型列表 + 推理强度） */}
      {searchResults ? (
        <div className="h-[248px] overflow-y-auto p-2">
          {searchResults.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-fg-faint">
              {isEn ? "No matching agents or models" : "没有找到匹配的智能体或模型"}
            </div>
          ) : (
            <div className="space-y-0.5">
              {searchResults.map(({ group, item }) => {
                const selected = value === item.logicalModelId;
                return (
                  <button
                    key={item.key}
                    type="button"
                    disabled={item.disabled || Boolean(importingKey)}
                    onClick={() => void handleSelectItem(item)}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      selected ? "bg-active font-medium text-fg" : "text-fg hover:bg-hover/70"
                    }`}
                  >
                    <ProviderBrandIcon id={group.iconId ?? group.id} size={15} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px]">{item.label}</span>
                      <span className="block truncate text-[10.5px] text-fg-faint">
                        {isEn ? group.labelEn : group.label}{item.sub ? ` · ${item.sub}` : ""}
                      </span>
                    </span>
                    {importingKey === item.key ? (
                      <Loader2 size={13} className="shrink-0 animate-spin text-fg-muted" />
                    ) : selected ? (
                      <Check size={13} className="shrink-0 text-fg" />
                    ) : item.tag ? (
                      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${
                        item.tagTone === "green"
                          ? "bg-green-bg text-green"
                          : item.tagTone === "amber"
                            ? "bg-amber-bg text-amber"
                            : "bg-subtle text-fg-faint"
                      }`}>
                        {item.tag}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex h-[248px] min-h-0">
          {/* 左侧：Provider 图标栏 */}
          <div className="flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto bg-subtle/45 py-2">
            {groups.map((g) => {
              const active = activeGroup?.id === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  title={isEn ? g.labelEn : g.label}
                  onClick={() => setActiveGroupId(g.id)}
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-all ${
                    active
                      ? "bg-surface text-fg shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
                      : "text-fg-muted hover:bg-hover/70 hover:text-fg"
                  }`}
                >
                  <ProviderBrandIcon id={g.iconId ?? g.id} size={17} />
                  {g.kind === "local" && (
                    <span
                      className={`absolute right-1.5 bottom-1.5 h-1.5 w-1.5 rounded-full ring-1 ring-surface ${
                        g.badgeTone === "green" ? "bg-green" : "bg-amber"
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* 中间：模型列表 */}
          <div className="min-w-0 flex-1 overflow-y-auto px-2 py-2">
            {activeGroup ? (
              <>
                <div className="mb-1.5 flex items-center justify-between gap-2 px-2">
                  <span className="truncate text-[11px] font-semibold text-fg-muted">
                    {isEn ? activeGroup.labelEn : activeGroup.label}
                  </span>
                  {activeGroup.badge && (
                    <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      activeGroup.badgeTone === "green"
                        ? "bg-green-bg text-green"
                        : activeGroup.badgeTone === "amber"
                          ? "bg-amber-bg text-amber"
                          : "bg-subtle text-fg-faint"
                    }`}>
                      {activeGroup.badge}
                    </span>
                  )}
                </div>

                {activeGroup.agent && !activeGroup.agent.importable && (
                  <div className="mb-2 rounded-lg bg-subtle/60 px-2.5 py-1.5 text-[10.5px] leading-relaxed text-fg-muted">
                    {activeGroup.agent.importHint || (isEn
                      ? "Detected on this Mac, but this app has no headless CLI. Use Claude Code, Codex, or API Key models."
                      : "已检测到本机安装，但该桌面端暂不支持无头 CLI；请改用 Claude Code、Codex 或在模型池配 Key。")}
                  </div>
                )}

                {activeGroup.id === "antigravity" && activeGroup.agent?.importable && (
                  <div className="mb-1 px-2 text-[11px] text-fg-faint">
                    {activeGroup.agent.importHint}
                  </div>
                )}

                {(() => {
                  const isExpanded = activeGroup.id === "antigravity" || expandedGroups.has(activeGroup.id);
                  const visibleItems = isExpanded ? activeGroup.items : activeGroup.items.slice(0, 5);
                  const hiddenCount = activeGroup.items.length - visibleItems.length;
                  return (
                    <div className="space-y-0.5">
                      {visibleItems.map((item) => {
                        const selected = value === item.logicalModelId;
                        const rowClass = `flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                          selected
                            ? "bg-active font-medium text-fg"
                            : "text-fg hover:bg-hover/75"
                        }`;
                        const rowBody = (
                          <>
                            {item.brand && (
                              <ProviderBrandIcon id={item.brand} size={14} />
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] leading-snug">{item.label}</span>
                              {item.sub && (
                                <span className="block truncate text-[10.5px] text-fg-faint">{item.sub}</span>
                              )}
                            </span>
                            {importingKey === item.key ? (
                              <Loader2 size={12} className="shrink-0 animate-spin text-fg-muted" />
                            ) : selected ? (
                              <Check size={13} className="shrink-0 text-fg" />
                            ) : item.tag ? (
                              <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] ${
                                item.tagTone === "green"
                                  ? "bg-green-bg text-green"
                                  : item.tagTone === "amber"
                                    ? "bg-amber-bg text-amber"
                                    : "bg-subtle text-fg-faint"
                              }`}>
                                {item.tag}
                              </span>
                            ) : null}
                          </>
                        );
                        const selectClass = item.personalModelId ? `${rowClass} min-w-0 flex-1` : rowClass;
                        if (!item.personalModelId) {
                          return (
                            <button
                              key={item.key}
                              type="button"
                              disabled={item.disabled || Boolean(importingKey)}
                              onClick={() => void handleSelectItem(item)}
                              className={selectClass}
                            >
                              {rowBody}
                            </button>
                          );
                        }
                        return (
                          <div key={item.key} className="flex items-center gap-0.5">
                            <button
                              type="button"
                              disabled={item.disabled || Boolean(importingKey)}
                              onClick={() => void handleSelectItem(item)}
                              className={selectClass}
                            >
                              {rowBody}
                            </button>
                            <button
                              type="button"
                              title={isEn ? "Edit model" : "编辑模型"}
                              aria-label={isEn ? `Edit ${item.label}` : `编辑 ${item.label}`}
                              disabled={Boolean(importingKey)}
                              onClick={() => {
                                const taskModel = taskModels?.find((m) => m.logicalModelId === item.personalModelId);
                                setEditingPersonal({ logicalModelId: item.personalModelId!, taskModel });
                                setOpen(false);
                              }}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-faint hover:bg-hover hover:text-fg disabled:opacity-45"
                            >
                              <Pencil size={12} />
                            </button>
                          </div>
                        );
                      })}
                      {hiddenCount > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedGroups((prev) => {
                              const next = new Set(prev);
                              next.add(activeGroup.id);
                              return next;
                            })
                          }
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12px] text-fg-muted hover:bg-hover/70 hover:text-fg"
                        >
                          <span>{isEn ? `More models (${hiddenCount})` : `更多模型 (${hiddenCount})`}</span>
                          <ChevronRight size={13} className="text-fg-faint" />
                        </button>
                      )}
                    </div>
                  );
                })()}
              </>
            ) : (
              <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-faint">
                {scanning
                  ? (isEn ? "Scanning local engines..." : "正在扫描本机 AI 引擎…")
                  : (isEn ? "No models available yet" : "暂无可用模型，请在模型池配置 API Key")}
              </div>
            )}
          </div>

          {/* Antigravity 的推理档位已经是型号的一部分。 */}
          {activeGroup?.id !== "antigravity" && onReasoningEffortChange && (
            <div className="flex w-[124px] shrink-0 flex-col bg-subtle/30 px-1.5 py-2">
              <div className="px-2 pb-1.5 text-[11px] font-medium text-fg-faint">
                {isEn ? "Reasoning" : "推理强度"}
              </div>
              <div className="space-y-0.5">
                {EFFORT_OPTIONS.map((opt) => {
                  const selected = reasoningEffort === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onReasoningEffortChange?.(opt.id)}
                      className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors ${
                        selected ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover/70 hover:text-fg"
                      }`}
                    >
                      <span>{isEn ? opt.en : opt.zh}</span>
                      {selected && <Check size={12} className="shrink-0 text-fg" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>,
    document.body
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={
          variant === "compact"
            ? `inline-flex h-7 max-w-[200px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50 ${
                open ? "bg-hover text-fg" : ""
              } ${className}`
            : `flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-xl bg-subtle px-3 text-[12.5px] text-fg transition-colors hover:bg-hover disabled:opacity-50 ${
                open ? "bg-hover" : ""
              } ${className}`
        }
      >
        <span className="flex min-w-0 items-center gap-2">
          {selectedDisplay.isDefault ? (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fg-faint" />
          ) : selectedDisplay.providerId ? (
            <ProviderBrandIcon id={selectedDisplay.providerId} size={variant === "compact" ? 13 : 14} />
          ) : null}
          <span className="truncate">
            {selectedDisplay.label}
            {variant === "compact" ? effortSuffix : ""}
          </span>
        </span>
        <ChevronDown size={13} className={`shrink-0 text-fg-faint transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {popoverNode}
      {editingPersonal && (
        <PersonalModelEditorModal
          logicalModelId={editingPersonal.logicalModelId}
          taskModel={editingPersonal.taskModel}
          onClose={() => setEditingPersonal(null)}
        />
      )}
    </>
  );
}
