import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Cpu,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal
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
  /** 权限 / 审批策略（显示在弹窗底栏，对齐 Orca 权限栏） */
  approvalMode?: "manual" | "policy";
  onApprovalModeChange?: (mode: "manual" | "policy") => void;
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
  badge?: string;
  badgeTone?: "green" | "amber" | "muted";
  kind: "local" | "byok" | "cloud";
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

/** 简洁 Crisp 厂商 SVG 标识（对齐 Orca 左侧引擎图标栏） */
export function ProviderBrandIcon({ id, size = 16 }: { id: string; size?: number }) {
  if (id === "codex") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 2.75a4.6 4.6 0 0 1 4.1 2.52 4.6 4.6 0 0 1 3.74 6.23 4.6 4.6 0 0 1-1.92 6.95 4.6 4.6 0 0 1-5.92 2.8 4.6 4.6 0 0 1-4.1-2.52 4.6 4.6 0 0 1-3.74-6.23 4.6 4.6 0 0 1 1.92-6.95A4.6 4.6 0 0 1 12 2.75Z"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <circle cx="12" cy="12" r="2.75" stroke="currentColor" strokeWidth="1.75" />
      </svg>
    );
  }
  if (id === "claude-code") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#D97757]">
        <path
          d="M12 2.5v19M4.2 7.2l15.6 9.6M19.8 7.2L4.2 16.8M7.5 3.6l9 16.8M16.5 3.6l-9 16.8"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (id === "gemini-cli") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#3B82F6]">
        <path
          d="M12 2.5C12.8 8.2 15.8 11.2 21.5 12c-5.7.8-8.7 3.8-9.5 9.5-.8-5.7-3.8-8.7-9.5-9.5 5.7-.8 8.7-3.8 9.5-9.5Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (id === "ollama") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <path d="M7.5 8.5V4.8c0-.8 1-.9 1.5-.3l2 2.3h2l2-2.3c.5-.6 1.5-.5 1.5.3v3.7a6 6 0 0 1 1.5 4c0 3.6-2.7 6.5-6 6.5s-6-2.9-6-6.5a6 6 0 0 1 1.5-4Z" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" />
        <circle cx="9.8" cy="12.2" r="1" fill="currentColor" />
        <circle cx="14.2" cy="12.2" r="1" fill="currentColor" />
      </svg>
    );
  }
  if (id === "lm-studio") {
    return <Cpu size={size} strokeWidth={1.8} className="text-fg" />;
  }
  if (id === "antigravity") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="agy-grad" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="55%" stopColor="#3B82F6" />
            <stop offset="100%" stopColor="#34A853" />
          </linearGradient>
        </defs>
        <path
          d="M12 3L4.2 20.2h3.15l1.75-4h5.8l1.75 4h3.15L12 3Zm-1.65 10.4L12 9.2l1.65 4.2h-3.3Z"
          fill="url(#agy-grad)"
        />
      </svg>
    );
  }
  if (id === "cursor") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <path d="M12 2.5L20.5 7.25v9.5L12 21.5 3.5 16.75v-9.5L12 2.5Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
        <path d="M12 2.5v9.5m0 0l8.5-4.75M12 12L3.5 7.25m8.5 4.75v9.5" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M12 7.2l4.5 2.55-4.5 6.85-4.5-6.85L12 7.2Z" fill="currentColor" opacity="0.85" />
      </svg>
    );
  }
  if (id === "trae") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#10B981]">
        <rect x="3.5" y="4" width="17" height="16" rx="4" stroke="currentColor" strokeWidth="1.8" />
        <path d="M7.5 8.8h9M12 8.8v7.2" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
      </svg>
    );
  }
  if (id === "doubao") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#2563EB]">
        <path
          d="M12 3.2c4.8 0 8.5 3.5 8.5 8.1 0 4.5-3.4 8-8.1 8.4-.9.1-1.9.9-2.8 1.5-.3.2-.7 0-.6-.4l.3-1.4C5.8 18.4 3.5 15.2 3.5 11.3 3.5 6.7 7.2 3.2 12 3.2Z"
          stroke="currentColor"
          strokeWidth="1.8"
          fill="currentColor"
          fillOpacity="0.12"
        />
        <circle cx="9.2" cy="11" r="1.2" fill="currentColor" />
        <circle cx="14.8" cy="11" r="1.2" fill="currentColor" />
      </svg>
    );
  }
  if (id === "kimi-cli") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.75" />
        <path d="M9 7.5v9M15.5 7.5L10 12l5.5 4.5" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === "openclaw" || id === "opencode") {
    return <Terminal size={size} strokeWidth={1.8} className="text-fg" />;
  }
  if (id === "byok") {
    return <KeyRound size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
  }
  if (id === "cloud") {
    return <Cloud size={size} strokeWidth={1.8} className="text-[#3B82F6]" />;
  }
  return <Sparkles size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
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
  reasoningEffort = "default",
  onReasoningEffortChange,
  approvalMode,
  onApprovalModeChange,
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

    // 自带 Key / 已接入的其它模型
    const byokItems: ModelEntry[] = [];
    const cloudItems: ModelEntry[] = [];

    for (const m of models) {
      if (coveredLogicalIds.has(m.id)) continue;
      const options = taskModelByLogical.get(m.id);
      if (taskModels && !options) continue;
      if (!taskModels && m.id.startsWith("local-")) continue;
      const isCloud = m.id.startsWith("cloud-") || options?.some((o) => o.source === "official");
      const available = options ? options.some((o) => o.enabled && o.available) : true;

      if (isCloud) {
        cloudItems.push({
          key: `cloud:${m.id}`,
          logicalModelId: m.id,
          label: m.displayName,
          sub: m.priceTier === "premium" ? (isEn ? "Premium cloud model" : "旗舰 · 官方云通道") : (isEn ? "Official cloud model" : "官方云通道"),
          tag: m.priceTier === "free" ? (isEn ? "Free" : "免费") : (isEn ? "Cloud" : "云端"),
          tagTone: m.priceTier === "free" ? "green" : "amber",
          disabled: !available
        });
      } else {
        byokItems.push({
          key: `byok:${m.id}`,
          logicalModelId: m.id,
          label: m.displayName.replace(/\s*[（(][^）)]*[）)]\s*$/, ""),
          sub: available ? m.description || m.id : options?.[0]?.unavailableReason,
          tag: available ? (isEn ? "Ready" : "可用") : (isEn ? "Unavailable" : "不可用"),
          tagTone: available ? "green" : "muted",
          disabled: !available
        });
      }
    }

    // 可用通道排在前面
    byokItems.sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)));

    if (byokItems.length > 0) {
      const readyCount = byokItems.filter((i) => !i.disabled).length;
      result.push({
        id: "byok",
        label: "API Key 模型",
        labelEn: "API Key Models",
        badge: readyCount > 0 ? (isEn ? `${readyCount} ready` : `${readyCount} 个可用`) : (isEn ? "Needs Key" : "待配置"),
        badgeTone: readyCount > 0 ? "green" : "muted",
        kind: "byok",
        items: byokItems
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
          providerId: g.id,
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
      className="fixed z-[260] overflow-hidden rounded-2xl border border-line-strong bg-surface text-fg shadow-[0_18px_52px_rgba(0,0,0,0.16)]"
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
        className={`flex w-full items-center justify-between gap-2 border-b border-line px-3.5 py-2.5 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
          !value && !pendingLocal ? "bg-subtle/70 font-medium text-fg" : "text-fg hover:bg-hover/60"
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
      <div className="border-b border-line px-3 py-2">
        <div className="flex h-8 items-center gap-2 rounded-lg border border-line bg-subtle/60 px-2.5 focus-within:border-line-strong focus-within:bg-surface">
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
        <div className="border-b border-red/20 bg-red-bg px-3.5 py-1.5 text-[11px] text-red">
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
                    <ProviderBrandIcon id={group.id} size={15} />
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
          <div className="flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-line bg-subtle/35 py-2">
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
                      ? "bg-surface text-fg shadow-[0_1px_3px_rgba(0,0,0,0.08)] ring-1 ring-line-strong"
                      : "text-fg-muted hover:bg-hover/70 hover:text-fg"
                  }`}
                >
                  <ProviderBrandIcon id={g.id} size={17} />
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
                  <div className="mb-2 rounded-lg border border-line bg-subtle/55 px-2.5 py-1.5 text-[10.5px] leading-relaxed text-fg-muted">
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
                        return (
                          <button
                            key={item.key}
                            type="button"
                            disabled={item.disabled || Boolean(importingKey)}
                            onClick={() => void handleSelectItem(item)}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                              selected
                                ? "bg-active font-medium text-fg"
                                : "text-fg hover:bg-hover/75"
                            }`}
                          >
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
                          </button>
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
            <div className="flex w-[124px] shrink-0 flex-col border-l border-line px-1.5 py-2">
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

      {/* 底栏：权限策略（对齐 Orca 底栏权限切换） */}
      {approvalMode && onApprovalModeChange && (
        <div className="flex items-center justify-between gap-2 border-t border-line bg-subtle/40 px-3.5 py-2 text-[11.5px]">
          <span className="text-fg-faint">{isEn ? "Permissions" : "权限"}</span>
          <button
            type="button"
            onClick={() => onApprovalModeChange(approvalMode === "manual" ? "policy" : "manual")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-[11.5px] font-medium text-fg transition-colors hover:border-line-strong hover:bg-hover/50"
          >
            <ShieldCheck size={12} className={approvalMode === "manual" ? "text-green" : "text-amber"} />
            <span>
              {approvalMode === "manual"
                ? isEn ? "Manual approval" : "人工审批（推荐）"
                : isEn ? "Follow workspace policy" : "与聊天相同 · 全局策略"}
            </span>
            <ChevronDown size={11} className="text-fg-faint" />
          </button>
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
            ? `inline-flex h-7 max-w-[200px] items-center gap-1.5 rounded-lg px-2 text-[12px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50 ${
                open ? "bg-hover text-fg" : ""
              } ${className}`
            : `flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-xl border bg-surface px-3 text-[12.5px] text-fg transition-colors disabled:opacity-50 ${
                open ? "border-line-strong ring-2 ring-fg/5" : "border-line-strong/80 hover:border-line-strong"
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
    </>
  );
}
