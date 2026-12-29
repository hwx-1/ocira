import type { WebSocket } from "ws";
import type { CoreTool } from "ai";
import { BROWSER_TOOL_NAMES, DEFAULT_GENERAL_EXPERT_ID, type BrowserToolName } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { expertRegistry } from "../../experts/loader.js";
import { browserRequest, singleBrowserSource } from "../../intent/browser.js";
import { browserGuidance, browserToolOrder, presentBrowserReads, type BrowserPresentation } from "../../orchestrator/browser-guidance.js";
import { browserBlocker, createBrowserTools } from "../../sandbox/browser.js";
import { historySync } from "../../system/history-sync.js";
import type { DaemonConnections } from "./connections.js";

interface BrowserTurn {
  ws?: WebSocket;
  owner?: string;
  sessionId?: string;
  groupId?: string;
  threadId?: string;
  projectPath?: string;
  botId?: string;
  expertId?: string;
  request: string;
  supportsTools: boolean;
  signal: AbortSignal;
  progress?: () => void;
  /** Shared only by concurrent responders to a single group message. */
  panel?: BrowserPresentation;
}

export function expertBrowserTools(expertId?: string | null): readonly BrowserToolName[] {
  if (!expertId || expertId === DEFAULT_GENERAL_EXPERT_ID) return BROWSER_TOOL_NAMES;
  const expert = expertRegistry.getExpert(expertId);
  if (!expert) return [];
  const exact = expertRegistry.getExactAllowedTools(expert);
  return BROWSER_TOOL_NAMES.filter(name => exact.includes(name));
}

/** Never broadcast or journal a private URL. Bind the turn to the initiating desktop. */
export function desktopBrowserClient(connections: DaemonConnections, owner?: string, ws?: WebSocket) {
  if (!owner) return;
  const active = (client: WebSocket) => connections.clients.has(client) && connections.isStdio(client)
    && !connections.remotePairingIds.has(client) && connections.isAuthed(client) && connections.agentOwner(client) === owner;
  return ws ? active(ws) ? ws : undefined : [...connections.clients].find(active);
}

export function chatBrowser(connections: DaemonConnections, turn: BrowserTurn):
    { rule: string; tools?: Record<string, CoreTool> } | undefined {
  const { signal, owner, sessionId, botId, threadId } = turn;
  const web = browserRequest(turn.request);
  if (web.intent === "none" || signal.aborted) return;
  const ws = desktopBrowserClient(connections, owner, turn.ws);
  if (!ws) return;
  const blocker = browserBlocker();
  if (web.intent === "auto" && (blocker || !turn.supportsTools)) return;
  if (blocker) return { rule: blocker + "。不得声称已经浏览或改用其他工具绕过。" };
  if (!turn.supportsTools) return { rule: "当前模型不支持浏览器工具，请提示用户切换到支持工具调用的模型。" };

  const initial = sessionId ? daemonDb.getChatSession(sessionId) : undefined;
  const groupId = initial?.groupId ?? turn.groupId;
  const groupProject = initial?.groupId ? daemonDb.getGroup(initial.groupId)?.project_path : turn.projectPath;
  const membership = groupId && botId && daemonDb.groupMembership(groupId, botId);
  const bot = botId ? daemonDb.getBot(botId) : undefined;
  const expertId = bot?.expert_id || turn.expertId;
  const live = () => {
    if (signal.aborted || !desktopBrowserClient(connections, owner, ws)) return false;
    if (botId) {
      const current = daemonDb.getBot(botId);
      if (!bot || !current?.enabled || current.expert_id !== bot.expert_id || current.project_path !== bot.project_path) return false;
    }
    if (groupId) {
      if (!botId || !membership || !groupProject || daemonDb.getGroup(groupId)?.project_path !== groupProject ||
          daemonDb.groupMembership(groupId, botId) !== membership ||
          threadId && !daemonDb.getGroupThread(groupId, threadId)) return false;
    }
    if (!sessionId) return !!groupId;
    const session = daemonDb.getChatSession(sessionId);
    return !!session && !!initial && !session.archivedAt && session.createdAt === initial.createdAt &&
      session.groupId === initial.groupId && session.botId === initial.botId && session.projectPath === initial.projectPath &&
      historySync.canUseConversation(sessionId, session.createdAt);
  };
  if (!live()) return;
  const granted = expertBrowserTools(expertId);
  const allowed = browserToolOrder(web.intent).filter(name => granted.includes(name) &&
    !(web.background && name === "browser.open" || web.noSearch && name === "browser.search"));
  if (!allowed.length) return web.intent === "auto" ? undefined
    : { rule: "当前专家未获所需的浏览器权限，请提示用户在专家能力中检查「浏览器」，不要用命令绕过。" };
  const panel = turn.panel ?? {};
  const browser = createBrowserTools({
    lookup: web.lookup && !web.address,
    primarySource: web.primarySource,
    sourceUrl: singleBrowserSource(turn.request, web),
    abortSignal: signal, progress: turn.progress,
    live: name => allowed.includes(name) && live() && expertBrowserTools(expertId).includes(name),
    openUrl(url) {
      if (panel.lastUrl === url) return;
      connections.sendTo(ws, { type: "browser.open_url", url });
      panel.lastUrl = url;
    }
  });
  const tools = Object.fromEntries(allowed.map(name => [name.replace(".", "_"), browser[name]]));
  presentBrowserReads(tools, live, panel);
  return { rule: browserGuidance(web.intent, Object.keys(tools), web), tools };
}
