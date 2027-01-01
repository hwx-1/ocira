import { RemotePolicy } from "../../system/remote-policy.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_BOT_AVATAR, nextBotAvatar, readBotAvatarId, ReasoningEffortSchema, type ReasoningEffort, type BotInfo } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { expertRegistry } from "../../experts/loader.js";
import { modelPool } from "../../model-pool/gateway.js";
import { buildBotPackageBundle, defaultBotDirectory, ensureBotFiles, parseBotPackageBundle } from "../../system/bot-store.js";
import { BOT_TEMPLATES, buildStructuredSoul, findBotTemplate } from "../../system/bot-templates.js";
import { BotSyncManager } from "../../system/bot-sync.js";
import { automationView } from "../../system/bot-runtime.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class BotRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "autoDispatch" | "botAutomations" | "chat" | "events">) {}

  public readonly botSync = new BotSyncManager(event => this.services.events.emit(event));

  botProfileChanged(botId: string) {
    this.services.events.emit({ type: "bot.updated", botId });
    void this.botSync.syncNow();
  }

  requireBot(botId: string): BotRow {
    const bot = daemonDb.getBot(botId);
    if (!bot) throw new Error(`机器人不存在: ${botId}`);
    return bot;
  }

  validateBotProject(projectPath: unknown): string | null {
    if (projectPath === undefined || projectPath === null || projectPath === "") return null;
    const resolved = path.resolve(String(projectPath));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw new Error(`项目目录不存在: ${resolved}`);
    return resolved;
  }

  private botView(row: BotRow): BotInfo {
    return {
      id: row.id,
      name: row.name,
      avatar: row.avatar,
      expertId: row.expert_id,
      persona: row.persona,
      preferredModelId: row.preferred_model_id,
      reasoningEffort: row.reasoning_effort ?? "default",
      agentRunner: row.agent_runner ?? "builtin",
      directory: row.directory,
      projectPath: row.project_path,
      enabled: row.enabled !== 0,
      approvalMode: row.approval_mode ?? "manual",
      createdBy: row.created_by ?? "owner",
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  readonly routes: RpcRoutes = {
    "bot.create": ({ params, reply }) => {
      const template = findBotTemplate(params.templateId ? String(params.templateId) : null);
      const name = String(params.name || template?.name || "").trim();
      if (!name) throw new Error("机器人名称不能为空");
      const availableExperts = expertRegistry.listExperts();
      // 模板不再绑定专家：只有调用方显式传 expertId 才绑定，且必须命中内置专家
      const requestedExpertId = String(params.expertId || "").trim();
      const expertId = requestedExpertId && availableExperts.some((e) => e.id === requestedExpertId)
        ? requestedExpertId
        : "";
      if (requestedExpertId && !expertId) throw new Error(`专家不存在: ${requestedExpertId}`);
      const botId = `bot_${randomUUID().slice(0, 8)}`;
      const directory = defaultBotDirectory(botId);
      const watches = params.watches !== undefined ? String(params.watches).trim() : undefined;
      const does = params.does !== undefined ? String(params.does).trim() : undefined;
      const reports = params.reports !== undefined ? String(params.reports).trim() : undefined;
      const personaText = String(params.persona ?? template?.line ?? "").slice(0, 2000);
      const bot: Parameters<typeof daemonDb.createBot>[0] = {
        id: botId,
        name: name.slice(0, 40),
        avatar: readBotAvatarId(params.avatar) ?? template?.avatar ?? nextBotAvatar(daemonDb.listBots()),
        expertId,
        persona: personaText,
        preferredModelId: params.preferredModelId ? String(params.preferredModelId) : null,
        reasoningEffort: ReasoningEffortSchema.optional().parse(params.reasoningEffort),
        agentRunner: (["builtin", "codex", "claude", "gemini", "kimi"] as const).includes(params.agentRunner as "builtin")
          ? (params.agentRunner as "builtin" | "codex" | "claude" | "gemini" | "kimi")
          : "builtin",
        directory,
        projectPath: this.validateBotProject(params.projectPath),
        enabled: params.enabled !== false,
        approvalMode: params.approvalMode === "policy" ? "policy" : "manual"
      };
      const keepSkillIds = Array.isArray(params.keepSkills)
        ? new Set(params.keepSkills.map((item) => String(item)))
        : null;
      const selectedSkills = template
        ? template.skills.filter((skill) => !keepSkillIds || keepSkillIds.has(skill.id))
        : [];
      const soulContent = template || watches || does || reports
        ? buildStructuredSoul({
            name: bot.name,
            persona: bot.persona,
            watches,
            does,
            reports,
            template
          })
        : undefined;
      ensureBotFiles(
        { id: botId, name: bot.name, persona: bot.persona, directory },
        {
          soulContent,
          templateId: template?.id ?? null,
          accentColor: params.accentColor ? String(params.accentColor) : template?.accentColor ?? null,
          skills: selectedSkills
        }
      );
      daemonDb.createBot(bot);
      if (template) {
        const createSchedules = params.createSchedules !== false;
        const createEvents = params.createEvents === true;
        if (createSchedules) {
          for (const sched of template.schedules) {
            try {
              const row = this.services.botAutomations.createBotAutomation({
                botId,
                name: sched.name,
                prompt: sched.prompt,
                triggerType: "schedule",
                schedule: sched.schedule,
                isolation: sched.isolation ?? "local",
                enabled: false
              });
              this.services.events.emit({ type: "bot.automation.updated", botId, automationId: row.id });
            } catch (err) {
              console.error(`[Bots] 创建模板定时任务失败 (${sched.id}): ${String(err)}`);
            }
          }
        }
        if (createEvents) {
          for (const ev of template.events) {
            try {
              const row = this.services.botAutomations.createBotAutomation({
                botId,
                name: ev.name,
                prompt: ev.prompt,
                triggerType: "webhook",
                webhookFilter: ev.webhookFilter,
                isolation: ev.webhookFilter?.gitHubCheck ? "worktree" : "local",
                enabled: false
              });
              this.services.events.emit({ type: "bot.automation.updated", botId, automationId: row.id });
            } catch (err) {
              console.error(`[Bots] 创建模板事件任务失败 (${ev.id}): ${String(err)}`);
            }
          }
        }
      }
      this.botProfileChanged(botId);
      reply(this.botView(daemonDb.getBot(botId)!));
    },
    "bot.update": ({ params, reply }) => {
      const botId = String(params.botId || "");
      if (!daemonDb.getBot(botId)) throw new Error(`机器人不存在: ${botId}`);
      const patch: {
        name?: string; avatar?: string; expertId?: string; persona?: string; preferredModelId?: string | null;
        reasoningEffort?: ReasoningEffort;
        agentRunner?: "builtin" | "codex" | "claude" | "gemini" | "kimi";
        projectPath?: string | null; enabled?: boolean; approvalMode?: "manual" | "policy";
      } = {};
      if (params.name !== undefined) {
        const name = String(params.name).trim();
        if (!name) throw new Error("机器人名称不能为空");
        patch.name = name.slice(0, 40);
      }
      if (params.avatar !== undefined) patch.avatar = readBotAvatarId(params.avatar) ?? DEFAULT_BOT_AVATAR;
      if (params.expertId !== undefined) {
        const expertId = String(params.expertId);
        if (!expertRegistry.listExperts().some((e) => e.id === expertId)) throw new Error(`专家不存在: ${expertId}`);
        patch.expertId = expertId;
      }
      if (params.persona !== undefined) patch.persona = String(params.persona).slice(0, 2000);
      if (params.preferredModelId !== undefined) patch.preferredModelId = params.preferredModelId ? String(params.preferredModelId) : null;
      if (params.reasoningEffort !== undefined) patch.reasoningEffort = ReasoningEffortSchema.parse(params.reasoningEffort);
      if (params.agentRunner !== undefined) {
        const runner = String(params.agentRunner);
        if (!["builtin", "codex", "claude", "gemini", "kimi"].includes(runner)) {
          throw new Error(`不支持的 Bot 运行器: ${runner}`);
        }
        patch.agentRunner = runner as "builtin" | "codex" | "claude" | "gemini" | "kimi";
      }
      if (params.projectPath !== undefined) {
        patch.projectPath = params.projectPath ? path.resolve(String(params.projectPath)) : null;
        if (patch.projectPath && (!fs.existsSync(patch.projectPath) || !fs.statSync(patch.projectPath).isDirectory())) {
          throw new Error(`项目目录不存在: ${patch.projectPath}`);
        }
      }
      if (params.enabled !== undefined) patch.enabled = params.enabled !== false;
      if (params.approvalMode !== undefined) {
        if (params.approvalMode !== "manual" && params.approvalMode !== "policy") throw new Error("无效审批模式");
        patch.approvalMode = params.approvalMode;
      }
      daemonDb.updateBot(botId, patch);
      if (patch.enabled === true) {
        // Bot 被重新启用：所在群若还有待认领任务，补一次自动派发
        for (const group of daemonDb.listGroups()) {
          if (group.memberIds.includes(botId)) this.services.autoDispatch.scheduleBoardAutoDispatch(group.id, "bot_enabled");
        }
      }
      this.botProfileChanged(botId);
      reply(this.botView(daemonDb.getBot(botId)!));
    },
    "bot.delete": ({ params, reply }) => {
      const botId = String(params.botId || "");
      this.requireBot(botId);
      if ([...this.services.chat.activeChats.values()].some((chat) => chat.botId === botId)) {
        throw new Error("Bot 仍在回复，请停止或等待回复结束后再删除");
      }
      const activeAutomation = daemonDb.listBotAutomations(botId).find((a) => daemonDb.hasActiveBotRun(a.id));
      if (activeAutomation) throw new Error("该 Bot 仍有运行中的任务，请先取消运行后再删除");
      const affected = daemonDb.listGroups().filter((g) => g.memberIds.includes(botId)).map((g) => g.id);
      const ok = daemonDb.deleteBot(botId);
      if (ok) modelPool.clearContextSummaries();
      if (ok) {
        this.botProfileChanged(botId);
        for (const groupId of affected) this.services.events.emit({ type: "group.updated", groupId });
      }
      reply({ deleted: ok });
    },
    "bot.bindAccount": ({ params, clientOwner, reply }) => {
      if (!clientOwner()) throw new Error("仅可在本机桌面端绑定账号");
      const bot = this.requireBot(String(params.botId || ""));
      daemonDb.bindLocalBot(bot.id);
      this.botProfileChanged(bot.id);
      reply({ bound: true });
    },
    ...routeGroup(["bot.syncNow", "bot.syncStatus"], ({ method, reply }) => {
      if (method === "bot.syncNow") void this.botSync.syncNow();
      reply(this.botSync.getStatus());
    }),
    "bot.list": ({ remote, reply, params }) => {
      if (remote) return reply(new RemotePolicy().groups.bots(params?.available === true));
      // 列表即初始化旧 Bot 文件；单个损坏目录不应阻止整个列表与群聊加载。
      reply(daemonDb.listBots().map((b) => {
        try { ensureBotFiles(b); } catch (err) { console.error(`[Bots] 初始化 ${b.id} 文件失败: ${String(err)}`); }
        return this.botView(b);
      }));
    },
    "bot.get": ({ params, reply }) => {
      const bot = this.requireBot(String(params.botId || ""));
      ensureBotFiles(bot);
      reply(this.botView(bot));
    },
    "bot.templates": ({ reply }) => {
      reply(BOT_TEMPLATES);
    },
    "bot.export": ({ params, reply }) => {
      const bot = this.requireBot(String(params.botId || ""));
      const automations = daemonDb.listBotAutomations(bot.id).map(automationView);
      reply(buildBotPackageBundle(bot, automations));
    },
    "bot.import": ({ params, reply }) => {
      const bundle = parseBotPackageBundle(params.bundle);
      const name = String(params.name || bundle.name).trim();
      if (!name) throw new Error("机器人名称不能为空");
      const availableExperts = expertRegistry.listExperts();
      const expertId = availableExperts.some((e) => e.id === bundle.expertId)
        ? bundle.expertId
        : availableExperts.find((e) => e.id === "expert-general-assistant")?.id ?? availableExperts[0]?.id ?? "";
      if (!expertId) throw new Error("没有可用的专家基座");
      const botId = `bot_${randomUUID().slice(0, 8)}`;
      const directory = defaultBotDirectory(botId);
      const bot: Parameters<typeof daemonDb.createBot>[0] = {
        id: botId,
        name: name.slice(0, 40),
        avatar: bundle.avatar,
        expertId,
        persona: bundle.persona,
        preferredModelId: null,
        directory,
        projectPath: this.validateBotProject(params.projectPath),
        enabled: true,
        // 导入的 Bot 默认开启人工审批，防止不可信包绕过审批策略
        approvalMode: "manual"
      };
      ensureBotFiles(
        { id: botId, name: bot.name, persona: bot.persona, directory },
        {
          soulContent: bundle.soul || undefined,
          accentColor: bundle.accentColor ?? null,
          skills: bundle.skills.map((s) => ({ id: s.id, name: s.id, line: "", content: s.content }))
        }
      );
      daemonDb.createBot(bot);
      for (const auto of bundle.automations) {
        try {
          const row = this.services.botAutomations.createBotAutomation({
            botId,
            name: auto.name,
            prompt: auto.prompt,
            triggerType: auto.triggerType,
            schedule: auto.schedule,
            timezone: auto.timezone,
            isolation: auto.isolation,
            webhookFilter: auto.webhookFilter,
            requireSignature: true,
            // 导入的自动化一律默认暂停，待所有者审查后手动启用
            enabled: false
          });
          this.services.events.emit({ type: "bot.automation.updated", botId, automationId: row.id });
        } catch (err) {
          console.error(`[Bots] 导入自动化失败 (${auto.name}): ${String(err)}`);
        }
      }
      this.botProfileChanged(botId);
      reply(this.botView(daemonDb.getBot(botId)!));
    }
  };
}
