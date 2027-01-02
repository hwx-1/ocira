import { GitCollabRpc } from "../rpc/git-collab.js";
import type { WebSocket } from "ws";
import { daemonConfig } from "../../config.js";
import { modelPool } from "../../model-pool/gateway.js";
import { APP_VERSION, DAEMON_VERSION } from "../../version.js";
import { engineSettings } from "../../system/settings.js";
import { TaskRuntime } from "../tasks/task-runtime.js";
import type { DaemonConnections } from "./connections.js";
import { createTaskHost } from "./task-host.js";
import { taskRoutes } from "../rpc/tasks.js";
import { registerRoutes } from "../rpc/registry.js";
import type { RpcHandler } from "../rpc/context.js";
import { DaemonEvents } from "./daemon-events.js";
import { SystemRpc } from "../rpc/system.js";
import { ComputerRpc } from "../rpc/computer.js";
import { TerminalRpc } from "../rpc/terminal.js";
import { SettingsRpc } from "../rpc/settings.js";
import { ExpertRpc } from "../rpc/experts.js";
import { ModelRpc } from "../rpc/models.js";
import { ChatRpc } from "../rpc/chat.js";
import { ChatTurns } from "./chat-turns.js";
import { ChatComputer } from "./chat-computer.js";
import { ChatMcp } from "./chat-mcp.js";
import { ChatStream } from "./chat-stream.js";
import { ProjectRpc } from "../rpc/projects.js";
import { AttachmentRpc } from "../rpc/attachments.js";
import { PluginRpc } from "../rpc/plugins.js";
import { PluginInstallRpc } from "../rpc/plugin-install.js";
import { PluginPanelRpc } from "../rpc/plugin-panel.js";
import { SkillRpc } from "../rpc/skills.js";
import { MemoryRpc } from "../rpc/memory.js";
import { BotRpc } from "../rpc/bots.js";
import { BotResourcesRpc } from "../rpc/bot-resources.js";
import { BotRunsRpc } from "../rpc/bot-runs.js";
import { BotConnectorsRpc } from "../rpc/bot-connectors.js";
import { BotAutomationRpc } from "../rpc/bot-automations.js";
import { HostRpc } from "../rpc/hosts.js";
import { GroupRpc } from "../rpc/groups.js";
import { GroupGateRpc } from "../rpc/group-gates.js";
import { GroupBoardRpc } from "../rpc/group-board.js";
import { GroupSendRpc } from "../rpc/group-send.js";
import { GroupEvents } from "./group-events.js";
import { GroupDiscussion } from "./group-discussion.js";
import { GroupDispatch } from "./group-dispatch.js";
import { GroupAutoDispatch } from "./group-auto-dispatch.js";
import { WorkerRpc } from "../rpc/workers.js";
import { WorkerInstructions } from "./worker-instructions.js";
import { MailboxRpc } from "../rpc/mailbox.js";
import { FileRpc } from "../rpc/files.js";
import { AccountRpc } from "../rpc/account.js";
import { MigrationRpc } from "../rpc/migration.js";
import { RemoteRpc } from "../rpc/remote.js";
import { GitRpc } from "../rpc/git.js";
import { UpdatePushSubscriber } from "../../system/update-push.js";
import { cloudSession } from "../../system/cloud-session.js";
import { CloudRelay } from "../../system/cloud-relay.js";
import { DESKTOP_UPDATE_STREAM_PATH } from "@myagent/protocol-sdk";
import { sharedMcpPool } from "../../mcp/connection-pool.js";

/** One graph per daemon. Constructors wire dependencies, start() binds process services. */
import { CollabTurns } from "../../git/collab-intent.js";

export class DaemonRuntime {
  readonly collab: CollabTurns;
  private readonly account: AccountRpc;
  private stopAccount?: () => void;
  readonly tasks: TaskRuntime;
  readonly events: DaemonEvents;
  readonly computer: ComputerRpc;
  readonly terminal: TerminalRpc;
  readonly settings: SettingsRpc;
  readonly chat: ChatRpc;
  readonly chatTurns: ChatTurns;
  readonly chatComputer: ChatComputer;
  readonly chatMcp: ChatMcp;
  readonly chatStream: ChatStream;
  readonly projects: ProjectRpc;
  readonly plugins: PluginRpc;
  readonly skills: SkillRpc;
  readonly memory: MemoryRpc;
  readonly bots: BotRpc;
  readonly botRuns: BotRunsRpc;
  readonly botAutomations: BotAutomationRpc;
  readonly groups: GroupRpc;
  readonly board: GroupBoardRpc;
  readonly groupEvents: GroupEvents;
  readonly discussion: GroupDiscussion;
  readonly dispatch: GroupDispatch;
  readonly autoDispatch: GroupAutoDispatch;
  readonly workers: WorkerRpc;
  readonly instructions: WorkerInstructions;
  readonly mailbox: MailboxRpc;
  readonly updatePush: UpdatePushSubscriber;
  readonly routes: ReadonlyMap<string, RpcHandler>;

  constructor(readonly connections: DaemonConnections) {
    this.events = new DaemonEvents(this);
    const gitRpc = new GitCollabRpc(this.events);
    this.collab = new CollabTurns(gitRpc.service);
    this.computer = new ComputerRpc(this);
    this.terminal = new TerminalRpc(this);
    this.settings = new SettingsRpc(this);
    this.chat = new ChatRpc(this);
    this.chatTurns = new ChatTurns(this);
    this.chatComputer = new ChatComputer(connections);
    this.chatMcp = new ChatMcp(connections, {
      pool: sharedMcpPool,
      onBotUpdated: (botId) => this.events.emit({ type: "bot.updated", botId }),
      onUserMcpUpdated: () => this.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" })
    });
    this.chatStream = new ChatStream(this);
    this.projects = new ProjectRpc(this);
    this.plugins = new PluginRpc(this);
    this.skills = new SkillRpc();
    this.memory = new MemoryRpc(this);
    this.bots = new BotRpc(this);
    this.botRuns = new BotRunsRpc(this);
    this.botAutomations = new BotAutomationRpc(this);
    this.groups = new GroupRpc(this);
    this.board = new GroupBoardRpc(this);
    this.groupEvents = new GroupEvents(this);
    this.discussion = new GroupDiscussion(this);
    this.dispatch = new GroupDispatch(this);
    this.autoDispatch = new GroupAutoDispatch(this);
    this.workers = new WorkerRpc(this);
    this.instructions = new WorkerInstructions(this);
    this.mailbox = new MailboxRpc(this);
    // 云端更新推送的 SSE 订阅（凭证只在引擎里）：连接由桌面端通过 update.watch 按需拉起
    this.updatePush = new UpdatePushSubscriber({
      open: (signal) => new CloudRelay(cloudSession).request(DESKTOP_UPDATE_STREAM_PATH, {
        method: "GET",
        signal,
        headers: { Accept: "text/event-stream" }
      }),
      broadcast: (event) => this.events.broadcast(event)
    });
    this.tasks = new TaskRuntime(createTaskHost(this));
    this.account = new AccountRpc(this);
    this.routes = registerRoutes([
      taskRoutes(this),
      new SystemRpc(this).routes,
      this.computer.routes,
      this.chatComputer.routes,
      this.terminal.routes,
      this.settings.routes,
      new ExpertRpc(this).routes,
      new ModelRpc(this).routes,
      this.chat.routes,
      this.chatMcp.routes,
      this.projects.routes,
      new AttachmentRpc().routes,
      this.plugins.routes,
      new PluginInstallRpc(this).routes,
      new PluginPanelRpc(this).routes,
      this.skills.routes,
      this.memory.routes,
      this.bots.routes,
      new BotResourcesRpc(this).routes,
      this.botRuns.routes,
      new BotConnectorsRpc(this).routes,
      this.botAutomations.routes,
      new HostRpc().routes,
      this.groups.routes,
      new GroupGateRpc(this).routes,
      this.board.routes,
      new GroupSendRpc(this).routes,
      this.workers.routes,
      this.mailbox.routes,
      new FileRpc(this).routes,
      this.account.routes,
      new MigrationRpc().routes,
      new RemoteRpc().routes,
      new GitRpc(this).routes,
      gitRpc.routes
    ]);
  }

  start() {
    this.stopAccount = this.account.start();
    this.tasks.plugins.bind();
    this.plugins.start();
    this.terminal.start();
    this.tasks.dag.start(this.connections.transport);
    this.settings.start();
    this.tasks.queue.start();
    if (this.connections.transport === "stdio") this.memory.start();
    this.botRuns.start();
    process.once("exit", this.shutdown);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, this.shutdown);
  }

  onReady() {
    this.bots.botSync.start();
    const listenDesc = this.connections.transport === "stdio" ? "stdio（桌面端托管，零端口）" : `ws://${daemonConfig.host}:${daemonConfig.port}`;
    console.log(`🚀 [Agent Daemon] 启动成功 | 模式: ${daemonConfig.mode} | 沙箱: ${engineSettings.get().sandbox.mode} | 传输: ${listenDesc}`);
    // 启动稍后恢复消化持久化积压队列（等 index.ts 的重启清理先完成）
    setTimeout(
      () =>
        void modelPool.syncOfficialModels().catch(() => {
          console.warn("[Daemon] 模型目录同步失败，使用已有配置恢复本地队列。");
        }).then(() => {
          this.tasks.recover();
          // 任务板仍有待认领任务（重启前发布、重启后无人认领）时补一次自动派发
          this.autoDispatch.sweepGroupBoardAutoDispatch(this.connections.transport === "stdio");
        }),
      500
    );
  }

  health() {
    return {
      service: "agent-daemon",
      version: DAEMON_VERSION,
      appVersion: APP_VERSION,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      taskKernel: this.tasks.dag.health()
    };
  }

  onLogout() {
    this.chat.namedAgents.interruptDisconnected();
  }

  disconnect(ws: WebSocket) {
    this.onLogout();
    const pairingId = this.connections.remotePairingIds.get(ws);
    this.terminal.disconnect(ws, pairingId);
    this.computer.disconnect(pairingId);
    this.chat.disconnect(ws);
    this.chatMcp.disconnect(ws);
    this.chatComputer.disconnect(ws);
    this.tasks.queue.disconnect(ws);
  }

  private readonly shutdown = () => {
    this.stopAccount?.();
    this.updatePush.shutdown();
    this.bots.botSync.stop();
    this.memory.summaries?.stop();
    this.tasks.receipts.shutdown();
    this.tasks.queue.shutdown();
    this.chat.namedAgents.shutdown();
    this.botRuns.shutdown();
    void sharedMcpPool.shutdown();
    void this.tasks.dag.shutdown();
  };
}
