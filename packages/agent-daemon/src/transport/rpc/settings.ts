import { daemonDb } from "../../db/sqlite.js";
import { MemoryPolicyStore } from "../../memory/storage/policy.js";
import { engineSettings } from "../../system/settings.js";
import { cancelDisabledReminders } from "../../system/bot-reminders.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

function touchesMemory(patch: unknown): boolean {
  if (!patch || typeof patch !== "object" || !Object.hasOwn(patch, "personalization")) return false;
  const { personalization } = patch as { personalization: unknown };
  return !personalization || typeof personalization !== "object"
    || Object.hasOwn(personalization, "memoryEnabled") || Object.hasOwn(personalization, "memoryAutoGenerate")
    || Object.hasOwn(personalization, "memorySemanticSearch");
}

export class SettingsRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "connections" | "events" | "memory" | "tasks" | "terminal">) {}

  start() {
    // 设置页改动即时生效：并发上限调整到信号量；始终阻止休眠时立刻持有 caffeinate
    engineSettings.bindMemoryPolicy(new MemoryPolicyStore(daemonDb.db));
    daemonDb.memory.onWarmupChanged(() => this.services.events.emit({ type: "memory.updated" }));
    const initialSettings = engineSettings.get();
    this.services.tasks.queue.initialize(initialSettings);
    let remoteScope = JSON.stringify(initialSettings.remote);
    let memory = initialSettings.personalization;
    let projection = engineSettings.memoryProjection();
    let permissionMode = [initialSettings.sandbox.mode, initialSettings.approval.policy, initialSettings.approval.mcpApproval].join("/");
    engineSettings.onChange((settings) => {
      this.services.tasks.approvals.onSettingsChanged(settings);
      const nextMode = [settings.sandbox.mode, settings.approval.policy, settings.approval.mcpApproval].join("/");
      if (permissionMode !== nextMode) {
        permissionMode = nextMode;
        for (const client of this.services.connections.clients) {
          if (this.services.connections.agentOwner(client) && this.services.connections.isAuthed(client)) this.services.connections.sendTo(client, { type: "permissions.changed" });
        }
      }
      if (memory.memoryEnabled !== settings.personalization.memoryEnabled
          || memory.memoryAutoGenerate !== settings.personalization.memoryAutoGenerate
          || memory.memorySemanticSearch !== settings.personalization.memorySemanticSearch
          || projection !== engineSettings.memoryProjection()) {
        memory = settings.personalization;
        projection = engineSettings.memoryProjection();
        this.services.events.emit({ type: "memory.updated" });
      }
      if (!settings.personalization.memoryEnabled) this.services.memory.summaries?.invalidate();
      try {
        cancelDisabledReminders(settings.notifications.onApprovalNeeded, settings.notifications.onTaskComplete,
          settings.remote.enabled, settings.remote.allowApprovals);
      } catch { console.warn("[Bots] 提醒状态暂时不可用，发送前将重新核对"); }
      const nextScope = JSON.stringify(settings.remote);
      if (remoteScope !== nextScope) {
        remoteScope = nextScope;
        // Invalidate mobile receipt actions without sending settings over the event stream.
        this.services.events.scheduleRowsChanged();
      }
      this.services.tasks.tools.sandboxes.configure(settings);
      this.services.tasks.queue.configure(settings);
      this.services.terminal.keepAwake.configure(settings.connection);
    });
    this.services.terminal.keepAwake.configure(initialSettings.connection);
  }

  readonly routes: RpcRoutes = {
    "settings.get": ({ reply }) => {
      reply(engineSettings.snapshot());
    },
    "settings.update": ({ params, clientOwner, reply }) => {
      if (params.replace !== undefined && typeof params.replace !== "boolean") throw new Error("replace 必须是布尔值");
      if ((params.replace || touchesMemory(params.patch)) && !clientOwner()) {
        throw new Error("只有本机桌面端可更改记忆设置");
      }
      const resumeIds = this.services.tasks.approvals.validateResume(params, () => clientOwner());
      if (params.replace === true) engineSettings.replace(params.patch);
      else engineSettings.update(params.patch);
      const { settings, overrides, error } = engineSettings.snapshot();
      this.services.tasks.approvals.resume(resumeIds, settings);
      if (!settings.personalization.memoryEnabled) this.services.tasks.state.clearMemoryCandidates();
      reply({ settings, overrides, error });
    },
    "settings.reset": ({ params, clientOwner, reply }) => {
      if ((params.scope === undefined || params.scope === "personalization") && !clientOwner()) {
        throw new Error("只有本机桌面端可重置记忆设置");
      }
      if (params.scope !== undefined && typeof params.scope !== "string") throw new Error("scope 必须是设置分组名");
      engineSettings.reset(typeof params.scope === "string" ? params.scope : undefined);
      const { settings, overrides, error } = engineSettings.snapshot();
      if (!settings.personalization.memoryEnabled) this.services.tasks.state.clearMemoryCandidates();
      reply({ settings, overrides, error });
    },
    "settings.export": ({ reply }) => {
      reply(engineSettings.export());
    }
  };
}
