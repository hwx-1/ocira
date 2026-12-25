import React, { useEffect, useState } from "react";
import {
  Clock3,
  Cpu,
  FileText,
  Home,
  Link2,
  ListChecks,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  Server,
  Settings,
  Trash2,
  Webhook,
  Wrench
} from "lucide-react";
import {
  botRunBucket,
  botRunBuckets,
  type BotAgentRunner,
  type BotAutomation,
  type BotChatThreadInfo,
  type BotConnectorProvider,
  type BotConnectorView,
  type BotInfo,
  type BotMcpServerConfig,
  type BotRun,
  type RemoteHostInfo
} from "@myagent/protocol-sdk";
import { botBucketLabel, botProgressLabel, botResultLabel, botRunClass } from "../lib/bot-run-status";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { BotAvatar } from "./BotAvatar";

type InspectorTab = "home" | "automations" | "tools" | "files";

export interface BotInspectorProps {
  bot: BotInfo;
  automations: BotAutomation[];
  runs: BotRun[];
  onManage: () => void;
  onRunAutomation?: (automationId: string) => Promise<void> | void;
  onOpenTask: (taskId: string) => void;
  onOpenChatSession?: (sessionId: string) => void;
}

export function BotInspector({
  bot,
  automations,
  runs,
  onManage,
  onRunAutomation,
  onOpenTask,
  onOpenChatSession
}: BotInspectorProps) {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const [tab, setTab] = useState<InspectorTab>("home");
  const [runningAutoId, setRunningAutoId] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<"SOUL.md" | "MEMORY.md">("SOUL.md");
  const [fileContent, setFileContent] = useState<string>("");
  const [loadingFile, setLoadingFile] = useState(false);
  const [mcpServers, setMcpServers] = useState<BotMcpServerConfig[]>([]);
  const [connectors, setConnectors] = useState<BotConnectorView[]>([]);
  const [hosts, setHosts] = useState<RemoteHostInfo[]>([]);
  const [botChats, setBotChats] = useState<BotChatThreadInfo[]>([]);
  const [runnerSaving, setRunnerSaving] = useState(false);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [addingMcp, setAddingMcp] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpTarget, setMcpTarget] = useState("");
  const [addingConn, setAddingConn] = useState(false);
  const [connProvider, setConnProvider] = useState<BotConnectorProvider>("github");
  const [connTarget, setConnTarget] = useState("");
  const [connSecret, setConnSecret] = useState("");
  const [newChatTitle, setNewChatTitle] = useState("");

  const groups = botRunBuckets.map(bucket => ({ bucket, items: runs.filter(r => botRunBucket(r) === bucket) }));
  const active = groups.filter(g => g.bucket !== "history" && g.items.length);
  const recentRuns = groups.find(g => g.bucket === "history")!.items.slice(0, 5);

  const reloadToolsAndChats = async () => {
    setToolsLoading(true);
    setToolsError(null);
    try {
      const [mcpRes, chatsRes, connRes, hostRes] = await Promise.all([
        daemonRpc.request<{ servers: BotMcpServerConfig[] }>("bot.mcp.list", { botId: bot.id }),
        daemonRpc.request<{ chats: BotChatThreadInfo[] }>("bot.chats.list", { botId: bot.id }),
        daemonRpc.request<{ connectors: BotConnectorView[] }>("bot.connectors.list", { botId: bot.id }).catch(() => ({ connectors: [] })),
        daemonRpc.request<{ hosts: RemoteHostInfo[] }>("host.list").catch(() => ({ hosts: [] }))
      ]);
      setMcpServers(mcpRes.servers ?? []);
      setBotChats(chatsRes.chats ?? []);
      setConnectors(connRes.connectors ?? []);
      setHosts(hostRes.hosts ?? []);
    } catch (err) {
      setToolsError(err instanceof Error ? err.message : String(err));
    } finally {
      setToolsLoading(false);
    }
  };

  useEffect(() => {
    if (tab !== "tools") return;
    void reloadToolsAndChats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, bot.id, bot.updatedAt]);

  useEffect(() => {
    if (tab !== "files") return;
    let cancelled = false;
    setLoadingFile(true);
    void daemonRpc
      .request<{ content: string }>("bot.files.get", { botId: bot.id, file: activeFile })
      .then((res) => {
        if (!cancelled) setFileContent(res.content ?? "");
      })
      .catch(() => {
        if (!cancelled) setFileContent("");
      })
      .finally(() => {
        if (!cancelled) setLoadingFile(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, activeFile, bot.id, bot.updatedAt]);

  return (
    <aside className="hidden w-[296px] shrink-0 flex-col bg-sidebar xl:flex">
      {/* 顶部导航标签 */}
      <div className="flex h-[48px] shrink-0 items-center gap-1 px-2.5">
        {(
          [
            { id: "home" as const, icon: Home, label: isEn ? "Home" : "主页" },
            { id: "automations" as const, icon: Clock3, label: isEn ? "Auto" : "自动化" },
            { id: "tools" as const, icon: Wrench, label: isEn ? "Tools" : "工具" },
            { id: "files" as const, icon: FileText, label: isEn ? "Files" : "文件" }
          ]
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12px] transition-colors ${
                active ? "bg-surface font-medium text-fg shadow-[0_1px_2px_rgba(0,0,0,0.06)]" : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <Icon size={13} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* 内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {/* Bot 头部卡片 */}
        <div className="flex items-center gap-2.5 pb-4">
          <BotAvatar avatar={bot.avatar} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13.5px] font-semibold text-fg">{bot.name}</div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-fg-faint">
              <span className={`h-1.5 w-1.5 rounded-full ${bot.enabled ? "bg-green" : "bg-fg-faint"}`} />
              <span>{bot.enabled ? (isEn ? "Ready" : "运行就绪") : (isEn ? "Paused" : "已暂停")}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onManage}
            title={isEn ? "Bot settings" : "Bot 设置与记忆"}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
          >
            <Settings size={14} />
          </button>
        </div>

        {tab === "home" && (
          <div className="space-y-6">
            {/* 当前事项 */}
            {active.length === 0 ? (
              <div className="py-6 text-center">
                <ListChecks size={18} className="mx-auto text-fg-faint" />
                <div className="mt-2 text-[12.5px] font-medium text-fg">
                  {isEn ? "Nothing in progress" : "还没有事项"}
                </div>
                <p className="mt-1 px-2 text-[11.5px] leading-5 text-fg-faint">
                  {isEn
                    ? `When ${bot.name} picks up tasks for you, progress and approvals will appear here.`
                    : `当 ${bot.name} 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么。`}
                </p>
              </div>
            ) : (
              active.map(({ bucket, items }) => <div key={bucket} className="space-y-2">
                <div className="text-[11px] font-medium text-fg-faint">
                  {botBucketLabel(lang, bucket)}
                </div>
                {items.map((run) => (
                  <button
                    key={run.id}
                    type="button"
                    onClick={() => run.taskId && onOpenTask(run.taskId)}
                    className="w-full rounded-xl bg-surface p-2.5 text-left transition-colors hover:bg-hover/60"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px] font-medium text-fg">
                      <span className="truncate">{run.prompt}</span>
                      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${botRunClass(run.status)}`}>
                        {botResultLabel(lang, run)}
                      </span>
                    </div>
                    {run.checkpoint && <div className="mt-1 truncate text-[10.5px] text-fg-muted">{botProgressLabel(lang, run)}</div>}
                    {run.status === "waiting_input" && run.result && <p className="mt-1 line-clamp-2 text-[11px] text-amber">{run.result}</p>}
                  </button>
                ))}
              </div>)
            )}

            {/* 自动化摘要 */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[11.5px] font-medium text-fg-faint">
                  {isEn ? "Automations" : "自动化"}
                </span>
                <button
                  type="button"
                  onClick={onManage}
                  className="text-[11px] text-fg-faint hover:text-fg"
                >
                  {isEn ? "Manage" : "管理"}
                </button>
              </div>
              {automations.length === 0 ? (
                <p className="text-[11.5px] leading-5 text-fg-faint">
                  {isEn
                    ? `Ask ${bot.name} in chat to run tasks on a schedule or when an event happens.`
                    : `在聊天中让 ${bot.name} 按计划运行任务，或在某个事件发生时自动巡检。`}
                </p>
              ) : (
                <div className="space-y-1">
                  {automations.slice(0, 4).map((auto) => (
                    <div
                      key={auto.id}
                      className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-hover/70"
                    >
                      <span className="flex min-w-0 items-center gap-2 text-fg">
                        {auto.triggerType === "webhook" ? (
                          <Webhook size={12} className="shrink-0 text-fg-faint" />
                        ) : (
                          <Clock3 size={12} className="shrink-0 text-fg-faint" />
                        )}
                        <span className="truncate">{auto.name}</span>
                      </span>
                      <span className="shrink-0 text-[10.5px] text-fg-faint">
                        {auto.enabled ? (auto.schedule || (isEn ? "Active" : "已启用")) : (isEn ? "Paused" : "暂停")}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "automations" && (
          <div className="space-y-3">
            {automations.length === 0 ? (
              <div className="py-8 text-center text-xs text-fg-faint">
                <p>{isEn ? "No automations configured yet." : "暂无定时或 Webhook 自动化。"}</p>
                <button
                  type="button"
                  onClick={onManage}
                  className="mt-3 rounded-full bg-surface px-3 py-1 text-[11.5px] text-fg hover:bg-hover"
                >
                  {isEn ? "Configure automations" : "前往配置自动化"}
                </button>
              </div>
            ) : (
              automations.map((auto) => (
                <div key={auto.id} className="rounded-xl bg-surface p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-medium text-fg">{auto.name}</span>
                    {onRunAutomation && auto.enabled && !auto.webhookFilter.gitHubCheck && (
                      <button
                        type="button"
                        disabled={runningAutoId === auto.id}
                        onClick={async () => {
                          setRunningAutoId(auto.id);
                          try {
                            await onRunAutomation(auto.id);
                          } finally {
                            setRunningAutoId(null);
                          }
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded-full bg-subtle px-2 text-[11px] text-fg hover:bg-hover disabled:opacity-50"
                      >
                        {runningAutoId === auto.id ? <Loader2 size={10} className="animate-spin" /> : <Play size={10} />}
                        <span>{isEn ? "Run" : "运行"}</span>
                      </button>
                    )}
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-fg-faint">{auto.prompt}</p>
                  {(auto.precheckCommand || auto.triggerType === "once") && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] text-fg-faint">
                      {auto.triggerType === "once" && (
                        <span className="rounded-full bg-active px-1.5 py-px text-fg-muted">
                          {isEn ? "One-shot reminder" : "一次性提醒"}
                        </span>
                      )}
                      {auto.precheckCommand && (
                        <span className="truncate rounded-full bg-subtle px-1.5 py-px font-code text-fg-muted" title={auto.precheckCommand}>
                          precheck: {auto.precheckCommand}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}

            {recentRuns.length > 0 && (
              <div className="pt-2">
                <div className="mb-1.5 text-[11px] font-medium text-fg-faint">
                  {isEn ? "Recent runs" : "最近运行"}
                </div>
                <div className="space-y-1">
                  {recentRuns.map((run) => (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => run.taskId && onOpenTask(run.taskId)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg"
                    >
                      <span className="truncate">{run.prompt}</span>
                      <span className="shrink-0 text-[10px] text-fg-faint">{botResultLabel(lang, run)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "tools" && (
          <div className="space-y-4">
            {toolsError && (
              <div className="rounded-lg bg-red-bg px-2.5 py-1.5 text-[11px] text-red">{toolsError}</div>
            )}

            {/* 1. BYOS 异构 CLI 执行器切换（支持内置模型池 / Codex / Claude Code / Gemini / Kimi） */}
            <section className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-fg-faint">
                <Cpu size={11} />
                <span>{isEn ? "Execution Runtime (BYOS)" : "执行引擎（BYOS 异构混编）"}</span>
              </div>
              <select
                aria-label="选择 Bot 执行引擎"
                disabled={runnerSaving}
                value={bot.agentRunner ?? "builtin"}
                onChange={async (e) => {
                  const nextRunner = e.target.value as BotAgentRunner;
                  setRunnerSaving(true);
                  setToolsError(null);
                  try {
                    await daemonRpc.request("bot.update", { botId: bot.id, agentRunner: nextRunner });
                  } catch (err) {
                    setToolsError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setRunnerSaving(false);
                  }
                }}
                className="oc-field w-full rounded-xl px-2.5 py-1.5 text-[11.5px] text-fg"
              >
                <option value="builtin">{isEn ? "Built-in Model Pool (default)" : "内置模型池引擎（默认）"}</option>
                <option value="codex">OpenAI Codex CLI (PTY + Worktree)</option>
                <option value="claude">Claude Code CLI (PTY + Worktree)</option>
                <option value="gemini">Gemini CLI (PTY + Worktree)</option>
                <option value="kimi">Kimi CLI (PTY + Worktree)</option>
              </select>
            </section>

            {/* 2. 双向外部连接器（GitHub / Slack / 飞书 / Linear） */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-fg-faint">
                  <Link2 size={11} />
                  <span>{isEn ? "External Connectors" : "外部双向连接器"}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setAddingConn((v) => !v)}
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
                >
                  <Plus size={11} />
                  <span>{isEn ? "Connect" : "接入"}</span>
                </button>
              </div>
              {addingConn && (
                <div className="space-y-1.5 rounded-xl bg-surface p-2.5">
                  <div className="grid grid-cols-4 gap-1">
                    {(["github", "slack", "feishu", "linear"] as const).map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => setConnProvider(p)}
                        className={`rounded-md py-1 text-[10.5px] font-medium ${
                          connProvider === p ? "bg-active text-fg" : "text-fg-faint hover:text-fg-muted"
                        }`}
                      >
                        {p === "feishu" ? "飞书" : p === "github" ? "GitHub" : p === "slack" ? "Slack" : "Linear"}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    className="oc-field w-full rounded-lg px-2 py-1 font-code text-[11px] text-fg"
                    placeholder={connProvider === "github" ? "默认仓库 owner/repo" : "默认频道 / 团队 ID"}
                    value={connTarget}
                    onChange={(e) => setConnTarget(e.target.value)}
                  />
                  <input
                    type="password"
                    className="oc-field w-full rounded-lg px-2 py-1 font-code text-[11px] text-fg"
                    placeholder={connProvider === "feishu" ? "Webhook URL (https://open.feishu.cn/...)" : "Token / API Key / Webhook URL"}
                    value={connSecret}
                    onChange={(e) => setConnSecret(e.target.value)}
                  />
                  <div className="flex justify-end gap-1.5 pt-0.5">
                    <button
                      type="button"
                      className="rounded-md px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover"
                      onClick={() => setAddingConn(false)}
                    >
                      {isEn ? "Cancel" : "取消"}
                    </button>
                    <button
                      type="button"
                      disabled={!connSecret.trim()}
                      className="rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-medium text-accent-contrast disabled:opacity-50"
                      onClick={async () => {
                        setToolsError(null);
                        try {
                          const raw = connSecret.trim();
                          const isUrl = /^https?:\/\//i.test(raw);
                          await daemonRpc.request("bot.connectors.save", {
                            botId: bot.id,
                            provider: connProvider,
                            channelOrRepo: connTarget.trim() || undefined,
                            ...(isUrl ? { webhookUrl: raw } : { token: raw }),
                            replyMode: "thread",
                            enabled: true
                          });
                          setConnTarget("");
                          setConnSecret("");
                          setAddingConn(false);
                          await reloadToolsAndChats();
                        } catch (err) {
                          setToolsError(err instanceof Error ? err.message : String(err));
                        }
                      }}
                    >
                      {isEn ? "Save" : "保存"}
                    </button>
                  </div>
                </div>
              )}
              {connectors.length === 0 ? (
                <p className="m-0 rounded-xl bg-surface/60 px-3 py-2 text-[11px] text-fg-faint">
                  {isEn ? "No external connectors yet." : "未接入 GitHub / Slack / 飞书 / Linear。"}
                </p>
              ) : (
                <div className="space-y-1.5">
                  {connectors.map((c) => (
                    <div key={c.id} className="flex items-center gap-2 rounded-xl bg-surface px-2.5 py-2 text-[11.5px]">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{c.name}</span>
                          <span className="rounded bg-subtle px-1 py-px text-[9.5px] text-fg-faint">
                            {c.identityMode === "owner" ? "所有者身份" : "Bot 身份"}
                          </span>
                        </div>
                        <div className="truncate font-code text-[10px] text-fg-faint">
                          {c.channelOrRepo || c.provider} {c.tokenHint ? `· ${c.tokenHint}` : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="rounded p-1 text-fg-faint hover:bg-hover hover:text-red"
                        aria-label={`移除连接器 ${c.name}`}
                        onClick={async () => {
                          await daemonRpc.request("bot.connectors.delete", { botId: bot.id, id: c.id });
                          await reloadToolsAndChats();
                        }}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* 3. 跨主机执行落点概览 */}
            {hosts.length > 0 && (
              <section className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-fg-faint">
                  <Server size={11} />
                  <span>{isEn ? "Execution Hosts" : "可用执行主机"}</span>
                </div>
                <div className="space-y-1">
                  {hosts.map((h) => (
                    <div key={h.id} className="flex items-center justify-between gap-2 rounded-xl bg-surface px-2.5 py-1.5 text-[11px]">
                      <span className="flex min-w-0 items-center gap-1.5 text-fg">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${h.online ? "bg-green" : "bg-fg-faint"}`} />
                        <span className="truncate">{h.name}</span>
                      </span>
                      <span className="shrink-0 text-[10px] text-fg-faint">
                        {h.projects.filter((p) => p.setupState === "ready").length} 项目就绪
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-fg-faint">
                  {isEn ? "Dedicated MCP Servers" : "专属 MCP 工具"}
                </span>
                <button
                  type="button"
                  onClick={() => setAddingMcp((v) => !v)}
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
                >
                  <Plus size={11} />
                  <span>{isEn ? "Add" : "添加"}</span>
                </button>
              </div>
              <p className="text-[11px] text-fg-muted">
                {isEn
                  ? "Local Bot tasks can connect to stdio servers on demand with your approval. HTTP configurations are saved only."
                  : "本机 Bot 任务可在你确认后按需连接 stdio 服务。HTTP 目前仅保存配置，暂不支持连接。"}
              </p>
              {addingMcp && (
                <div className="space-y-1.5 rounded-xl bg-surface p-2.5">
                  <input
                    type="text"
                    className="oc-field w-full rounded-lg px-2 py-1 text-[11.5px] text-fg"
                    placeholder={isEn ? "Server name (e.g. github)" : "工具名称（如 github / linear）"}
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                  />
                  <div className="flex gap-1">
                    {(["stdio", "http"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setMcpTransport(t)}
                        className={`flex-1 rounded-md py-0.5 font-code text-[10.5px] ${
                          mcpTransport === t ? "bg-active font-medium text-fg" : "text-fg-faint hover:text-fg-muted"
                        }`}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    className="oc-field w-full rounded-lg px-2 py-1 font-code text-[11px] text-fg"
                    placeholder={mcpTransport === "http" ? "https://mcp.example.com/sse" : "npx -y @modelcontextprotocol/server-..."}
                    value={mcpTarget}
                    onChange={(e) => setMcpTarget(e.target.value)}
                  />
                  <div className="flex justify-end gap-1.5 pt-0.5">
                    <button
                      type="button"
                      className="rounded-md px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover"
                      onClick={() => setAddingMcp(false)}
                    >
                      {isEn ? "Cancel" : "取消"}
                    </button>
                    <button
                      type="button"
                      disabled={!mcpName.trim() || !mcpTarget.trim()}
                      className="rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-medium text-accent-contrast disabled:opacity-50"
                      onClick={async () => {
                        setToolsError(null);
                        try {
                          const parts = mcpTarget.trim().split(/\s+/);
                          await daemonRpc.request("bot.mcp.save", {
                            botId: bot.id,
                            name: mcpName.trim(),
                            transport: mcpTransport,
                            ...(mcpTransport === "http"
                              ? { url: mcpTarget.trim() }
                              : { command: parts[0], args: parts.slice(1) })
                          });
                          setMcpName("");
                          setMcpTarget("");
                          setAddingMcp(false);
                          await reloadToolsAndChats();
                        } catch (err) {
                          setToolsError(err instanceof Error ? err.message : String(err));
                        }
                      }}
                    >
                      {isEn ? "Save" : "保存"}
                    </button>
                  </div>
                </div>
              )}
              {toolsLoading ? (
                <div className="flex justify-center py-4 text-fg-faint">
                  <Loader2 size={14} className="animate-spin" />
                </div>
              ) : mcpServers.length === 0 ? (
                <p className="m-0 rounded-xl bg-surface/60 px-3 py-2.5 text-[11px] text-fg-faint">
                  {isEn ? "No Bot-scoped MCP tools yet." : "尚未给该 Bot 配置专属 MCP 工具。"}
                </p>
              ) : (
                <div className="space-y-1.5">
                  {mcpServers.map((srv) => (
                    <div key={srv.id} className="flex items-center gap-2 rounded-xl bg-surface px-2.5 py-2 text-[11.5px]">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{srv.name}</span>
                          <span className="rounded bg-subtle px-1 py-px font-code text-[9.5px] text-fg-faint">
                            {srv.transport}
                          </span>
                        </div>
                        <div className="truncate font-code text-[10px] text-fg-faint">
                          {srv.transport === "http" ? srv.url : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ")}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="rounded p-1 text-fg-faint hover:bg-hover hover:text-red"
                        aria-label={`删除 ${srv.name}`}
                        onClick={async () => {
                          await daemonRpc.request("bot.mcp.delete", { botId: bot.id, id: srv.id });
                          await reloadToolsAndChats();
                        }}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="text-[11px] font-medium text-fg-faint">
                {isEn ? "Bot Chat Threads" : "多会话线程（Home + 专题）"}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  className="oc-field min-w-0 flex-1 rounded-lg px-2 py-1 text-[11.5px] text-fg"
                  placeholder={isEn ? "New topic chat title…" : "新建专题对话标题…"}
                  value={newChatTitle}
                  onChange={(e) => setNewChatTitle(e.target.value)}
                />
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-surface px-2 text-[11px] font-medium text-fg hover:bg-hover"
                  onClick={async () => {
                    const created = await daemonRpc.request<BotChatThreadInfo>("bot.chats.create", {
                      botId: bot.id,
                      title: newChatTitle.trim() || `${bot.name} · 专题对话`
                    });
                    setNewChatTitle("");
                    await reloadToolsAndChats();
                    onOpenChatSession?.(created.sessionId);
                  }}
                >
                  <Plus size={11} />
                  <span>{isEn ? "New" : "新建"}</span>
                </button>
              </div>
              {botChats.length === 0 ? (
                <p className="m-0 rounded-xl bg-surface/60 px-3 py-2.5 text-[11px] text-fg-faint">
                  {isEn ? "No chats yet." : "暂无独立会话线程。"}
                </p>
              ) : (
                <div className="space-y-1">
                  {botChats.slice(0, 8).map((chat) => (
                    <button
                      key={chat.sessionId}
                      type="button"
                      onClick={() => onOpenChatSession?.(chat.sessionId)}
                      className="flex w-full items-start gap-2 rounded-xl bg-surface px-2.5 py-2 text-left text-[11.5px] hover:bg-hover"
                    >
                      <MessageSquare size={12} className="mt-0.5 shrink-0 text-fg-faint" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{chat.title}</span>
                          {chat.isHome && (
                            <span className="shrink-0 rounded-full bg-active px-1.5 py-px text-[9.5px] text-fg-muted">
                              Home
                            </span>
                          )}
                        </div>
                        {chat.lastMessageSnippet && (
                          <div className="mt-0.5 truncate text-[10.5px] text-fg-faint">{chat.lastMessageSnippet}</div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === "files" && (
          <div className="space-y-3">
            <div className="flex items-center gap-1 rounded-lg bg-active/70 p-0.5">
              {(["SOUL.md", "MEMORY.md"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setActiveFile(f)}
                  className={`flex-1 rounded-md py-1 font-code text-[11px] transition-colors ${
                    activeFile === f ? "bg-surface font-medium text-fg shadow-2xs" : "text-fg-faint hover:text-fg-muted"
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
            {loadingFile ? (
              <div className="flex justify-center py-8 text-fg-faint">
                <Loader2 size={16} className="animate-spin" />
              </div>
            ) : (
              <pre className="max-h-[380px] overflow-auto whitespace-pre-wrap rounded-xl bg-surface p-3 font-code text-[11px] leading-5 text-fg-muted">
                {fileContent || (isEn ? "(empty)" : "（暂无内容）")}
              </pre>
            )}
            <button
              type="button"
              onClick={onManage}
              className="w-full rounded-xl bg-surface py-1.5 text-[11.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg"
            >
              {isEn ? "Edit role, memory and skills" : "编辑职责、记忆与技能"}
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
