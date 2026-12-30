import { mcpIssue, mcpTargetLabel } from "./mcp-present";
import React from "react";
import { createPortal } from "react-dom";
import { BookOpen, Bot, Braces, Box, ChevronRight, Code2, Cpu, Database, Globe,
  Layers, LayoutGrid, MessageSquare, Puzzle, ScanLine, Shield, ShieldCheck,
  Sparkles, Terminal, Workflow, X } from "lucide-react";
import { useDialogFocus } from "../../../lib/dialog-focus";
import { useI18n } from "../../../lib/i18n";
import { McpBrandIcon } from "../../McpIcon";
import { Switch } from "../primitives";
import { categories, matchesCategory, type Category, type ExtensionStatus, type Extension } from "./plugin-catalog";

export const BUILTIN_META: Record<string, { title: string; desc: string; icon: React.ReactNode }> = {
  "builtin:agent-loop": {
    title: "Agent 循环",
    desc: "控制 Agent 派发工具调用与多轮推理循环。",
    icon: <Sparkles size={21} className="text-sky-600" />
  },
  "builtin:tools": {
    title: "工具与终端",
    desc: "文件系统、Git、终端与动态插件工具注册表。",
    icon: <Terminal size={21} className="text-emerald-600" />
  },
  "builtin:dag": {
    title: "子智能体与 DAG",
    desc: "多专家任务编排、依赖图与并行工作树调度。",
    icon: <Bot size={21} className="text-violet-600" />
  },
  "builtin:models": {
    title: "模型池网关",
    desc: "多通道模型路由、自动降级与第三方 Provider 接入。",
    icon: <Cpu size={21} className="text-amber-600" />
  },
  "builtin:skills": {
    title: "技能索引",
    desc: "按需加载 SKILL.md 与固定上下文预算控制。",
    icon: <Layers size={21} className="text-cyan-600" />
  },
  "builtin:sandbox": {
    title: "沙箱策略",
    desc: "工作区路径边界校验与子进程权限隔离。",
    icon: <Shield size={21} className="text-orange-600" />
  },
  "builtin:approvals": {
    title: "审批守卫",
    desc: "高风险操作人工审批与电脑操控红线保护。",
    icon: <ShieldCheck size={21} className="text-rose-600" />
  },
  "builtin:storage": {
    title: "存储引擎",
    desc: "SQLite 会话、任务、记忆与插件登记持久化。",
    icon: <Database size={21} className="text-blue-600" />
  },
  "builtin:sessions": {
    title: "会话管理",
    desc: "多轮对话历史与上下文恢复。",
    icon: <MessageSquare size={21} className="text-indigo-600" />
  },
  "builtin:scheduler": {
    title: "队列调度",
    desc: "并发任务槽位管理与自动排队推进。",
    icon: <Workflow size={21} className="text-teal-600" />
  },
  "builtin:transport": {
    title: "传输与远控",
    desc: "本地 WebSocket 与远控 E2EE 事件广播。",
    icon: <Globe size={21} className="text-pink-600" />
  },
  "builtin:ui": {
    title: "插件面板桥接",
    desc: "桌面插件中心与沙箱 iframe 面板通信。",
    icon: <LayoutGrid size={21} className="text-lime-600" />
  }
};


const statuses: Record<ExtensionStatus, [string, string, string]> = {
  error: ["异常", "Failed", "error"],
  connecting: ["连接中…", "Connecting…", "pending"],
  disconnected: ["未连接", "Not connected", "dim"],
  "awaiting-approval": ["待授权", "Auth required", "pending"],
  untrusted: ["待信任", "Trust required", "pending"],
  review: ["需检查", "Review", "pending"],
  incompatible: ["不兼容", "Incompatible", "error"],
  disabled: ["已停用", "Disabled", "dim"],
  enabled: ["已启用", "Enabled", "ready"],
  running: ["运行中", "Running", "running"],
  installed: ["已安装", "Installed", "ready"],
  discovered: ["已发现", "Discovered", "dim"],
  uninstalled: ["已卸载", "Uninstalled", "dim"],
  local: ["本地", "Local", "dim"],
  inactive: ["未运行", "Idle", "dim"]
};
const kindNames: Record<string, [string, string]> = {
  "mcp-server": ["MCP", "MCP"], skill: ["Skills", "Skills"], "expert-pack": ["专家包", "Expert pack"],
  "model-provider": ["模型提供商", "Provider"], "ui-panel": ["面板", "Panel"], "kernel-extension": ["内核", "Kernel"],
  "dsh-plugin": ["DSH", "DSH"], tool: ["工具", "Tool"], builtin: ["内置", "Built-in"]
};

export function PluginState({ status, title }: { status: ExtensionStatus; title?: string }) {
  const { lang } = useI18n();
  const [zh, en, tone] = statuses[status] ?? statuses.inactive;
  return <span className="oc-extension-status" data-tone={tone} title={title}>{lang === "en" ? en : zh}</span>;
}

export function ExtensionIcon({ item }: { item: Extension }) {
  const id = item.name.toLowerCase();
  if (item.type === "builtin") return <span aria-hidden className="oc-extension-icon" data-tone="neutral">
    {BUILTIN_META[item.record.name]?.icon ?? <Box size={21} />}
  </span>;
  if (item.type === "user-mcp") {
    return (
      <McpBrandIcon
        brand={item.preset?.brand}
        id={item.preset?.id}
        name={item.record.name}
        url={item.record.url}
        args={item.record.args}
        size={42}
      />
    );
  }
  if (item.categories.includes("mcp") || /figma/.test(id)) {
    const meta = item.type === "plugin" ? (item.record.manifest.metadata ?? {}) as Record<string, unknown> : {};
    return (
      <McpBrandIcon
        name={item.name}
        url={typeof meta.url === "string" ? meta.url : undefined}
        args={Array.isArray(meta.args) ? meta.args.map(String) : undefined}
        packageName={item.type === "plugin" ? item.record.source.packageName : undefined}
        size={42}
      />
    );
  }
  const [Icon, tone] = /markdown|文档|docs/.test(id) ? [BookOpen, "amber"] as const
    : /playwright|browser|浏览器/.test(id) ? [Globe, "green"] as const
    : /审查|review/.test(id) ? [ScanLine, "blue"] as const
    : /code|前端|开发/.test(id) ? [Code2, "blue"] as const
    : item.categories.includes("skill") ? [Braces, "purple"] as const
    : item.categories.includes("provider") ? [Cpu, "neutral"] as const
    : item.kind.includes("expert-pack") ? [Bot, "amber"] as const
    : item.categories.includes("runtime") ? [Terminal, "blue"] as const
    : [Puzzle, "neutral"] as const;
  return <span aria-hidden className="oc-extension-icon" data-tone={tone}><Icon size={21} strokeWidth={1.7} /></span>;
}

export function canToggleExtension(item: Extension) {
  return item.type === "legacy" || item.type === "user-mcp" || (item.type === "plugin" && (item.enabled ||
    (item.record.compatibility.status !== "incompatible" && (item.record.trusted || !item.record.projectPath))));
}

export function PluginCategories({ rows, selected, onSelect }: {
  rows: Extension[]; selected: Category; onSelect: (id: Category) => void;
}) {
  const { lang } = useI18n();
  const en = lang === "en";
  const names: Record<Category, string> = { all: en ? "All" : "全部", skill: "Skills", mcp: "MCP",
    provider: en ? "Providers" : "模型提供商", runtime: en ? "Runtimes" : "运行时", builtin: en ? "Built-in" : "内置",
    attention: en ? "Needs attention" : "待处理" };
  return <div className="oc-extension-filter" role="group" aria-label={en ? "Plugin category" : "插件分类"}>
    {categories.map(category => {
      const count = rows.filter(item => matchesCategory(item, category)).length;
      return <button key={category} type="button" data-category={category} aria-pressed={selected === category}
        data-attention={category === "attention" && count > 0} onClick={() => onSelect(category)}>
        {names[category]}{count > 0 && <span>{count}</span>}
      </button>;
    })}
  </div>;
}

export function PluginShelf({ rows, busy, onToggle, onOpen }: {
  rows: Extension[]; busy: boolean; onToggle: (item: Extension, enabled: boolean) => void;
  onOpen: (item: Extension) => void;
}) {
  const { lang } = useI18n();
  const en = lang === "en";
  return <ul className="oc-extension-grid">
    {rows.map(item => {
      const types = item.kind.split(" · ").map(k => kindNames[k]?.[en ? 1 : 0] ?? k).join(" · ");
      const source = item.type === "skill" ? item.record.sourceLabel : item.type === "plugin"
        ? item.record.source.root ?? item.record.source.packageName
        : item.type === "user-mcp"
          ? mcpTargetLabel(item.record)
          : "";
      const runtimeError = item.type === "user-mcp" ? (item.runtime?.lastError ? mcpIssue(item.runtime.lastError, en, item.record).title : undefined)
        : item.type === "plugin" ? item.record.runtimeState?.lastError : undefined;
      const toolBadge = item.type === "user-mcp" && item.runtime?.state === "connected" && item.runtime.toolCount != null
        ? (en ? `${item.runtime.toolCount} tools` : `${item.runtime.toolCount} 个工具`)
        : null;
      return <li key={item.id} data-extension={item.id}>
        <button type="button" className="oc-extension-open" onClick={() => onOpen(item)}
          title={[item.name, item.description, runtimeError, source].filter(Boolean).join("\n")}>
          <ExtensionIcon item={item} />
          <span className="oc-extension-copy">
            <strong>{item.name}</strong>
            <span>{item.description || source || item.record.name}</span>
            <span className="oc-extension-meta"><span>{types}</span>
              <PluginState status={item.status} title={runtimeError} />
              {toolBadge && <span>{toolBadge}</span>}
              {item.type === "skill" && <span>{source}</span>}
            </span>
          </span>
          {item.enabled == null && <ChevronRight className="oc-extension-forward" size={15} />}
        </button>
        {item.enabled != null && <Switch label={item.name} checked={item.status === "connecting" || item.enabled}
          disabled={busy || item.status === "connecting" || !canToggleExtension(item)}
          onChange={enabled => onToggle(item, enabled)} />}
      </li>;
    })}
  </ul>;
}

export function ExtensionDialog({ name, item, icon, subtitle, children, onClose, locked, id }: {
  name: string; item?: Extension; icon?: React.ReactNode; subtitle?: string; children: React.ReactNode; onClose: () => void; locked: boolean; id?: string;
}) {
  const { t } = useI18n();
  const close = () => { if (!locked) onClose(); };
  const ref = useDialogFocus({ onClose: close, initialFocus: "[data-extension-heading]" });
  return createPortal(<div className="oc-dialog-backdrop oc-extension-backdrop"
    onMouseDown={e => { if (e.target === e.currentTarget) close(); }}
    onClick={e => e.stopPropagation()}>
    <div ref={ref} id={id} role="dialog" aria-modal="true" aria-label={name} className="oc-dialog-surface oc-extension-detail">
      <header>
        {icon ?? (item && <ExtensionIcon item={item} />)}
        {subtitle ? <div className="oc-extension-title"><h3 data-extension-heading tabIndex={-1}>{name}</h3><p>{subtitle}</p></div>
          : <h3 data-extension-heading tabIndex={-1}>{name}</h3>}
        <button type="button" className="oc-button oc-button--icon" disabled={locked} aria-label={t("common.close")} onClick={close}>
          <X size={17} />
        </button>
      </header>
      <div className="oc-extension-content">{children}</div>
    </div>
  </div>, document.body);
}
