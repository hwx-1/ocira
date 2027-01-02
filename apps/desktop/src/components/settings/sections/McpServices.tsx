import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, CircleAlert, ClipboardPaste, ListFilter, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { figmaConnectionKind, type MainstreamMcpEntry, type McpPersistentGrantView } from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { McpBrandIcon } from "../../McpIcon";
import { Button, Select, Switch } from "../primitives";
import { openSettings } from "../settings-open-event";
import { canToggleExtension, ExtensionIcon, PluginState } from "./PluginShelf";
import type { Extension } from "./plugin-catalog";
import type { PluginRpcRequest } from "./plugin-actions";
import { filterMainstreamMcp, MCP_CATEGORY_LABELS, type McpMarketFilter } from "./McpMarket";
import { mcpBlockerAction, mcpIssue } from "./mcp-present";
import { ExternalMcpImportSection, OfficialMcpRegistrySearch, SmartMcpImportBox } from "./SmartMcpImport";

const curated: Record<string, string> = {
  github: "查找代码、管理议题与合并请求", linear: "查看项目进度，创建和更新任务",
  notion: "搜索工作区，读取页面与数据库", slack: "检索频道消息，跟进团队讨论",
  supabase: "查询数据库表，管理项目和迁移", feishu: "搜索云文档、表格和会话消息",
  context7: "检索最新的框架和 SDK 文档", cloudflare: "管理 Workers、D1 和 R2 存储"
};
const priority = Object.keys(curated);
const rank = (entry: MainstreamMcpEntry) => priority.includes(entry.id) ? priority.indexOf(entry.id) : priority.length;
const pageSize = 8;

export function McpPolicyNotice({ blocker, navigate }: {
  blocker: string; navigate?: (section: string, tab: string) => void;
}) {
  const en = useI18n().lang === "en";
  const info = mcpBlockerAction(blocker, en);
  return <div role="status" className="mcp-policy">
    <span><ShieldAlert size={19}/></span>
    <div><strong>{en ? "MCP connections paused" : "MCP 连接已暂停"}</strong><p>{info.description}</p></div>
    <Button onClick={() => navigate ? navigate(info.route, info.tab) : openSettings(info.route)}>{info.action}<ChevronRight size={14}/></Button>
  </div>;
}

export function McpServices({ rows, query, configured, connecting, busy, blocked, supportRepair, request, onImported, onOpen, onConnect,
  onInspect, onToggle, onRepair }: {
  rows: Extension[]; query: string; configured: ReadonlySet<string>; connecting: ReadonlySet<string>;
  busy: boolean; blocked: boolean; supportRepair: boolean;
  request?: PluginRpcRequest; onImported?: () => void;
  onOpen: (row: Extension) => void; onConnect: (preset: MainstreamMcpEntry) => void;
  onInspect: (preset: MainstreamMcpEntry) => void; onToggle: (row: Extension, enabled: boolean) => void;
  onRepair: (row: Extract<Extension, { type: "user-mcp" }>) => void;
}) {
  const en = useI18n().lang === "en";
  const [category, setCategory] = useState<McpMarketFilter>("all");
  const [page, setPage] = useState({ query, index: 0 });
  const [importOpen, setImportOpen] = useState(false);
  const [grantsOpen, setGrantsOpen] = useState(false);
  const [grants, setGrants] = useState<McpPersistentGrantView[]>([]);
  const [grantsBusy, setGrantsBusy] = useState(false);

  const loadGrants = useCallback(async () => {
    if (!request) return;
    setGrantsBusy(true);
    try {
      const res = (await request("mcp.grants.list", {})) as { grants?: McpPersistentGrantView[] } | undefined;
      setGrants(Array.isArray(res?.grants) ? res.grants : []);
    } catch {
      setGrants([]);
    } finally {
      setGrantsBusy(false);
    }
  }, [request]);

  useEffect(() => {
    if (grantsOpen && request) void loadGrants();
  }, [grantsOpen, request, loadGrants]);

  const revokeGrant = async (params: { id?: string; clearAll?: boolean }) => {
    if (!request) return;
    setGrantsBusy(true);
    try {
      await request("mcp.grants.revoke", params);
      await loadGrants();
    } finally {
      setGrantsBusy(false);
    }
  };
  const services = useMemo(() => {
    const available = filterMainstreamMcp(query, category).filter(entry => !configured.has(entry.id));
    return !query.trim() && category === "all" ? available.sort((a, b) => rank(a) - rank(b)) : available;
  }, [query, category, configured]);
  const start = Math.min(page.query === query ? page.index : 0, Math.max(0, Math.ceil(services.length / pageSize) - 1)) * pageSize;
  const end = Math.min(start + pageSize, services.length);
  const ordered = [...rows].sort((a, b) => Number(b.status === "error") - Number(a.status === "error"));
  return <div className="mcp-services">
    <header>
      <h3>{en ? "Configured" : "已配置"}<small>{rows.length}</small></h3>
      {request && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button disabled={busy} onClick={() => setGrantsOpen((v) => !v)}>
            <ShieldCheck size={14} />
            {grantsOpen ? (en ? "Hide grants" : "收起持久授权") : (en ? "Persistent Grants" : "持久授权规则")}
          </Button>
          <Button disabled={busy} onClick={() => setImportOpen((v) => !v)}>
            <ClipboardPaste size={14} />
            {importOpen
              ? (en ? "Hide import" : "收起导入")
              : (en ? "Smart Paste / Sync Editors" : "智能粘贴 / 同步外部编辑器")}
          </Button>
        </div>
      )}
    </header>
    {grantsOpen && request && (
      <div className="mb-4 rounded-xl bg-subtle/70 p-3 text-xs" data-mcp-grants-panel>
        <div className="mb-2 flex items-center justify-between gap-2">
          <strong className="text-fg">{en ? "Persistent MCP tool grants" : "持久 MCP 授权规则"}</strong>
          {grants.length > 0 && (
            <Button disabled={grantsBusy} onClick={() => void revokeGrant({ clearAll: true })}>
              <Trash2 size={12} />
              {en ? "Revoke all" : "清空全部"}
            </Button>
          )}
        </div>
        {grantsBusy && !grants.length ? (
          <p className="m-0 text-fg-muted">{en ? "Loading…" : "正在加载…"}</p>
        ) : grants.length === 0 ? (
          <p className="m-0 text-fg-muted">
            {en ? "No persistent MCP grants saved. Choose “Always allow” on an MCP approval card to add one."
              : "暂无持久授权规则。在 MCP 审批卡片中选择「始终允许」后将在此统一管理与撤销。"}
          </p>
        ) : (
          <ul className="m-0 grid list-none gap-1.5 p-0">
            {grants.map((g) => (
              <li key={g.id} className="flex items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-1.5">
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-fg">{g.serverName}</span>
                  <span className="mx-1.5 text-fg-muted">·</span>
                  <span className="text-fg-muted">
                    {g.scopeKind === "server-readonly"
                      ? (en ? "All read-only tools" : "该服务全部只读工具")
                      : (en ? `Tool: ${g.toolName}` : `工具：${g.toolName}`)}
                  </span>
                </div>
                <Button disabled={grantsBusy} onClick={() => void revokeGrant({ id: g.id })}>
                  {en ? "Revoke" : "撤销"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    )}
    {importOpen && request && (
      <div className="mb-4 space-y-3">
        <SmartMcpImportBox request={request} busy={busy} onImported={() => onImported?.()} />
        <ExternalMcpImportSection request={request} busy={busy} onImported={() => onImported?.()} />
        <OfficialMcpRegistrySearch request={request} busy={busy} onImported={() => onImported?.()} />
      </div>
    )}
    {ordered.length > 0 ? <ul className="mcp-configured">
      {ordered.map(row => {
        const server = row.type === "user-mcp" ? row : undefined;
        const kind = server && figmaConnectionKind(server.record);
        const isConnecting = row.status === "connecting" || (server && connecting.has(server.preset?.id ?? server.record.id));
        const problem = row.status === "error" && server && !isConnecting ? mcpIssue(server.runtime?.lastError, en, server.record) : null;
        const needsAction = problem || row.status === "awaiting-approval";
        const showRepair = kind && supportRepair && row.enabled;
        const action = problem ? en ? "Repair connection" : "修复连接"
          : needsAction ? en ? "Authorize" : "去授权" : en ? "Manage" : "管理连接";
        const info = isConnecting ? en ? "Testing connection…" : "正在测试连接…"
          : problem ? problem.hint
          : kind === "figma-desktop" ? en ? "Figma Desktop · Read only" : "Figma 桌面端 · 只读"
          : kind === "figma-remote" ? (server?.runtime?.tools?.includes("use_figma")
            ? en ? "Remote · use_figma available" : "远程连接 · 支持 use_figma 写入画布"
            : en ? "Figma remote server" : "Figma 远程服务")
          : server?.record.description === "MCP server from config.toml" && !en ? "从 config.toml 导入的本地服务" : row.description;
        return <li key={row.id} data-extension={row.id}>
          <button className="mcp-service-info" type="button" onClick={() => onOpen(row)} aria-label={row.name}>
            <ExtensionIcon item={row}/>
            <span><span className="mcp-service-name"><strong>{row.name}</strong>
              {blocked && row.enabled ? <span className="mcp-paused">{en ? "Paused" : "已暂停"}</span>
                : problem ? <span className="mcp-issue"><CircleAlert size={14}/>{problem.title}</span>
                : <PluginState status={isConnecting ? "connecting" : row.status}/>}</span>
              <small>{info}</small>
            </span>
          </button>
          {(needsAction || showRepair) && !blocked && !isConnecting &&
            <Button disabled={busy} onClick={() => showRepair && server ? onRepair(server) : onOpen(row)}>{action}</Button>}
          {row.enabled != null && <Switch label={row.name} checked={row.enabled}
            disabled={busy || isConnecting || !canToggleExtension(row) || (blocked && !row.enabled)}
            onChange={next => onToggle(row, next)}/>}
        </li>;
      })}
    </ul> : <p className="mcp-empty">{busy ? en ? "Loading…" : "正在读取…"
      : query ? en ? "No configured services match." : "没有匹配的已配置服务。" : en ? "No services configured." : "还没有配置服务。"}</p>}
    <header>
      <h3>{en ? "Discover MCP services" : "发现 MCP 服务"}<small>{services.length}</small></h3>
      <div className="mcp-filter"><ListFilter size={16}/>
        <Select value={category} label={en ? "Service category" : "服务分类"}
          options={Object.entries(MCP_CATEGORY_LABELS).map(([key, names]) =>
            [key, key === "all" ? en ? "All categories" : "全部分类" : names[en ? 1 : 0]])}
          onChange={id => { setCategory(id as McpMarketFilter); setPage({ query, index: 0 }); }}/>
      </div>
    </header>
    {services.length > 0 ? <>
      <ul className="mcp-discover">
        {services.slice(start, end).map(preset => {
          const progress = connecting.has(preset.id);
          const name = en ? preset.name : preset.nameZh;
          const description = en ? preset.description : curated[preset.id] ?? preset.descriptionZh;
          return <li key={preset.id} data-preset={preset.id}>
            <button className="mcp-service-info" type="button" onClick={() => onInspect(preset)} aria-label={name} title={description}>
              <McpBrandIcon brand={preset.brand} size={44} name={name}/>
              <span><strong>{name}</strong><small>{description}</small></span>
            </button>
            <Button disabled={blocked || busy || progress} busy={progress} ariaLabel={(en ? "Connect " : "连接 ") + name}
              onClick={() => onConnect(preset)}>{progress ? en ? "Connecting" : "连接中" : en ? "Connect" : "连接"}</Button>
          </li>;
        })}
      </ul>
      <footer className="mcp-pages">
        <span role="status">{en ? (start + 1) + "–" + end + " of " + services.length :
          "显示 " + (start + 1) + "–" + end + " 项，共 " + services.length + " 项"}</span>
        <Button ariaLabel={en ? "Previous page" : "上一页"} disabled={start === 0} onClick={() => setPage({ query, index: start / pageSize - 1 })}><ChevronLeft size={16}/></Button>
        <Button ariaLabel={en ? "Next page" : "下一页"} disabled={end === services.length} onClick={() => setPage({ query, index: start / pageSize + 1 })}><ChevronRight size={16}/></Button>
      </footer>
    </> : <p className="mcp-empty">{en ? "No more matching services." : "没有其他匹配的服务。"}</p>}
  </div>;
}
