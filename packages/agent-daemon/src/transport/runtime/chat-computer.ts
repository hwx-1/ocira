import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { COMPUTER_TOOL_NAMES, DEFAULT_GENERAL_EXPERT_ID, type ComputerActionType } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { expertRegistry } from "../../experts/loader.js";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";
import { isComputerRequest, COMPUTER_GUIDANCE } from "../../orchestrator/computer-guidance.js";
import { taskToolRestrictions } from "../../orchestrator/tool-profile.js";
import { computerEnabled, createComputerUseTools } from "../../sandbox/computer-use.js";
import { historySync } from "../../system/history-sync.js";
import type { RpcRoutes } from "../rpc/context.js";
import type { DaemonConnections } from "./connections.js";

interface ChatComputerTurn {
  ws: WebSocket;
  chatId: string;
  sessionId: string;
  owner?: string;
  botId?: string;
  expertId?: string;
  request: string;
  signal: AbortSignal;
  supportsTools: boolean;
  modelSelection?: TaskModelSelection;
}

type Review = { ws: WebSocket; owner: string; finish: (approved: boolean) => void };

// A chat has no task or task history. Keep the one-shot decision bound to the
// originating stdio connection and never send a screenshot to other clients.
export class ChatComputer {
  private readonly pending = new Map<string, Review>();

  constructor(private readonly connections: DaemonConnections) {}

  readonly routes: RpcRoutes = {
    "computer.resolve": ({ params, ws, clientOwner, reply }) => {
      const review = this.pending.get(String(params.approvalId));
      if (!review || review.ws !== ws || review.owner !== clientOwner()) return reply({ resolved: false });
      review.finish(params.approved === true);
      reply({ resolved: true });
    }
  };

  disconnect(ws: WebSocket) {
    for (const review of this.pending.values()) if (review.ws === ws) review.finish(false);
  }

  open(turn: ChatComputerTurn) {
    const { ws, chatId, sessionId, owner, signal, botId, request } = turn;
    if (!owner || !this.connections.isStdio(ws) || !isComputerRequest(request) || taskToolRestrictions(request).noTerminal) return;
    if (!computerEnabled()) return { rule: "当前电脑操控不可用。只有用户确实要求操控电脑时才提示需使用 macOS，本地非只读模式并开启设置中的电脑操控。" };
    if (!turn.supportsTools) return { rule: "当前模型不支持电脑操控，请提示用户切换到支持工具调用的模型。" };
    const bot = botId ? daemonDb.getBot(botId) : undefined;
    const expertId = bot?.expert_id ?? turn.expertId;
    const liveAccess = (): readonly ComputerActionType[] => {
      if (!computerEnabled() || signal.aborted || !this.connections.clients.has(ws) ||
          this.connections.agentOwner(ws) !== owner || !this.connections.isAuthed(ws)) return [];
      const session = daemonDb.getChatSession(sessionId);
      if (!session || session.archivedAt || session.groupId || !historySync.canUseConversation(session.id, session.createdAt)) return [];
      if (botId) {
        const current = daemonDb.getBot(botId);
        if (!current?.enabled || current.expert_id !== bot?.expert_id) return [];
      }
      if (!expertId || expertId === DEFAULT_GENERAL_EXPERT_ID) return COMPUTER_TOOL_NAMES;
      const expert = expertRegistry.getExpert(expertId);
      if (!expert) return [];
      const exact = expertRegistry.getExactAllowedTools(expert);
      return COMPUTER_TOOL_NAMES.filter(name => exact.includes(name));
    };
    const allowed = liveAccess();
    if (!allowed.length) return;
    const label = bot?.name ?? "对话";
    const tools = createComputerUseTools(chatId, async ({ summary, payload }) => {
      const approvalId = randomUUID();
      const approved = await new Promise<boolean>(resolve => {
        const finish = (approved: boolean) => {
          if (!this.pending.delete(approvalId)) return;
          signal.removeEventListener("abort", cancel);
          clearTimeout(timer);
          resolve(approved);
          this.connections.sendTo(ws, { type: "computer.review.closed", approvalId });
        };
        const cancel = () => finish(false);
        const timer = setTimeout(cancel, 120_000);
        timer.unref();
        this.pending.set(approvalId, { ws, owner, finish });
        signal.addEventListener("abort", cancel, { once: true });
        this.connections.sendTo(ws, { type: "computer.review", approvalId, label, summary, detail: JSON.stringify(payload, null, 2) });
      });
      return { approved, humanReviewed: approved || undefined };
    }, signal, turn.modelSelection, event => {
      if (event.status === "awaiting_approval" || event.screenshotDataUrl) return;
      this.connections.sendTo(ws, { type: "computer.progress", chatId, label, toolName: event.actionType,
        phase: event.status === "running" ? "started" : event.status });
    }, name => liveAccess().includes(name));
    return { rule: COMPUTER_GUIDANCE, tools: Object.fromEntries(allowed.map(name => [name, tools[name]])) };
  }
}
