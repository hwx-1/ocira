import os from "node:os";
import { authService } from "../../auth/service.js";
import { daemonConfig } from "../../config.js";
import { currentMemoryOwner } from "../../system/cloud-session.js";
import { daemonDb } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { getSandboxCapabilities } from "../../sandbox/os-sandbox.js";
import { distributedQueueWorker } from "../../system/distributed-queue.js";
import { APP_VERSION, DAEMON_VERSION } from "../../version.js";
import { transcribeAudio, voiceChannelStatus } from "../../system/voice.js";
import { engineSettings } from "../../system/settings.js";
import { taskReliability } from "../../system/task-reliability.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class SystemRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "connections" | "tasks" | "chat" | "discussion">) {}

  readonly routes: RpcRoutes = {
    "system.ping": ({ ws, reply }) => {
      const settings = engineSettings.get();
      reply({
        status: "alive",
        mode: daemonConfig.mode,
        sandboxMode: settings.sandbox.mode,
        sandboxCapabilities: getSandboxCapabilities(settings),
        ts: Date.now(),
        auth: authService.status(this.services.connections.isAuthed(ws))
      });
    },
    "system.diagnostics": ({ reply, stdio, remote, clientOwner }) => {
      // 设置页「构成 → 诊断」：版本、路径、当前档位与模型通道健康度（不含任何密钥）
      const settings = engineSettings.get();
      let reliability;
      let updateBusy: boolean | undefined;
      if (stdio && !remote) {
        try { reliability = taskReliability(daemonDb.db); } catch { /* Older databases may lack receipt history. */ }
        // A plan is still active between workers and during coordinator review.
        // Terminal jobs can also outlive their original task.
        try {
          updateBusy = this.services.tasks.state.busy || this.services.chat.activeChats.size > 0 ||
            this.services.discussion.busy || Boolean((daemonDb.db.prepare(
              "SELECT EXISTS(SELECT 1 FROM tasks WHERE status IN ('running','queued')) " +
              "OR EXISTS(SELECT 1 FROM group_plans WHERE state IN ('executing','reviewing')) " +
              "OR EXISTS(SELECT 1 FROM jobs WHERE status IN ('queued','running','starting')) " +
              "OR EXISTS(SELECT 1 FROM approvals WHERE status='pending') AS busy"
            ).get() as { busy: number }).busy);
        } catch { /* An unknown state must never be advertised as idle. */ }
      }
      reply({
        ...(updateBusy !== undefined && { updateBusy }),
        ...(reliability && { reliability }),
        daemonVersion: DAEMON_VERSION,
        appVersion: APP_VERSION,
        platform: `${os.platform()} ${os.arch()}`,
        node: process.version,
        homeDir: daemonConfig.homeDir,
        dbPath: daemonConfig.dbPath,
        expertsDir: daemonConfig.expertsDir,
        settingsPath: engineSettings.filePath,
        settingsError: engineSettings.getLastError(),
        sandbox: settings.sandbox,
        sandboxCapabilities: getSandboxCapabilities(settings),
        sandboxPool: this.services.tasks.tools.sandboxes.snapshot(),
        distributedQueue: distributedQueueWorker.status(),
        approvalPolicy: settings.approval.policy,
        mcpApproval: settings.approval.mcpApproval,
        hooksEnabled: settings.hooks.enabled,
        counts: {
          tasks: daemonDb.listTasks(1000).length,
          archivedTasks: daemonDb.listArchivedTasks(1000).length,
          ...(stdio && !remote && currentMemoryOwner() && clientOwner() === currentMemoryOwner() && { memories: daemonDb.memory.count() }),
          plugins: daemonDb.listPlugins().length,
          projects: daemonDb.listProjects().length
        },
        endpoints: modelPool.getSnapshot().endpoints.map((ep) => ({
          endpointId: ep.endpointId,
          logicalModelId: ep.logicalModelId,
          providerType: ep.providerType,
          enabled: ep.enabled,
          status: ep.status
        }))
      });
    },
    "voice.transcribe": async ({ params, reply }) => {
      // 桌面端录音 → 文字（识别通道与密钥都在引擎侧，渲染层拿不到 API Key）
      const res = await transcribeAudio({
        audioBase64: String(params.audioBase64 || ""),
        mimeType: typeof params.mimeType === "string" ? params.mimeType : undefined,
        language: typeof params.language === "string" ? params.language : undefined
      });
      reply(res);
    },
    "system.selfcheck": ({ reply }) => {
      // 设置页运行时自检：语音识别通道 / 视觉通道是否真的可用（不发起任何模型请求）
      const snap = modelPool.getSnapshot();
      const enabledByModel = new Map<string, string[]>();
      for (const ep of snap.endpoints) {
        if (!ep.enabled || ep.providerType === "official-cloud") continue;
        enabledByModel.set(ep.logicalModelId, [...(enabledByModel.get(ep.logicalModelId) ?? []), ep.endpointId]);
      }
      const visionModels = snap.logicalModels.filter((m) => m.capabilities.includes("vision"));
      const visionReady = visionModels.filter((m) => (enabledByModel.get(m.id)?.length ?? 0) > 0);
      reply({
        voice: voiceChannelStatus(),
        vision: {
          ok: visionReady.length > 0,
          detail:
            visionReady.length > 0
              ? `可用视觉通道：${visionReady.map((m) => m.displayName ?? m.id).join("、")}`
              : "没有可用的视觉通道：截图画面描述与图片附件分析会失败，请在模型池里启用一个支持视觉的模型"
        },
        checkedAt: Date.now()
      });
    }
  };
}
