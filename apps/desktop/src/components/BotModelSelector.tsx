import { ChoiceField } from "./Controls";
import { ModelIcon, ProviderBrandIcon } from "./ModelIcon";
export { ProviderBrandIcon } from "./ModelIcon";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Search
} from "lucide-react";
import type {
  LocalAgentInfo,
  LocalDiscoveredModel,
  LocalScanResult,
  LogicalModel,
  ModelPoolSnapshot,
  ReasoningEffort,
  TaskModelOption
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { buildPendingLocal, localModelChoices, poolChoicesForBot, type PendingLocalSelection } from "../lib/local-model-selection";
import { inferClientPlatform, splitLegacyPlatformDisplay, stripPlatformPrefix } from "../lib/task-models";
import { useI18n } from "../lib/i18n";
import { useDialogPortalRef } from "../lib/dialog-focus";

export type { ReasoningEffort } from "@myagent/protocol-sdk";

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
  /** Isolated text agents must not discover or import CLI/extension providers. */
  apiOnly?: boolean;
  /** 持久化 Bot 级推理强度；仅列出所选逻辑模型所有已启用通道都支持的档位。 */
  reasoningEffort?: ReasoningEffort;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  /** 触发器样式：field = 表单下拉框（新建/设置页），compact = 聊天栏紧凑触发器 */
  variant?: "field" | "compact";
  separateEffort?: boolean;
  disabled?: boolean;
  align?: "left" | "right";
  className?: string;
}

interface ProviderGroup {
  id: string;
  label: string;
  labelEn: string;
  iconId?: string;
  badge?: string;
  badgeTone?: "green" | "amber" | "muted";
  kind: "local" | "byok" | "cloud" | "platform";
  agent?: LocalAgentInfo;
  items: ModelEntry[];
}

interface ModelEntry {
  key: string;
  logicalModelId: string;
  label: string;
  sub?: string;
  tag?: string;
  iconName?: string;
  disabled?: boolean;
  localAgent?: LocalAgentInfo;
  localModel?: LocalDiscoveredModel;
  imported?: boolean;
}

const EFFORT_OPTIONS: Array<{ id: ReasoningEffort; zh: string; en: string }> = [
  { id: "default", zh: "默认", en: "Default" },
  { id: "minimal", zh: "最低", en: "Minimal" },
  { id: "low", zh: "低", en: "Low" },
  { id: "medium", zh: "中", en: "Medium" },
  { id: "high", zh: "高", en: "High" },
  { id: "xhigh", zh: "超高", en: "XHigh" },
  { id: "max", zh: "最高", en: "Max" }
];

export function botEffortLabel(id: ReasoningEffort, isEn: boolean) {
  const option = EFFORT_OPTIONS.find(item => item.id === id);
  if (!option) return id;
  return isEn ? option.en : option.zh;
}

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
  apiOnly = false,
  reasoningEffort = "default",
  onReasoningEffortChange,
  variant = "field",
  separateEffort = false,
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

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const portalRef = useDialogPortalRef(() => triggerRef.current);
  const trackPopover = useCallback((node: HTMLDivElement | null) => {
    popoverRef.current = node;
    portalRef(node);
  }, [portalRef]);
  const closeAndRestore = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({ top: 0, left: 0, ready: false });

  const localScan = apiOnly ? null : externalScan ?? internalScan;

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
    if (!apiOnly && !localScan) void refreshScan(false);
  }, [apiOnly, localScan, refreshScan]);

  useEffect(() => {
    if (apiOnly || !open || externalScan) return;
    if (!cachedLocalScan || Date.now() - cachedLocalScan.at >= SCAN_TTL_MS) {
      void refreshScan(false);
    }
  }, [apiOnly, open, externalScan, refreshScan]);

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

    // 平台账号 / 自带 Key / 云端模型按平台名称归类，组内直接显示纯模型名
    const platformGroups = new Map<string, {
      id: string;
      label: string;
      iconId?: string;
      kind: "byok" | "platform";
      items: ModelEntry[];
    }>();
    const byokFallbackItems: ModelEntry[] = [];
    const cloudItems: ModelEntry[] = [];

    const pushPlatformItem = (
      groupId: string,
      label: string,
      iconId: string | undefined,
      kind: "byok" | "platform",
      entry: ModelEntry
    ) => {
      let bucket = platformGroups.get(groupId);
      if (!bucket) {
        bucket = { id: groupId, label, iconId, kind, items: [] };
        platformGroups.set(groupId, bucket);
      }
      bucket.items.push(entry);
    };

    for (const m of models) {
      if (coveredLogicalIds.has(m.id)) continue;
      const options = taskModelByLogical.get(m.id);
      if (taskModels && !options) continue;
      if (!taskModels && m.id.startsWith("local-")) continue;
      const opt = options?.[0];
      const isCloud = m.id.startsWith("cloud-") || options?.some((o) => o.source === "official");
      const available = options ? options.some((o) => o.enabled && o.available) : true;

      if (opt?.source === "platform") {
        const legacy = !opt.platformLabel ? splitLegacyPlatformDisplay(m.displayName) : undefined;
        const pLabel = opt.platformLabel?.trim() || legacy?.platform || (isEn ? "Platform" : "平台账号");
        const pId = opt.platformAccountId ? `platform:${opt.platformAccountId}` : `platform:${pLabel}`;
        pushPlatformItem(pId, pLabel, opt.platformIconId ?? "cloud", "platform", {
          key: "platform:" + m.id,
          logicalModelId: m.id,
          label: opt.platformLabel ? stripPlatformPrefix(m.displayName, pLabel) : (legacy?.model ?? m.displayName),
          iconName: opt.actualModelName,
          sub: available ? opt.actualModelName : opt.unavailableReason,
          disabled: !available
        });
      } else if (isCloud) {
        cloudItems.push({
          key: `cloud:${m.id}`,
          logicalModelId: m.id,
          label: m.displayName,
          iconName: opt?.upstreamModelIds?.[0] ?? opt?.actualModelName,
          sub: m.priceTier === "premium" ? (isEn ? "Premium cloud model" : "旗舰 · 官方云通道") : (isEn ? "Official cloud model" : "官方云通道"),
          tag: m.priceTier === "free" ? (isEn ? "Free" : "免费") : (isEn ? "Cloud" : "云端"),
          disabled: !available
        });
      } else {
        const inferred = !opt?.platformLabel && opt?.personal
          ? inferClientPlatform(opt.personal.baseUrl, opt.personal.providerType)
          : undefined;
        const pLabel = opt?.platformLabel?.trim() || inferred?.label;
        const rawLabel = opt?.personal ? m.displayName : m.displayName.replace(/\s*[（(][^）)]*[）)]\s*$/, "");
        const entry: ModelEntry = {
          key: `byok:${m.id}`,
          logicalModelId: m.id,
          label: stripPlatformPrefix(rawLabel, pLabel),
          iconName: opt?.actualModelName,
          sub: available ? m.description || m.id : opt?.unavailableReason,
          tag: available ? (isEn ? "Ready" : "可用") : (isEn ? "Unavailable" : "不可用"),
          disabled: !available
        };
        if (pLabel) {
          const pId = opt?.platformAccountId ? `byok:${opt.platformAccountId}` : `byok:${inferred?.key ?? pLabel}`;
          pushPlatformItem(pId, pLabel, opt?.platformIconId ?? inferred?.iconId ?? "byok", "byok", entry);
        } else {
          byokFallbackItems.push(entry);
        }
      }
    }

    for (const pg of platformGroups.values()) {
      pg.items.sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)));
      const readyCount = pg.items.filter((i) => !i.disabled).length;
      result.push({
        id: pg.id,
        label: pg.label,
        labelEn: pg.label,
        iconId: pg.iconId,
        badge: pg.kind === "platform"
          ? (isEn ? "Connected" : "已连接")
          : readyCount > 0 ? (isEn ? `${readyCount} ready` : `${readyCount} 个可用`) : (isEn ? "Needs Key" : "待配置"),
        badgeTone: pg.kind === "platform" || readyCount > 0 ? "green" : "muted",
        kind: pg.kind,
        items: pg.items
      });
    }

    // 未归属具体平台的自带 Key 模型
    byokFallbackItems.sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)));

    if (byokFallbackItems.length > 0) {
      const readyCount = byokFallbackItems.filter((i) => !i.disabled).length;
      result.push({
        id: "byok",
        label: "API Key 模型",
        labelEn: "API Key Models",
        iconId: "byok",
        badge: readyCount > 0 ? (isEn ? `${readyCount} ready` : `${readyCount} 个可用`) : (isEn ? "Needs Key" : "待配置"),
        badgeTone: readyCount > 0 ? "green" : "muted",
        kind: "byok",
        items: byokFallbackItems
      });
    }

    if (cloudItems.length > 0) {
      result.push({
        id: "cloud",
        label: "云端官方",
        labelEn: "Official Cloud",
        iconId: "cloud",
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

  // 动态定位浮层，避免在弹窗或底部输入栏里溢出屏幕（同步折算 body { zoom: var(--ui-zoom) } 坐标系）
  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rawZoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom"));
    const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    const rect = trigger.getBoundingClientRect();
    const viewW = window.innerWidth / zoom;
    const viewH = window.innerHeight / zoom;
    const topEdge = rect.top / zoom;
    const bottomEdge = rect.bottom / zoom;
    const leftEdge = rect.left / zoom;
    const rightEdge = rect.right / zoom;
    const popW = Math.min(468, viewW - 24);
    const popH = 396;
    const spaceBelow = viewH - bottomEdge;
    const spaceAbove = topEdge;
    const openUp = spaceBelow < popH + 12 && spaceAbove > spaceBelow;
    const top = openUp
      ? Math.max(12, topEdge - popH - 8)
      : Math.min(viewH - popH - 12, bottomEdge + 8);
    let left = align === "right" ? rightEdge - popW : leftEdge;
    left = Math.max(12, Math.min(viewW - popW - 12, left));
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
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, importingKey]);

  useLayoutEffect(() => {
    // The portal must be registered with the dialog before moving focus to it.
    if (open && pos.ready) searchRef.current?.focus({ preventScroll: true });
  }, [open, pos.ready]);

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
          providerId: g.id,
          label: found.label,
          iconName: found.iconName,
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
    return {
      providerId: value.startsWith("cloud-") ? "cloud" : "byok",
      label: model ? model.displayName.replace(/\s*[（(][^）)]*[）)]\s*$/, "") : value,
      isDefault: false
    };
  }, [pendingLocal, value, groups, models, localScan, isEn]);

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
          closeAndRestore();
        } catch (err) {
          setImportError(err instanceof Error ? err.message : String(err));
        } finally {
          setImportingKey(null);
        }
        return;
      }
      onChange(pending.logicalModelId, pending.imported ? null : pending);
      closeAndRestore();
      return;
    }
    onChange(item.logicalModelId, null);
    closeAndRestore();
  };

  const routes = taskModelByLogical.get(value)?.filter((route) => route.enabled) ?? [];
  const supported = EFFORT_OPTIONS.filter(({ id }) => id === "default" ||
    (routes.length > 0 && routes.every((route) => route.reasoningEfforts?.includes(id))));
  // Keep the reset action available when an endpoint changed under a saved Bot.
  const staleEffort = !supported.some(({ id }) => id === reasoningEffort);
  const effortSuffix = staleEffort ? (isEn ? " · Reset effort" : " · 请重置档位")
    : reasoningEffort !== "default" ? ` · ${botEffortLabel(reasoningEffort, isEn)}` : "";

  const renderModel = (group: ProviderGroup, item: ModelEntry) => {
    const selected = value === item.logicalModelId;
    const hint = [isEn ? group.labelEn : group.label, item.tag, item.disabled ? item.sub : null].filter(Boolean).join(" · ");
    return (
      <button key={item.key} type="button" title={`${item.label} · ${hint}`} aria-description={hint} aria-pressed={selected}
        disabled={item.disabled || Boolean(importingKey)} onClick={() => void handleSelectItem(item)}
        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
          selected ? "bg-active font-medium text-fg" : "text-fg hover:bg-hover/75"
        }`}>
        {importingKey === item.key ? <Loader2 size={15} className="shrink-0 animate-spin text-fg-muted" /> :
          <ModelIcon name={item.iconName || item.label} fallback={group.id} />}
        <span className="min-w-0 truncate">{item.label}</span>
      </button>
    );
  };

  const popoverNode = open && pos.ready ? createPortal(
    <div
      ref={trackPopover}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!importingKey) closeAndRestore();
        }
      }}
      style={{ top: pos.top, left: pos.left, width: "min(468px, calc((100vw - 24px) / var(--ui-zoom, 1)))" }}
      className="oc-popover fixed z-[260] max-h-[calc((100vh-24px)/var(--ui-zoom,1))] overflow-y-auto text-fg"
    >
      {/* 顶部「聊天默认」快捷项 */}
      <button
        type="button"
        disabled={Boolean(importingKey)}
        onClick={() => {
          if (importingKey) return;
          setImportError(null);
          onChange("", null);
          closeAndRestore();
        }}
        className={`flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
          !value && !pendingLocal ? "bg-subtle/80 font-medium text-fg" : "text-fg hover:bg-hover/60"
        }`}
      >
        <span className="flex items-center gap-2 min-w-0">
          <ModelIcon name="Auto" fallback="auto" />
          <span className="truncate">{isEn ? "Chat default" : "聊天默认"}</span>
        </span>
        {!value && !pendingLocal && <Check size={14} className="shrink-0 text-fg" />}
      </button>

      {/* 搜索框 */}
      <div className="px-3 py-2">
        <div className="oc-field flex h-8 items-center gap-2 px-2.5">
          <Search size={13} className="shrink-0 text-fg-faint" />
          <input
            ref={searchRef}
            type="search"
            aria-label={isEn ? "Search models" : "搜索模型"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isEn ? "Search all agents & models..." : "搜索所有智能体与模型…"}
            className="oc-field-inner min-w-0 flex-1 text-xs"
          />
          {!apiOnly && <button
            type="button"
            title={isEn ? "Rescan local AI tools" : "重新扫描本机 AI 工具"}
            onClick={() => void refreshScan(true)}
            disabled={scanning}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
          >
            <RefreshCw size={11} className={scanning ? "animate-spin" : ""} />
          </button>}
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
              {searchResults.map(({ group, item }) => renderModel(group, item))}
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
                  aria-label={isEn ? g.labelEn : g.label}
                  aria-pressed={active}
                  onClick={() => setActiveGroupId(g.id)}
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-all ${
                    active
                      ? "bg-active text-fg"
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
                      {visibleItems.map((item) => renderModel(activeGroup, item))}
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

          {/* Always scope options to the selected model, not the group being browsed. */}
          {!separateEffort && (supported.length > 1 || staleEffort) && onReasoningEffortChange && (
            <div className="flex w-[124px] shrink-0 flex-col bg-subtle/30 px-1.5 py-2">
              <div className="px-2 pb-1.5 text-[11px] font-medium text-fg-faint">
                {isEn ? "Reasoning" : "推理强度"}
              </div>
              <div className="space-y-0.5">
                {supported.map((opt) => {
                  const selected = reasoningEffort === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={disabled || Boolean(importingKey)}
                      onClick={() => { onReasoningEffortChange(opt.id); closeAndRestore(); }}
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
            <ModelIcon name={selectedDisplay.iconName || selectedDisplay.label} fallback={selectedDisplay.providerId} size={variant === "compact" ? 13 : 14} />
          ) : null}
          <span className="truncate">
            {selectedDisplay.label}
            {variant === "compact" ? effortSuffix : ""}
          </span>
        </span>
        <ChevronDown size={13} className={`shrink-0 text-fg-faint transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {separateEffort && onReasoningEffortChange && <label className="min-w-0">
        <span className="mb-1.5 block text-[13px] font-medium">{isEn ? "Reasoning effort" : "推理强度"}</span>
        <ChoiceField className="oc-field w-full" value={reasoningEffort}
          disabled={disabled || Boolean(importingKey) || (supported.length === 1 && !staleEffort)}
          options={[
            ...(staleEffort ? [[reasoningEffort, isEn ? "Reset effort" : "请重置档位", true] as const] : []),
            ...supported.map(opt => [opt.id, isEn ? opt.en : opt.zh] as const)
          ]}
          onChange={choiceValue => onReasoningEffortChange(choiceValue as ReasoningEffort)} />
      </label>}
      {popoverNode}
    </>
  );
}
