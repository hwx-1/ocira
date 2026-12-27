import { TeamDialog } from "./TeamNavigation";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import type { BotMcpServerConfig } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { openSettings } from "./settings/settings-open-event";

const warnings: Record<string, [string, string]> = {
  "read-only": ["当前为只读模式，无法连接 MCP。", "Read-only mode blocks MCP connections."],
  never: ["「从不询问」会拒绝 MCP 请求。请在设置中选择「全部询问」或「按风险」。", "Never ask blocks MCP. Choose Always ask or By risk in Settings."],
  offline: ["当前网络策略禁止连接 MCP。", "The current network policy blocks MCP."],
  expert: ["当前专家的工具权限不包含 MCP。", "This expert does not have MCP access."],
  model: ["对话模型不支持平台工具，请选择支持工具调用的模型。", "Choose a chat model that supports tool calls."]
};

interface McpStatus {
  servers: BotMcpServerConfig[];
  blocker?: string;
  readOnly?: boolean;
  shared?: string[];
}

const remote = "npx -y mcp-remote@0.1.38 https://mcp.figma.com/mcp";
const desktop = "http://127.0.0.1:3845/mcp";
const field = "oc-field w-full px-3 py-2 text-[13px] text-fg";
const action = "oc-button shrink-0 disabled:opacity-50";

export function BotMcpSettings({ bot }: { bot: { id: string; updatedAt: number } }) {
  const en = useI18n().lang === "en";
  const [config, setConfig] = useState<McpStatus>({ servers: [] });
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ summary: string; tools: string[] }>();
  const [busy, setBusy] = useState("");
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [target, setTarget] = useState("");
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++request.current;
    try {
      const data = await daemonRpc.request<McpStatus>("bot.mcp.list", { botId: bot.id });
      if (version === request.current) setConfig(data);
    } catch (err) {
      if (version === request.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [bot.id]);

  useEffect(() => {
    void refresh();
    return daemonRpc.onEvent(ev => {
      if (ev.type === "pluginV2.changed" && ev.phase === "scan-progress") return;
      if (ev.type === "permissions.changed" || ev.type === "pluginV2.changed" || ev.type === "models.updated") void refresh();
    });
  }, [refresh, bot.updatedAt]);

  const run = async (key: string, operation: () => Promise<void>) => {
    setBusy(key);
    setResult(undefined);
    setError("");
    try { await operation(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(""); }
  };
  const save = async () => {
    // A JSON argv array supports spaces in executable paths without invoking a shell.
    const parts = transport === "stdio" && target.trimStart().startsWith("[")
      ? JSON.parse(target) as unknown : target.trim().split(/\s+/);
    if (!Array.isArray(parts) || !parts.length || parts.some(v => typeof v !== "string")) {
      throw new Error(en ? "Enter a command or an array of strings." : "请填写命令或字符串数组。");
    }
    await daemonRpc.request("bot.mcp.save", {
      botId: bot.id, name: name.trim(), transport,
      ...(transport === "http" ? { url: target.trim() } : { command: parts[0], args: parts.slice(1) })
    });
    setName("");
    setTarget("");
    setAdding(false);
    await refresh();
  };

  const inspect = async (server: BotMcpServerConfig) => {
    const found = await daemonRpc.request<{ count: number; tools: string[] }>("bot.mcp.inspect", { botId: bot.id, id: server.id });
    const figma = server.args?.includes("https://mcp.figma.com/mcp") || server.url === desktop || server.url === "https://mcp.figma.com/mcp";
    const write = !figma ? "" : found.tools.includes("use_figma")
      ? (en ? " · use_figma available. File edit access is still required." : " · 已发现 use_figma，写入还需文件编辑权限。")
      : (en ? " · No use_figma tool. Check client support and permissions." : " · 未发现 use_figma，无法直接写入画布。请检查客户端支持和权限。");
    setResult({ summary: server.name + (en ? " · Tools found " : " · 发现工具数 ") + found.count + write, tools: found.tools });
  };
  const block = config.blocker;
  return (
    <section className="space-y-4 text-[13px] leading-relaxed text-fg-muted">
      <div className="flex items-center justify-between">
        <h4 className="m-0 text-xl font-semibold text-fg">{en ? "MCP tools" : "MCP 工具"}</h4>
        <button type="button" className="oc-button oc-button--primary" onClick={() => { setAdding(true); setError(""); }}>
          <Plus size={14} />{en ? "Add server" : "添加服务"}
        </button>
      </div>
      <p className="m-0">{en ? "Desktop chats and tasks discover tools from the role and request. Review each connection and call."
        : "桌面对话和任务会按职责和需求查找工具。专属服务连接和工具调用需确认。仅填写职责不会安装服务。"}</p>
      {config.readOnly && !block && <div>{en ? "This role can discover only read-only tools." : "当前角色只可发现声明为只读的工具。"}</div>}
      {!!config.shared?.length && <div className="break-all">{en ? "Plugin services · " : "插件服务 · "}{config.shared.join("、")}</div>}
      {block && <div className="rounded-lg bg-amber-bg p-2 text-fg">
        {warnings[block]?.[en ? 1 : 0]}
        {["never", "read-only", "offline"].includes(block) &&
          <button type="button" className={action} onClick={() => openSettings("configuration")}>{en ? "Open settings" : "打开设置"}</button>}
      </div>}
      {adding && <TeamDialog title={en ? "Add MCP server" : "添加 MCP 服务"} onClose={() => { if (!busy) setAdding(false); }}>
        <div className="grid gap-4 text-[13px]">
        {error && <div className="break-all text-red" role="alert">{error}</div>}
        <div className="flex flex-wrap gap-1">
          <button type="button" className={action} onClick={() => { setName("Figma"); setTransport("stdio"); setTarget(remote); }}>
            {en ? "Figma remote (OAuth)" : "Figma 远程（OAuth）"}
          </button>
          <button type="button" className={action} onClick={() => { setName("Figma Desktop"); setTransport("http"); setTarget(desktop); }}>
            {en ? "Figma desktop" : "Figma 桌面端"}
          </button>
        </div>
        <label className="grid gap-1.5">{en ? "Service name" : "服务名称"}<input className={field} value={name} onChange={e => setName(e.target.value)} placeholder={en ? "Service name" : "服务名称"} /></label>
        <div className="team-segments">
          {(["stdio", "http"] as const).map(kind => <button type="button" key={kind} aria-pressed={kind === transport}
            className={"flex-1 rounded py-1 font-code " + (kind === transport ? "bg-active text-fg" : "hover:bg-hover")}
            onClick={() => { if (kind !== transport) { setTransport(kind); setTarget(""); } }}>{kind}</button>)}
        </div>
        <label className="grid gap-1.5">{transport === "http" ? "URL" : en ? "Command and arguments" : "命令与参数"}<textarea rows={2} className={field + " resize-y font-code"} value={target} onChange={e => setTarget(e.target.value)}
          placeholder={transport === "http" ? "https://mcp.example.com/mcp" : 'npx -y …'} /></label>
        <div>{target === remote
          ? (en ? "After approval, npx downloads and runs the third-party mcp-remote bridge. Sign in via browser and test for canvas access."
            : "确认连接后，npx 会下载并运行第三方 mcp-remote 桥接程序，首次使用需在浏览器登录。请点击「测试」检查是否提供画布写入工具。")
          : transport === "http"
            ? (en ? "Use Streamable HTTP. Figma desktop cannot write to the canvas." : "使用 Streamable HTTP 地址。Figma 桌面服务不支持写入画布。")
            : (en ? "For paths with spaces, enter a JSON array of command and arguments." : "路径含空格时，请用 JSON 数组填写命令和参数。")}</div>
        <div className="flex justify-end gap-1">
          <button type="button" className={action} disabled={!!busy} onClick={() => setAdding(false)}>{en ? "Cancel" : "取消"}</button>
          <button type="button" className="oc-button oc-button--primary" disabled={!name.trim() || !target.trim() || !!busy}
            onClick={() => void run("save", save)}>{en ? "Save" : "保存"}</button>
        </div>
        </div>
      </TeamDialog>}
      {!config.servers.length && !adding && <div>{en ? "No dedicated servers configured." : "尚未配置专属服务。"}</div>}
      {config.servers.map(srv => <div key={srv.id} className="flex items-center gap-2 border-t border-line-strong py-4">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-fg">{srv.name} · {srv.transport}</div>
          <div className="truncate font-code text-xs">{srv.url || [srv.command, ...srv.args ?? []].join(" ")}</div>
        </div>
        <button type="button" className={action} disabled={!!busy || !srv.enabled || !!block && block !== "model"}
          onClick={() => void run(srv.id, () => inspect(srv))}>
          {busy === srv.id ? <Loader2 size={13} className="animate-spin" /> : en ? "Test" : "测试"}
        </button>
        <button type="button" className={action + " hover:text-red"} disabled={!!busy} aria-label={(en ? "Remove " : "删除 ") + srv.name}
          onClick={() => void run("delete", async () => {
            await daemonRpc.request("bot.mcp.delete", { botId: bot.id, id: srv.id });
            await refresh();
          })}><Trash2 size={12} /></button>
      </div>)}
      {!adding && error && <div className="break-all text-red" role="alert">{error}</div>}
      {result && <div className="break-all text-fg">
        <div role="status">{result.summary}</div>
        {!!result.tools.length && <details>
          <summary className="cursor-pointer text-accent">{en ? "Available tools" : "可用工具"}</summary>
          <div className="max-h-32 overflow-auto whitespace-pre-wrap font-code text-fg-muted">{result.tools.join("\n")}</div>
        </details>}
      </div>}
    </section>
  );
}
