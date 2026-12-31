import type { TaskHost } from "../tasks/task-host.js";
import type { DaemonRuntime } from "./daemon-runtime.js";
import { desktopBrowserClient } from "./chat-browser.js";

/** Resolve live instances at call time, including services started after the RPC table is built. */
export function createTaskHost(services: Pick<DaemonRuntime,
    | "collab" | "autoDispatch" | "board" | "bots" | "connections" | "dispatch" | "events"
    | "groupEvents" | "instructions" | "mailbox" | "memory" | "plugins"
    | "projects" | "skills" | "terminal" | "workers"
  >): TaskHost {
  return {
    collab: services.collab,
    appendGroupBoardMessage: (...args) => services.board.appendGroupBoardMessage(...args),
    askFromTask: (...args) => services.mailbox.askFromTask(...args),
    boardTaskView: (...args) => services.board.boardTaskView(...args),
    broadcast: (...args) => services.events.broadcast(...args),
    desktopBrowser(owner, taskId) {
      const { connections } = services;
      const ws = desktopBrowserClient(connections, owner);
      if (!ws) return;
      return {
        active: () => Boolean(desktopBrowserClient(connections, owner, ws)),
        openUrl: url => connections.sendTo(ws, { type: "browser.open_url", url, taskId })
      };
    },
    openMcpOAuth(owner, info) {
      const ws = desktopBrowserClient(services.connections, owner);
      if (ws) {
        services.connections.sendTo(ws, {
          type: "mcp.oauth.open",
          serverName: info.serverName,
          url: info.url,
          endpoint: info.endpoint
        });
      }
    },
    closeMcpOAuth(owner, info) {
      const ws = desktopBrowserClient(services.connections, owner);
      if (ws) {
        services.connections.sendTo(ws, {
          type: "mcp.oauth.closed",
          serverName: info.serverName,
          endpoint: info.endpoint
        });
      }
      services.events.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
    },
    busyGroupBotIds: (...args) => services.dispatch.busyGroupBotIds(...args),
    get cliRuntime() { return services.terminal.cliRuntime; },
    completeMemoryCapture: (...args) => services.memory.completeMemoryCapture(...args),
    createMemoryTools: (...args) => services.memory.createTools(...args),
    scheduleAutoCapture: (...args) => services.memory.scheduleAutoCapture(...args),
    emit: (...args) => services.events.emit(...args),
    emitBoardUpdated: (...args) => services.board.emitBoardUpdated(...args),
    emitWorkerStatus: (...args) => services.workers.emitWorkerStatus(...args),
    get groupTasks() { return services.groupEvents.groupTasks; },
    get groupTaskStartedNodes() { return services.groupEvents.groupTaskStartedNodes; },
    hasOnlineClients: (...args) => services.connections.hasOnlineClients(...args),
    instructWorker: (...args) => services.instructions.instructWorker(...args),
    isGroupBoardTask: (...args) => services.board.isGroupBoardTask(...args),
    get jobManager() { return services.terminal.jobManager; },
    get keepAwake() { return services.terminal.keepAwake; },
    localSkillScanOptions: (...args) => services.skills.localSkillScanOptions(...args),
    mailboxView: (...args) => services.mailbox.mailboxView(...args),
    memoryCandidatesForOwner: (...args) => services.memory.memoryCandidatesForOwner(...args),
    parseSkillIds: (...args) => services.skills.parseSkillIds(...args),
    get pluginRuntimeReady() { return services.plugins.pluginRuntimeReady; },
    get projectGuidance() { return services.projects.projectGuidance; },
    get ptyRunner() { return services.terminal.ptyRunner; },
    publishTiming: (...args) => services.events.publishTiming(...args),
    requireBot: (...args) => services.bots.requireBot(...args),
    requireWorker: (...args) => services.workers.requireWorker(...args),
    resolveWorkerWaiters: (...args) => services.workers.resolveWorkerWaiters(...args),
    scheduleBoardAutoDispatch: (...args) => services.autoDispatch.scheduleBoardAutoDispatch(...args),
    scheduleRowsChanged: (...args) => services.events.scheduleRowsChanged(...args),
    sendMailbox: (...args) => services.mailbox.sendMailbox(...args),
    get summaries() { return services.memory.summaries; },
    dispatchQuestion: id => services.dispatch.dispatchRequest(id),
    get taskSnapshots() { return services.events.taskSnapshots; },
    waitForWorker: (...args) => services.workers.waitForWorker(...args),
    get workerCurrentInstruction() { return services.workers.workerCurrentInstruction; },
    get workerStarting() { return services.workers.workerStarting; },
    workerView: (...args) => services.workers.workerView(...args)
  };
}
