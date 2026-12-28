import { usePluginConfirmation } from "./settings/sections/PluginConfirmation";
import { NpmInstallForm } from "./settings/sections/NpmInstallForm";
import { pluginOriginLabel, pluginRelease, decidePluginPermission, permissionText, installedRecord, legacyPluginId, removePluginWithConfirmation, setPluginEnabledWithConfirmation } from "./settings/sections/plugin-actions";
import React from "react";
import { useDialogFocus } from "../lib/dialog-focus";
import {
  AlertTriangle,
  Bot,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  FolderOpen,
  GitBranch,
  Globe,
  Layers,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Package,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Workflow,
  X
} from "lucide-react";
import type { LocalSkillView } from "@myagent/protocol-sdk";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonRpc } from "../lib/daemon-rpc";
import type { PluginInfo } from "../lib/workspace-types";

export interface PluginInstallCandidate {
  id: string;
  name: string;
  version: string;
  description: string;
  sourceType: "npm" | "github" | "folder" | "zip" | "legacy-expert";
  sourceLabel: string;
  exactMatch?: boolean;
  publisher?: string;
  repositoryUrl?: string;
  npmUrl?: string;
  date?: string;
  packageName?: string;
  mcpArgs?: string[];
  registry?: string;
  integrity?: string;
  github?: {
    owner: string;
    repo: string;
    ref?: string;
    subpath?: string;
  };
  sourcePath?: string;
}

interface ResolveResult {
  input: string;
  detectedKind: "empty" | "local" | "github" | "npm" | "search";
  registry: string;
  candidates: PluginInstallCandidate[];
  hint?: string;
}

interface HarnessPluginStatus {
  name: string;
  status: string;
  provides: string[];
  inject: string[];
}

interface DiagnosticsKernelSummary {
  kernel?: {
    taskExecution?: string;
    effective?: string;
    harness?: {
      activePlugins: number;
      pendingPlugins: number;
      errorPlugins: number;
      services: string[];
      plugins: HarnessPluginStatus[];
    };
  };
}

const REGISTRY_OPTIONS = [
  { label: "中国大陆镜像源", value: "https://registry.npmmirror.com" },
  { label: "npm 官方源", value: "https://registry.npmjs.org" }
] as const;

const INSTALL_EXAMPLES = [
  { label: "DSH 插件包名", value: "dsh-plugin-" },
  { label: "MCP 工具包", value: "@modelcontextprotocol/server-filesystem" },
  { label: "GitHub 仓库", value: "https://github.com/modelcontextprotocol/servers" },
  { label: "本地目录 / zip", value: "~/plugins/" }
] as const;

const BUILTIN_META: Record<string, { title: string; desc: string; icon: React.ReactNode }> = {
  "builtin:agent-loop": {
    title: "Agent 循环",
    desc: "控制 Agent 派发工具调用与多轮推理循环。",
    icon: <Sparkles size={15} className="text-sky-400" />
  },
  "builtin:tools": {
    title: "工具与终端",
    desc: "文件系统、Git、终端与动态插件工具注册表。",
    icon: <Terminal size={15} className="text-emerald-400" />
  },
  "builtin:dag": {
    title: "子智能体与 DAG",
    desc: "多专家任务编排、依赖图与并行工作树调度。",
    icon: <Bot size={15} className="text-violet-400" />
  },
  "builtin:models": {
    title: "模型池网关",
    desc: "多通道模型路由、自动降级与第三方 Provider 接入。",
    icon: <Cpu size={15} className="text-amber-400" />
  },
  "builtin:skills": {
    title: "技能索引",
    desc: "按需加载 SKILL.md 与固定上下文预算控制。",
    icon: <Layers size={15} className="text-cyan-400" />
  },
  "builtin:sandbox": {
    title: "沙箱策略",
    desc: "工作区路径边界校验与子进程权限隔离。",
    icon: <Shield size={15} className="text-orange-400" />
  },
  "builtin:approvals": {
    title: "审批守卫",
    desc: "高风险操作人工审批与电脑操控红线保护。",
    icon: <ShieldCheck size={15} className="text-rose-400" />
  },
  "builtin:storage": {
    title: "存储引擎",
    desc: "SQLite 会话、任务、记忆与插件登记持久化。",
    icon: <Database size={15} className="text-blue-400" />
  },
  "builtin:sessions": {
    title: "会话管理",
    desc: "多轮对话历史与上下文恢复。",
    icon: <MessageSquare size={15} className="text-indigo-400" />
  },
  "builtin:scheduler": {
    title: "队列调度",
    desc: "并发任务槽位管理与自动排队推进。",
    icon: <Workflow size={15} className="text-teal-400" />
  },
  "builtin:transport": {
    title: "传输与远控",
    desc: "本地 WebSocket 与远控 E2EE 事件广播。",
    icon: <Globe size={15} className="text-pink-400" />
  },
  "builtin:ui": {
    title: "插件面板桥接",
    desc: "桌面插件中心与沙箱 iframe 面板通信。",
    icon: <LayoutGrid size={15} className="text-lime-400" />
  }
};

function candidateIcon(sourceType: PluginInstallCandidate["sourceType"]) {
  if (sourceType === "github") return <GitBranch size={14} className="text-violet-400" />;
  if (sourceType === "folder" || sourceType === "zip" || sourceType === "legacy-expert") {
    return <FolderOpen size={14} className="text-amber-400" />;
  }
  return <Box size={14} className="text-sky-400" />;
}

export interface PluginsHarnessModalProps {
  plugins: PluginInfo[];
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
  onInstallLegacy: (source: string) => Promise<unknown>;
  onUninstallLegacy: (pluginId: string) => Promise<unknown>;
}

export function PluginsHarnessModal({
  plugins,
  onClose,
  onRefresh,
  onInstallLegacy,
  onUninstallLegacy
}: PluginsHarnessModalProps) {
  const { ask, confirmation } = usePluginConfirmation();
  const [v2Plugins, setV2Plugins] = React.useState<PluginRecordView[]>([]);
  const [localSkills, setLocalSkills] = React.useState<LocalSkillView[]>([]);
  const [builtinPlugins, setBuiltinPlugins] = React.useState<HarnessPluginStatus[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [scanning, setScanning] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [showAddDialog, setShowAddDialog] = React.useState(false);
  const [showAllBuiltins, setShowAllBuiltins] = React.useState(false);
  const dialogRef = useDialogFocus({ onClose, initialFocus: "[data-plugin-add]" });
  const closeAdd = () => {
    setShowAddDialog(false);
    requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>("[data-plugin-add]")?.focus());
  };

  const loadAll = React.useCallback(async () => {
    setLoading(true);
    try {
      const [listRes, skillsRes, diagRes] = await Promise.all([
        daemonRpc.request<{ plugins: PluginRecordView[] }>("pluginV2.list", {}),
        daemonRpc.request<LocalSkillView[]>("skills.list", {}).catch(() => [] as LocalSkillView[]),
        daemonRpc.request<DiagnosticsKernelSummary>("pluginV2.diagnostics.export", { auditLimit: 1 }).catch(
          (): DiagnosticsKernelSummary => ({})
        )
      ]);
      setV2Plugins(listRes.plugins.filter(record => !legacyPluginId(record)));
      setLocalSkills(Array.isArray(skillsRes) ? skillsRes : []);
      setBuiltinPlugins(diagRes.kernel?.harness?.plugins ?? []);
      await onRefresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [onRefresh]);

  const scanLocalAll = async () => {
    if (scanning) {
      try { await daemonRpc.request("pluginV2.cancelScan", { scanId: scanning }); }
      catch (error) { setError(String(error)); }
      return;
    }
    const scanId = crypto.randomUUID();
    setScanning(scanId);
    setError(null);
    setNotice(null);
    try {
      const scan = await daemonRpc.request<{ canceled?: boolean; diagnostics?: { message: string; severity: string }[] }>("pluginV2.scan", { scanId });
      if (scan.canceled) { setNotice("扫描已取消"); return; }
      const errors = scan.diagnostics?.filter(item => item.severity === "error");
      await loadAll();
      if (errors?.length) setError(`扫描有 ${errors.length} 项失败。${errors[0].message}`);
      else setNotice("已完成本机 Skills 与插件目录扫描");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(null);
    }
  };

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const toggleV2Plugin = async (record: PluginRecordView) => {
    setBusyId(record.id);
    setError(null);
    setNotice(null);
    try {
      await setPluginEnabledWithConfirmation(record, !record.enabled, ask,
        (method, params) => daemonRpc.request(method, params));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      await loadAll();
      setBusyId(null);
    }
  };

  const uninstallV2Plugin = async (record: PluginRecordView) => {
    setBusyId(record.id);
    setError(null);
    setNotice(null);
    try {
      if (!await removePluginWithConfirmation(record, ask,
        (method, params) => daemonRpc.request(method, params))) return;
      setNotice(`已卸载插件 ${record.name}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const visibleBuiltins = showAllBuiltins ? builtinPlugins : builtinPlugins.slice(0, 4);
  const totalExternalCount = v2Plugins.length + plugins.length;

  return (
    <>
      {confirmation}
      <div className={showAddDialog ? "hidden" : "oc-dialog-backdrop fixed inset-0 z-[100] flex items-center justify-center"} onClick={onClose}>
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          data-page-navigation={!showAddDialog} data-plugins-library
          aria-label="插件"
          className="oc-dialog-surface relative flex max-h-[min(700px,calc(100vh-48px))] w-[660px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* 顶部标题栏（对齐 DeepSeek Harness 插件页） */}
          <div className="flex items-center gap-3 border-b border-line px-5 py-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[15px] font-semibold text-fg">
                <Package size={16} className="text-fg-muted" />
                <span>插件</span>
                <span className="rounded-full bg-active px-2 py-0.5 text-[11px] font-medium text-fg-muted">
                  {localSkills.length} Skills · {totalExternalCount} 插件 · {builtinPlugins.length} 内置
                </span>
              </div>
              <p className="mt-0.5 text-xs text-fg-muted">安装、启用和配置插件（支持包名、GitHub 仓库链接或本地路径）</p>
            </div>
            <button
              type="button"
              className="oc-button oc-button--subtle h-8 px-2.5 text-xs"
              disabled={loading}
              title="扫描本机已安装的 Skills 与插件目录"
              onClick={() => void scanLocalAll()}
            >
              {scanning ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
              <span>{scanning ? "取消扫描" : "扫描本机"}</span>
            </button>
            <button
              type="button"
              data-plugin-add
              className="oc-button oc-button--primary px-3 py-1.5 text-xs"
              onClick={() => {
                setError(null);
                setNotice(null);
                setShowAddDialog(true);
              }}
            >
              <Plus size={14} />
              添加插件
            </button>
            <button
              type="button"
              className="oc-button oc-button--icon size-8"
              title="关闭"
              onClick={onClose}
            >
              <X size={15} />
            </button>
          </div>

          {/* 主内容区 */}
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {notice && (
              <div className="flex items-center gap-2 rounded-lg bg-green-bg px-3 py-2 text-xs text-green">
                <Check size={14} className="shrink-0" />
                <span className="flex-1">{notice}</span>
                <button type="button" onClick={() => setNotice(null)} className="opacity-70 hover:opacity-100">
                  <X size={12} />
                </button>
              </div>
            )}
            {error && (
              <div className="flex items-center gap-2 rounded-lg bg-red-bg px-3 py-2 text-xs text-red">
                <AlertTriangle size={14} className="shrink-0" />
                <span className="flex-1">{error}</span>
                <button type="button" onClick={() => setError(null)} className="opacity-70 hover:opacity-100">
                  <X size={12} />
                </button>
              </div>
            )}

            {/* 内置插件配置（DeepSeek Harness 万物皆可插件） */}
            <section>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-xs font-medium text-fg-muted">内置插件配置</h3>
                {builtinPlugins.length > 4 && (
                  <button
                    type="button"
                    className="text-[11px] text-fg-muted hover:text-fg"
                    onClick={() => setShowAllBuiltins((prev) => !prev)}
                  >
                    {showAllBuiltins ? "收起" : `展开全部 (${builtinPlugins.length})`}
                  </button>
                )}
              </div>
              <div className="oc-skill-grid">
                {visibleBuiltins.map((item) => {
                  const meta = BUILTIN_META[item.name] ?? {
                    title: item.name,
                    desc: `提供服务：${item.provides.join(", ") || "core"}`,
                    icon: <Package size={15} className="text-fg-muted" />
                  };
                  return (
                    <div
                      key={item.name}
                      className="flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-hover"
                    >
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-active">
                        {meta.icon}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[13px] font-medium text-fg">{meta.title}</span>
                          <span className="font-code text-[10px] text-fg-faint">{item.name}</span>
                        </div>
                        <p className="truncate text-xs text-fg-muted">{meta.desc}</p>
                      </div>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                          item.status === "active"
                            ? "bg-green-bg text-green"
                            : "bg-amber-bg text-amber"
                        }`}
                      >
                        {item.status === "active" ? "运行中" : item.status}
                      </span>
                    </div>
                  );
                })}
                {builtinPlugins.length === 0 && (
                  <p className="px-3 py-2 text-xs text-fg-faint">正在读取 Harness 内置插件拓扑…</p>
                )}
              </div>
            </section>

            {/* 本机已安装 Skills（在输入框键入 / 即可随时召唤） */}
            <section>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-xs font-medium text-fg-muted">本机已安装 Skills（输入 / 召唤）</h3>
                <span className="text-[11px] text-fg-faint">{localSkills.length} 项</span>
              </div>
              {localSkills.length === 0 ? (
                <div className="rounded-lg bg-subtle/40 px-4 py-4 text-center text-xs text-fg-faint">
                  未在本机检测到已安装 Skill（自动扫描 ~/.agents/skills、~/.claude/skills、~/.codex/skills、~/.cursor/skills、~/.trae/skills、~/.gemini/antigravity/skills、~/.myagent/skills 等目录）
                </div>
              ) : (
                <div className="oc-skill-grid grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {localSkills.map((skill) => (
                    <div
                      key={skill.id}
                      className="flex items-start gap-2.5 px-2 py-2"
                      title={skill.filePath}
                    >
                      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-active text-accent">
                        <Layers size={14} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-code text-[12px] font-medium text-fg">/{skill.name}</span>
                          <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-faint">
                            {skill.sourceLabel}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-fg-muted">
                          {skill.description || skill.filePath}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* 已安装外部插件（Plugin v2 + 旧版专家技能包） */}
            <section>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-xs font-medium text-fg-muted">已安装与发现的插件</h3>
                <span className="text-[11px] text-fg-faint">{totalExternalCount} 项</span>
              </div>

              {totalExternalCount === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg bg-subtle/40 px-4 py-7 text-center">
                  <Package size={22} className="mb-2 text-fg-faint" />
                  <p className="text-xs font-medium text-fg">还没有安装外部插件</p>
                  <p className="mt-1 text-[11.5px] text-fg-muted">
                    点击右上角「添加插件」，直接输入插件名、npm 包名、npx 命令、GitHub 链接或本地目录即可识别安装。
                  </p>
                  <button
                    type="button"
                    className="oc-button oc-button--subtle mt-3 px-3 py-1.5 text-xs"
                    onClick={() => setShowAddDialog(true)}
                  >
                    <Plus size={13} />
                    立即添加插件
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {v2Plugins.map((record) => {
                    const isBusy = busyId === record.id;
                    return (
                      <div
                        key={record.id}
                        className="flex items-center gap-3 border-b border-line px-2 py-2.5 last:border-b-0"
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-active text-fg-muted">
                          <Box size={15} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-fg">{record.name}</span>
                            <span className="max-w-[48%] truncate rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-muted" title={pluginOriginLabel(record.source)}>
                              {pluginRelease(record)}
                            </span>
                            <span className="text-[11px] text-fg-muted">
                              {record.runtimeState?.status ?? record.status}
                              {record.runtimeState && ` · ${record.runtimeState.toolCount} 个工具`}
                            </span>
                            {record.kinds.slice(0, 2).map((kind) => (
                              <span key={kind} className="rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-faint">
                                {kind}
                              </span>
                            ))}
                          </div>
                          <p className="truncate text-xs text-fg-muted">
                            {record.manifest.description || record.source.packageName || record.source.root || record.id}
                          </p>
                          {record.source.origin && <p className="truncate text-[11px] text-fg-faint" title={pluginOriginLabel(record.source)}>
                            {pluginOriginLabel(record.source)}
                          </p>}
                          {record.runtimeState?.lastError && <p role="alert" className="break-words text-xs text-red">{record.runtimeState.lastError}</p>}
                          {record.manifest.permissions.map(permission => {
                            const grant = record.permissions.find(g => g.permission === permission.permission &&
                              g.manifestFingerprint === record.fingerprint);
                            const allowed = grant?.decision === "allow";
                            return <div key={permission.permission} className="break-all text-xs text-fg-muted">
                              {permissionText(permission)} · {allowed ? "已授权" : grant?.decision === "deny" ? "已拒绝" : "未授权"}
                              <button type="button" disabled={!!busyId || !record.trusted} className="ml-2 text-accent"
                                onClick={async () => {
                                  setBusyId(record.id);
                                  setError(null);
                                  try {
                                    await decidePluginPermission(record, permission, allowed ? "deny" : "allow",
                                      ask, (method, params) => daemonRpc.request(method, params));
                                  } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
                                  finally { await loadAll(); setBusyId(null); }
                                }}>{allowed ? "撤销权限" : "授予权限"}</button>
                            </div>;
                          })}
                          {record.compatibility.reason && <p className="text-xs text-fg-muted">{record.compatibility.reason}</p>}
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={record.enabled}
                          disabled={isBusy}
                          title={record.enabled ? "停用插件" : "启用插件"}
                          onClick={() => void toggleV2Plugin(record)}
                          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:opacity-40 ${
                            record.enabled ? "bg-accent" : "bg-active"
                          }`}
                        >
                          <span
                            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                              record.enabled ? "translate-x-[18px]" : "translate-x-[3px]"
                            }`}
                          />
                        </button>
                        <button
                          type="button"
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-red disabled:opacity-40"
                          disabled={isBusy}
                          title="卸载插件"
                          onClick={() => void uninstallV2Plugin(record)}
                        >
                          {isBusy ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                        </button>
                      </div>
                    );
                  })}

                  {plugins.map((p) => (
                    <div
                      key={`legacy:${p.id}`}
                      className="flex items-center gap-3 border-b border-line px-2 py-2.5 last:border-b-0"
                    >
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-active text-amber-400">
                        <Package size={15} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-fg">{p.name}</span>
                          <span className="rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-muted">
                            v{p.version}
                          </span>
                          <span className="rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-faint">
                            专家包
                          </span>
                        </div>
                        <p className="truncate text-xs text-fg-muted">
                          {p.description || `专家：${p.expertIds.join(", ") || "无"}`}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-red disabled:opacity-40"
                        disabled={busyId === p.id}
                        title="卸载插件"
                        onClick={async () => {
                          setBusyId(p.id);
                          setError(null);
                          try {
                            await onUninstallLegacy(p.id);
                            setNotice(`已卸载专家包 ${p.name}`);
                          } catch (err) {
                            setError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusyId(null);
                          }
                        }}
                      >
                        {busyId === p.id ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
      {showAddDialog && (
        <AddPluginDialog
          onClose={closeAdd}
          onInstallLegacy={onInstallLegacy}
          onInstalled={async (installedLabel) => {
            closeAdd();
            setNotice(`已安装「${installedLabel}」，可在下方列表中启用或管理`);
            await loadAll();
          }}
        />
      )}
    </>
  );
}

function AddPluginDialog({
  onClose,
  onInstallLegacy,
  onInstalled
}: {
  onClose: () => void;
  onInstallLegacy: (source: string) => Promise<unknown>;
  onInstalled: (label: string) => Promise<void>;
}) {
  const [input, setInput] = React.useState("");
  const [registry, setRegistry] = React.useState<string>(REGISTRY_OPTIONS[1].value);
  const [showExamples, setShowExamples] = React.useState(false);
  const [resolving, setResolving] = React.useState(false);
  const [candidates, setCandidates] = React.useState<PluginInstallCandidate[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [hint, setHint] = React.useState<string | null>(null);
  const [installingId, setInstallingId] = React.useState<string | null>(null);
  const close = () => { if (!installingId) onClose(); };
  const dialogRef = useDialogFocus({ onClose: close, initialFocus: "input" });
  const [error, setError] = React.useState<string | null>(null);

  const generation = React.useRef(0);
  const [resolvedKey, setResolvedKey] = React.useState("");
  const queryKey = JSON.stringify([input.trim(), registry]);
  const runResolve = React.useCallback(async (query: string, reg: string) => {
    const trimmed = query.trim();
    const token = ++generation.current;
    if (!trimmed) {
      setCandidates([]);
      setSelectedId(null);
      setHint(null);
      setError(null);
      return;
    }
    setResolving(true);
    setError(null);
    try {
      const res = await daemonRpc.request<ResolveResult>("pluginV2.resolve", {
        input: trimmed,
        registry: reg,
        limit: 8
      });
      if (generation.current !== token) return;
      setResolvedKey(JSON.stringify([trimmed, reg]));
      setCandidates(res.candidates ?? []);
      setSelectedId(res.candidates?.[0]?.id ?? null);
      setHint(res.hint ?? (res.candidates?.length === 0 ? "未找到匹配的插件，请尝试输入完整包名、GitHub URL 或本地路径。" : null));
    } catch (err) {
      if (generation.current !== token) return;
      setCandidates([]);
      setSelectedId(null);
      setHint(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation.current === token) setResolving(false);
    }
  }, []);

  // 输入防抖自动识别
  React.useEffect(() => {
    const trimmed = input.trim();
    generation.current++;
    setResolvedKey("");
    setCandidates([]);
    setSelectedId(null);
    setResolving(Boolean(trimmed));
    if (!trimmed) {
      setCandidates([]);
      setSelectedId(null);
      setHint(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void runResolve(trimmed, registry);
    }, 320);
    return () => { generation.current++; window.clearTimeout(timer); };
  }, [input, registry, runResolve]);

  const installCandidate = async (candidate: PluginInstallCandidate) => {
    if (installingId || resolving || resolvedKey !== queryKey) return;
    let result: unknown;
    setInstallingId(candidate.id);
    setError(null);
    try {
      if (candidate.sourceType === "legacy-expert" && candidate.sourcePath) {
        await onInstallLegacy(candidate.sourcePath);
      } else if (candidate.sourceType === "github" && candidate.github) {
        result = await daemonRpc.request("pluginV2.install", {
          sourceType: "github",
          owner: candidate.github.owner,
          repo: candidate.github.repo,
          ...(candidate.github.ref ? { ref: candidate.github.ref } : {}),
          ...(candidate.github.subpath ? { subpath: candidate.github.subpath } : {}),
          confirmSource: true,
          confirmPermissions: true
        });
      } else if ((candidate.sourceType === "folder" || candidate.sourceType === "zip") && candidate.sourcePath) {
        result = await daemonRpc.request("pluginV2.install", {
          sourceType: candidate.sourceType,
          sourcePath: candidate.sourcePath,
          confirmSource: true,
          confirmPermissions: true
        });
      } else {
        throw new Error("不支持的安装候选类型");
      }
      const actual = candidate.sourceType === "legacy-expert" ? candidate : installedRecord(result);
      await onInstalled("source" in actual && actual.source?.origin?.kind === "github"
        ? `${actual.name} · ${pluginRelease(actual)}` : `${actual.name}@${actual.version}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingId(null);
    }
  };

  const selectedCandidate = queryKey !== resolvedKey ? null : candidates.find((c) => c.id === selectedId) ?? candidates[0] ?? null;

  return (
    <div
      className="oc-dialog-backdrop fixed inset-0 z-[110] flex items-center justify-center"
      onClick={close}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-plugin-title"
        className="oc-dialog-surface max-h-[min(620px,calc(100vh-48px))] w-[500px] max-w-[calc(100vw-32px)] overflow-y-auto p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="add-plugin-title" className="text-[15px] font-semibold text-fg">添加插件</h2>
          <button
            type="button"
            className="oc-button oc-button--icon size-7"
            disabled={Boolean(installingId)}
            onClick={close}
            title="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <p className="mt-1.5 text-xs text-fg-muted">
          输入插件的包名、GitHub 仓库地址或本地目录路径，系统将自动识别并列出可安装选项。
        </p>

        {/* 智能识别输入框 */}
        <div className="relative mt-3">
          <input
            aria-label="插件包名、链接或路径"
            className="oc-field w-full px-3.5 py-2.5 pe-9 text-[13px]"
            placeholder="例如 dsh-plugin-whale-pet 或 https://github.com/owner/repo"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                if (selectedCandidate && !resolving) {
                  void installCandidate(selectedCandidate);
                } else if (!resolving) {
                  void runResolve(input, registry);
                }
              }
            }}
          />
          {resolving && (
            <Loader2 size={14} className="absolute top-1/2 right-3 -translate-y-1/2 animate-spin text-fg-muted" />
          )}
        </div>

        {/* 引导示例 + 安装源选择（对齐图二） */}
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <button
            type="button"
            className="flex items-center gap-1 text-xs text-fg-muted hover:text-fg"
            onClick={() => setShowExamples((prev) => !prev)}
          >
            {showExamples ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            插件安装引导和示例
          </button>
          <label className="flex items-center gap-1.5 text-xs text-fg-muted">
            <span>安装源</span>
            <select
              className="oc-field px-2 py-1 text-xs"
              value={registry}
              onChange={(e) => setRegistry(e.target.value)}
            >
              {REGISTRY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {showExamples && (
          <div className="mt-2 flex flex-wrap gap-1.5 rounded-lg bg-subtle p-2.5">
            {INSTALL_EXAMPLES.map((ex) => (
              <button
                key={ex.label}
                type="button"
                className="oc-button oc-button--compact px-2 py-1 text-[11px]"
                onClick={() => setInput(ex.value)}
              >
                <span className="font-medium text-fg">{ex.label}：</span>
                <span className="font-code">{ex.value}</span>
              </button>
            ))}
          </div>
        )}

        {/* 自动识别出的可点击安装选项列表 */}
        {(candidates.length > 0 || hint) && (
          <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
            {candidates.length > 0 && (
              <div className="space-y-1.5">
                {candidates.map((candidate) => {
                  const isSelected = selectedCandidate?.id === candidate.id;
                  const isInstalling = installingId === candidate.id;
                  return (
                    <div
                      key={candidate.id}
                      role="button"
                      aria-pressed={isSelected}
                      tabIndex={0}
                      onClick={() => setSelectedId(candidate.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedId(candidate.id);
                        }
                      }}
                      className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 transition-colors ${
                        isSelected
                          ? "bg-active text-fg"
                          : "bg-subtle/50 hover:bg-hover"
                      }`}
                    >
                      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-active">
                        {candidateIcon(candidate.sourceType)}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-fg">{candidate.name}</span>
                          <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 font-code text-[10px] text-fg-muted">
                            {candidate.version}
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                              candidate.exactMatch ? "bg-green-bg text-green" : "bg-active text-fg-faint"
                            }`}
                          >
                            {candidate.sourceLabel}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-fg-muted">{candidate.description}</p>
                      </div>
                      <button
                        type="button"
                        disabled={Boolean(installingId)}
                        onClick={(e) => {
                          e.stopPropagation();
                          void installCandidate(candidate);
                        }}
                        className="shrink-0 rounded-lg bg-accent px-2.5 py-1 text-[11.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-40"
                      >
                        {isInstalling ? <Loader2 size={12} className="animate-spin" /> : "安装"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {hint && candidates.length === 0 && (
              <p className="rounded-lg bg-subtle px-3 py-2.5 text-xs text-fg-muted">{hint}</p>
            )}
          </div>
        )}

        {error && (
          <div className="mt-2.5 rounded-xl border border-red/30 bg-red/10 px-3 py-2 text-xs text-red">{error}</div>
        )}

        {/* 安全提示框（对齐图二） */}
        <div className="mt-3 rounded-xl border border-amber-border bg-amber-bg px-3 py-2.5 text-[11.5px] leading-relaxed text-amber">
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <div>
              <p className="m-0 font-medium">
                请核对来源、版本和运行入口。插件启用时需要确认所声明的权限。
              </p>
              <p className="m-0 mt-1 opacity-85">
                npm 安装不运行安装脚本。可在插件列表中撤权、停用或卸载。
              </p>
            </div>
          </div>
        </div>

        {selectedCandidate?.sourceType === "npm" ?
          <NpmInstallForm key={queryKey + selectedCandidate.id}
            preset={{ name: selectedCandidate.packageName ?? selectedCandidate.name,
              version: selectedCandidate.version, registry: selectedCandidate.registry ?? registry, mcpArgs: selectedCandidate.mcpArgs }}
            busy={Boolean(installingId) || resolving}
            request={(method, params) => daemonRpc.request(method, params)}
            installed={(_, label) => onInstalled(label)}
            run={async action => {
              if (installingId || resolving || resolvedKey !== queryKey) return;
              setInstallingId(selectedCandidate.id);
              setError(null);
              try { await action(); }
              catch (err) { setError(err instanceof Error ? err.message : String(err)); }
              finally { setInstallingId(null); }
            }} /> :
        <button
          type="button"
          disabled={!selectedCandidate || Boolean(installingId) || resolving}
          onClick={() => selectedCandidate && void installCandidate(selectedCandidate)}
          className="oc-button oc-button--primary mt-3.5 w-full py-2.5 text-[13px]"
        >
          {installingId ? (
            <>
              <Loader2 size={14} className="animate-spin" />
              正在安装…
            </>
          ) : selectedCandidate ? (
            `安装 ${selectedCandidate.name}`
          ) : (
            "安装"
          )}
        </button>}
      </div>
    </div>
  );
}
