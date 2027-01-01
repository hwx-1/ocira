import { randomBytes, randomUUID } from "node:crypto";
import { type BotWebhookFilter, parseGitHubCheckTarget } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { clampPrecheckTimeoutSec } from "../../system/bot-precheck.js";
import { automationView, requireBotAutomationGroup } from "../../system/bot-runtime.js";
import { botWebhookServer, webhookPublicBaseUrl } from "../../system/bot-webhook-server.js";
import { requireCheckPolicy } from "../../system/github-check.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class BotAutomationRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "botRuns" | "bots" | "events">) {}

  private requireBotAutomation(automationId: string) {
    const automation = daemonDb.getBotAutomation(automationId);
    if (!automation) throw new Error("自动化不存在");
    this.services.bots.requireBot(automation.bot_id);
    return automation;
  }

  createBotAutomation(params: Record<string, unknown>) {
    const bot = this.services.bots.requireBot(String(params.botId || ""));
    const name = String(params.name || "").trim();
    const prompt = String(params.prompt || "").trim();
    if (!name) throw new Error("自动化名称不能为空");
    if (!prompt) throw new Error("任务提示词不能为空");
    const triggerType =
      params.triggerType === "schedule" || params.triggerType === "once" || params.triggerType === "webhook"
        ? params.triggerType
        : "manual";
    const timezone = String(params.timezone || "Asia/Shanghai");
    const schedule = params.schedule ? String(params.schedule) : null;
    const runAt = typeof params.runAt === "number" && Number.isFinite(params.runAt) ? params.runAt : null;
    const precheckCommand = typeof params.precheckCommand === "string" && params.precheckCommand.trim()
      ? params.precheckCommand.trim().slice(0, 1000)
      : null;
    const precheckTimeoutSec = clampPrecheckTimeoutSec(
      typeof params.precheckTimeoutSec === "number" ? params.precheckTimeoutSec : undefined
    );
    const webhookFilter = this.parseBotWebhookFilter(params.webhookFilter);
    const enabled = webhookFilter.gitHubCheck ? params.enabled === true : params.enabled !== false;
    const groupId = params.groupId ? requireBotAutomationGroup(String(params.groupId), bot.id).id : null;
    const projectPath = groupId ? null : this.services.bots.validateBotProject(params.projectPath);
    const isolation = webhookFilter.gitHubCheck
      ? (params.isolation === "local" ? "local" : "worktree")
      : (params.isolation === "worktree" ? "worktree" : "local");
    const scheduleState = this.services.botRuns.botRuntime.validateSchedule(schedule, timezone, enabled, triggerType, runAt);
    if (webhookFilter.gitHubCheck) requireCheckPolicy({ trigger_type: triggerType, group_id: groupId, isolation,
      project_path: projectPath, require_signature: Number(params.requireSignature !== false) });
    const id = `auto_${randomUUID().slice(0, 10)}`;
    const webhookToken = triggerType === "webhook" ? randomBytes(24).toString("base64url") : null;
    const signingKey = triggerType === "webhook" ? randomBytes(32).toString("base64url") : null;
    const row = daemonDb.createBotAutomation({
      id, botId: bot.id, name: name.slice(0, 80), prompt: prompt.slice(0, 20_000), enabled,
      triggerType, projectPath, groupId, isolation, schedule, timezone,
      runAt, precheckCommand, precheckTimeoutSec,
      nextRunAt: scheduleState.nextRunAt,
      webhookToken, webhookSigningKey: signingKey, webhookFilter,
      requireSignature: params.requireSignature !== false
    });
    return row;
  }

  private applyAutomationPatch(current: ReturnType<BotAutomationRpc["requireBotAutomation"]>, params: Record<string, unknown>) {
    const bot = this.services.bots.requireBot(current.bot_id);
    const triggerType = current.trigger_type;
    const enabled = params.enabled === undefined ? current.enabled !== 0 : params.enabled !== false;
    const schedule = params.schedule === undefined ? current.schedule : params.schedule ? String(params.schedule) : null;
    const timezone = params.timezone === undefined ? current.timezone : String(params.timezone || "Asia/Shanghai");
    const runAt = params.runAt === undefined
      ? (current.run_at ?? null)
      : (typeof params.runAt === "number" && Number.isFinite(params.runAt) ? params.runAt : null);
    const scheduleState = this.services.botRuns.botRuntime.validateSchedule(schedule, timezone, enabled, triggerType, runAt);
    const patch: Parameters<typeof daemonDb.updateBotAutomation>[1] = {
      enabled,
      schedule,
      timezone,
      runAt,
      nextRunAt: triggerType === "schedule"
        ? (enabled ? (scheduleState.nextRunAt ?? (current.next_run_at && current.next_run_at > Date.now() ? current.next_run_at : null)) : null)
        : triggerType === "once"
          ? (enabled ? runAt : null)
          : null
    };
    if (params.precheckCommand !== undefined) {
      patch.precheckCommand = typeof params.precheckCommand === "string" && params.precheckCommand.trim()
        ? params.precheckCommand.trim().slice(0, 1000)
        : null;
    }
    if (params.precheckTimeoutSec !== undefined) {
      patch.precheckTimeoutSec = clampPrecheckTimeoutSec(
        typeof params.precheckTimeoutSec === "number" ? params.precheckTimeoutSec : undefined
      );
    }
    // 修改 cron 后必须总是重新计算；validateSchedule 返回新的未来时间。
    if (triggerType === "schedule" && enabled) patch.nextRunAt = scheduleState.nextRunAt;
    if (params.name !== undefined) {
      const name = String(params.name).trim();
      if (!name) throw new Error("自动化名称不能为空");
      patch.name = name.slice(0, 80);
    }
    if (params.prompt !== undefined) {
      const prompt = String(params.prompt).trim();
      if (!prompt) throw new Error("任务提示词不能为空");
      patch.prompt = prompt.slice(0, 20_000);
    }
    if (params.groupId !== undefined) {
      patch.groupId = params.groupId ? requireBotAutomationGroup(String(params.groupId), bot.id).id : null;
    }
    const groupId = patch.groupId === undefined ? current.group_id : patch.groupId;
    if (groupId) patch.projectPath = null;
    else if (params.projectPath !== undefined) patch.projectPath = this.services.bots.validateBotProject(params.projectPath);
    if (params.isolation !== undefined) patch.isolation = params.isolation === "worktree" ? "worktree" : "local";
    if (params.webhookFilter !== undefined) patch.webhookFilter = this.parseBotWebhookFilter(params.webhookFilter);
    if (params.requireSignature !== undefined) patch.requireSignature = params.requireSignature !== false;
    const oldFilter = automationView(current).webhookFilter;
    const nextFilter = patch.webhookFilter ?? oldFilter;
    if (oldFilter.gitHubCheck && !nextFilter.gitHubCheck) throw new Error("GitHub 检查不能降级为通用 Webhook");
    if (nextFilter.gitHubCheck) requireCheckPolicy({ trigger_type: triggerType, group_id: groupId,
      isolation: patch.isolation ?? current.isolation, require_signature: Number(patch.requireSignature ?? current.require_signature),
      project_path: patch.projectPath === undefined ? current.project_path : patch.projectPath });
    daemonDb.updateBotAutomation(current.id, patch);
    return this.requireBotAutomation(current.id);
  }

  private parseBotWebhookFilter(value: unknown): BotWebhookFilter {
    if (value === undefined || value === null || value === "") return {};
    let parsed = value;
    if (typeof value === "string") {
      try { parsed = JSON.parse(value); } catch { throw new Error("Webhook 过滤条件必须是合法 JSON"); }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Webhook 过滤条件必须是对象");
    const filter = parsed as { gitHubCheck?: unknown; events?: unknown; type?: unknown; rules?: unknown };
    if (filter.gitHubCheck !== undefined) {
      return { events: ["check_run"], gitHubCheck: parseGitHubCheckTarget(filter.gitHubCheck) };
    }
    if (filter.events !== undefined && (!Array.isArray(filter.events) || filter.events.some((e) => typeof e !== "string"))) {
      throw new Error("events 必须是字符串数组");
    }
    if (filter.type !== undefined && typeof filter.type !== "string") throw new Error("type 必须是字符串");
    if (filter.rules !== undefined && !Array.isArray(filter.rules)) throw new Error("rules 必须是数组");
    const rules = (filter.rules ?? []) as Array<{ path?: unknown; op?: unknown; value?: unknown }>;
    for (const rule of rules) {
      if (!rule || typeof rule.path !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(rule.path)) throw new Error("过滤字段路径不合法");
      if (rule.op !== "equals" && rule.op !== "contains" && rule.op !== "in") throw new Error("过滤操作仅支持 equals/contains/in");
      if (rule.value === undefined || rule.value === null) throw new Error("过滤值不能为空");
    }
    return {
      events: (filter.events as string[] | undefined)?.map((e) => e.slice(0, 80)),
      type: filter.type ? String(filter.type).slice(0, 80) : undefined,
      rules: rules.map((r) => ({ path: String(r.path), op: r.op as "equals" | "contains" | "in", value: r.value as string | number | boolean | Array<string | number | boolean> }))
    };
  }

  private botAutomationSecret(automationId: string, signingKey?: string) {
    const row = this.requireBotAutomation(automationId);
    const base = webhookPublicBaseUrl();
    const token = row.webhook_token ?? "";
    return {
      automation: automationView(row),
      webhookUrl: `${base.replace(/\/$/, "")}/v1/bots/webhooks/${encodeURIComponent(token)}`,
      signingKey: signingKey ?? row.webhook_signing_key ?? ""
    };
  }

  readonly routes: RpcRoutes = {
    "bot.automation.list": ({ params, reply }) => {
      const botId = params.botId ? String(params.botId) : undefined;
      if (botId) this.services.bots.requireBot(botId);
      const automations = daemonDb.listBotAutomations(botId).map(automationView);
      reply({ automations, webhook: botWebhookServer.status() });
    },
    "bot.automation.create": ({ params, reply }) => {
      const result = this.createBotAutomation(params);
      this.services.events.emit({ type: "bot.automation.updated", botId: result.bot_id, automationId: result.id });
      reply(this.botAutomationSecret(result.id));
    },
    "bot.automation.update": ({ params, reply }) => {
      const automationId = String(params.automationId || "");
      const current = this.requireBotAutomation(automationId);
      const next = this.applyAutomationPatch(current, params);
      this.services.events.emit({ type: "bot.automation.updated", botId: current.bot_id, automationId });
      reply(automationView(next));
    },
    "bot.automation.delete": ({ params, reply }) => {
      const current = this.requireBotAutomation(String(params.automationId || ""));
      if (daemonDb.hasActiveBotRun(current.id)) throw new Error("自动化仍有运行中任务，请先取消后再删除");
      const deleted = daemonDb.deleteBotAutomation(current.id);
      this.services.events.emit({ type: "bot.automation.updated", botId: current.bot_id, automationId: current.id });
      reply({ deleted });
    },
    "bot.automation.runNow": ({ params, reply }) => {
      const automation = this.requireBotAutomation(String(params.automationId || ""));
      const result = this.services.botRuns.botRuntime.trigger({
        automationId: automation.id,
        source: "manual",
        prompt: params.prompt ? String(params.prompt) : undefined,
        allowOverlap: params.allowOverlap === true
      });
      reply({ run: result.run, duplicated: result.duplicated ?? false });
    },
    "bot.webhook.rotate": ({ params, reply }) => {
      const current = this.requireBotAutomation(String(params.automationId || ""));
      if (current.trigger_type !== "webhook") throw new Error("只有 Webhook 自动化可以轮换密钥");
      const token = randomBytes(24).toString("base64url");
      const signingKey = randomBytes(32).toString("base64url");
      daemonDb.updateBotAutomation(current.id, { webhookToken: token, webhookSigningKey: signingKey });
      this.services.events.emit({ type: "bot.automation.updated", botId: current.bot_id, automationId: current.id });
      reply(this.botAutomationSecret(current.id, signingKey));
    },
    "bot.webhook.secret": ({ params, reply }) => {
      const current = this.requireBotAutomation(String(params.automationId || ""));
      if (!current.webhook_signing_key) throw new Error("该自动化没有签名密钥");
      reply(this.botAutomationSecret(current.id, current.webhook_signing_key));
    }
  };
}
