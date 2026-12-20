import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BotAutomation,
  BotRun,
  BotRunStatus,
  BotTriggerType,
  BotWebhookFilter,
  BotWebhookStatus,
  GitHubCheckSource
} from "@myagent/protocol-sdk";
import { daemonDb, type BotAutomationRow, type BotRow, type BotRunRow, type TaskRow } from "../db/sqlite.js";
import { buildDirectives } from "./directives.js";
import { composeBotTaskInput, loadBotPrompt } from "./bot-store.js";
import { nextRunAt, parseSchedule, scheduleKey } from "./bot-schedule.js";
import { runAutomationPrecheck } from "./bot-precheck.js";
import { reminderIssue } from "./bot-reminders.js";
import { decideBotRun, runEvidence } from "./bot-review.js";
import { checkForRun, requireCheckPolicy } from "./github-check.js";
import { parseGitHubCheckTarget } from "@myagent/protocol-sdk";

export interface BotDispatchRequest {
  runId: string;
  bot: BotRow;
  automation: BotAutomationRow;
  projectPath: string;
  prompt: string;
  effectivePrompt: string;
  requireApproval: boolean;
  hasUntrustedEvent?: boolean;
  gitHubCheck?: GitHubCheckSource;
}

export interface BotDispatchResult {
  workerId: string | null;
  taskId: string;
  status: string;
}

export interface BotRuntimeHooks {
  dispatch: (request: BotDispatchRequest) => BotDispatchResult;
  cancelTask: (taskId: string) => void;
  emit: (event: Record<string, unknown>) => void;
  webhookStatus?: () => BotWebhookStatus;
  sweepReminders?: () => void;
}

export class DuplicateWebhookDelivery extends Error {}

export interface TriggerBotRunInput {
  automationId: string;
  source: BotTriggerType;
  prompt?: string;
  externalEvent?: string | null;
  scheduledAt?: number;
  deliveryId?: string | null;
  eventName?: string | null;
  requestHash?: string | null;
  contentHash?: string | null;
  gitHubCheck?: GitHubCheckSource;
  /** false 时只创建 skipped 记录（如重叠执行），不调用派发器 */
  allowOverlap?: boolean;
}

const TERMINAL = new Set<BotRunStatus>(["completed", "failed", "cancelled", "interrupted", "skipped", "skipped_precheck"]);
const RESULT_MAX = 16 * 1024;

function parseFilter(raw: string): BotWebhookFilter {
  try {
    const parsed = JSON.parse(raw || "{}") as BotWebhookFilter;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function automationView(row: BotAutomationRow): BotAutomation {
  return {
    id: row.id,
    botId: row.bot_id,
    name: row.name,
    prompt: row.prompt,
    enabled: row.enabled !== 0,
    triggerType: row.trigger_type,
    projectPath: row.project_path,
    groupId: row.group_id,
    isolation: row.isolation,
    schedule: row.schedule,
    timezone: row.timezone,
    runAt: row.run_at ?? null,
    precheckCommand: row.precheck_command ?? null,
    precheckTimeoutSec: row.precheck_timeout_sec ?? 60,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastRunStatus: row.last_run_status,
    webhookToken: row.webhook_token,
    webhookFilter: parseFilter(row.webhook_filter),
    requireSignature: row.require_signature !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/** 子任务派生时完整继承父任务的 Bot 安全上下文，防止 task.spawn 绕过审批或记忆隔离。 */
export function inheritedTaskSecurity(parent: Pick<TaskRow, "botId" | "requirePlanApproval" | "untrustedEvent"> | undefined) {
  return {
    botId: parent?.botId ?? undefined,
    requirePlanApproval: parent?.requirePlanApproval === 1,
    untrustedEvent: parent?.untrustedEvent === 1
  };
}

/** 只有显式要求人工审批的 Bot 任务覆盖全局策略；approvalMode=policy 时沿用全局。 */
export function botRequiresManualApproval(task: Pick<TaskRow, "botId" | "requirePlanApproval"> | undefined): boolean {
  return Boolean(task?.botId) && task?.requirePlanApproval === 1;
}

export function requireBotAutomationGroup(groupId: string, botId: string) {
  const group = daemonDb.getGroup(groupId);
  if (!group) throw new Error("自动化的目标群聊已删除，请更新运行位置");
  if (!daemonDb.listGroupMembers(groupId).includes(botId)) throw new Error("Bot 已不在目标群聊中");
  return group;
}

export function runView(row: BotRunRow): BotRun {
  const evidence = runEvidence(row);
  const issue = reminderIssue(row.id, evidence.checkpoint?.attemptId);
  return {
    ...evidence,
    ...(issue && { reminderIssue: issue }),
    ...(row.trigger_type === "webhook" && { gitHubCheck: checkForRun(row.id) }),
    id: row.id,
    automationId: row.automation_id,
    botId: row.bot_id,
    triggerType: row.trigger_type,
    status: row.status,
    scheduledKey: row.scheduled_key,
    ...(row.scheduled_at != null && { scheduledAt: row.scheduled_at }),
    ...(row.scheduled_timezone && { scheduledTimezone: row.scheduled_timezone }),
    deliveryId: row.delivery_id,
    eventName: row.event_name,
    taskId: row.task_id,
    workerId: row.worker_id,
    projectPath: row.project_path,
    prompt: row.prompt,
    result: row.result,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at
  };
}

function clipResult(value: string | null): string | null {
  if (!value) return null;
  const text = value.trim();
  return text.length > RESULT_MAX ? `${text.slice(-RESULT_MAX)}\n…（结果已截断）` : text;
}

/** Keep a Bot's waiting state in the same transaction as the decision and its event. */
export function persistBotApproval(taskId: string, type: string) {
  const run = daemonDb.getBotRunByTask(taskId);
  if (!run || TERMINAL.has(run.status)) return;
  if (type !== "approval.required" && (type !== "approval.resolved" || run.status !== "waiting_approval")) return;
  const waiting = type === "approval.required" || daemonDb.listPendingApprovals().some(a => a.taskId === taskId);
  const status = waiting ? "waiting_approval" : "running";
  if (run.status !== status) daemonDb.updateBotRun(run.id, { status });
  return { type: "bot.run.updated", botId: run.bot_id, runId: run.id, taskId, status };
}

/** Used both by live event consumers and the transactional recovery path. */
export function persistBotOutcome(taskId: string, status: string | undefined, notifications: Record<string, unknown>[],
  details?: { result?: string; error?: string }) {
  const row = daemonDb.getBotRunByTask(taskId);
  if (!row || TERMINAL.has(row.status)) return;
  const next: BotRunStatus = status === "waiting_input" || status === "completed" || status === "cancelled" ||
    status === "interrupted" ? status : "failed";
  const error = next === "failed" ? clipResult(details?.error ?? null) || "任务执行失败，请打开任务查看节点错误。" :
    next === "cancelled" ? "运行已取消" : next === "interrupted"
      ? clipResult(details?.error ?? null) || "执行已中断，请核对现有结果后决定是否继续。" : null;
  // Only legacy event-only callers lack a settlement. Never reuse earlier DAG output for a new receipt.
  const result = next === "completed" || next === "waiting_input"
    ? clipResult(details ? details.result ?? null : daemonDb.getLatestTaskOutput(taskId)) : null;
  if (!daemonDb.updateBotRun(row.id, { status: next, result, error })) return;
  const run = { botId: row.bot_id, runId: row.id, status: next, taskId };
  if (next !== "waiting_input") {
    daemonDb.updateBotAutomation(row.automation_id, { lastRunAt: row.created_at, lastRunStatus: next });
    notifications.push({ type: "bot.automation.updated", botId: row.bot_id, automationId: row.automation_id });
    if (next !== "interrupted") notifications.push({ type: "bot.run.finished", ...run, error });
  }
  notifications.push({ type: "bot.run.updated", ...run });
  return row.id;
}

/** 通用事件过滤：只支持声明式字段比较，不执行外部表达式。 */
export function webhookMatches(filter: BotWebhookFilter, payload: unknown, eventName?: string | null): boolean {
  if (filter.events?.length && (!eventName || !filter.events.includes(eventName))) return false;
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const type = filter.type;
  if (type) {
    const actual = typeof record.type === "string" ? record.type : typeof record.event === "string" ? record.event : "";
    if (actual !== type) return false;
  }
  const readPath = (source: unknown, dotPath: string): unknown => {
    let current = source;
    for (const key of dotPath.split(".").filter(Boolean)) {
      if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
      current = (current as Record<string, unknown>)[key];
    }
    return current;
  };
  for (const rule of filter.rules ?? []) {
    if (!rule || typeof rule.path !== "string" || !rule.path.trim()) return false;
    const actual = readPath(payload, rule.path.trim());
    const expected = rule.value;
    if (rule.op === "equals") {
      if (Array.isArray(expected) ? !expected.some((v) => String(v) === String(actual)) : String(actual) !== String(expected)) return false;
    } else if (rule.op === "contains") {
      if (actual === undefined || actual === null || !String(actual).includes(String(expected))) return false;
    } else if (rule.op === "in") {
      const list = Array.isArray(expected) ? expected : String(expected).split(",");
      if (!list.some((v) => String(v) === String(actual))) return false;
    } else {
      return false;
    }
  }
  return true;
}

export class BotRuntime {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private started = false;
  private startupCutoff = -1;

  public constructor(private readonly hooks: BotRuntimeHooks) {}

  public start() {
    if (this.started) return;
    this.started = true;
    const interrupted = daemonDb.interruptOrphanedBotRuns();
    if (interrupted > 0) console.log(`[Bots] ${interrupted} 个重启前未结束的运行已标记 interrupted`);
    // Preserve the startup cutoff even if storage is briefly unavailable. A retry
    // must never turn a missed cycle into a live dispatch.
    this.startupCutoff = Date.now();
    for (const automation of daemonDb.listBotAutomations()) {
      if (automation.enabled && automation.trigger_type === "schedule" &&
          (automation.next_run_at === null || automation.next_run_at <= this.startupCutoff)) {
        this.advanceSchedule(automation, this.startupCutoff);
      }
    }
    this.timer = setInterval(() => void this.tick(), 15_000);
    this.timer.unref?.();
    void this.tick();
  }

  public stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }

  public async tick(now = Date.now()) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.hooks.sweepReminders?.();
      for (const automation of daemonDb.listDueBotAutomations(now)) {
        if (automation.trigger_type === "once") {
          await this.advanceOnce(automation, now);
        } else {
          await this.advanceSchedule(automation, now);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** 执行一次性提醒（trigger_type === "once"）：原子抢占并自动停用，永不重复触发。 */
  private async advanceOnce(snapshot: BotAutomationRow, now: number) {
    const due = snapshot.run_at ?? null;
    if (due === null) return;
    try {
      const reservation = daemonDb.db.transaction(() => {
        const claimed = daemonDb.db.prepare(`UPDATE bot_automations SET enabled=0, next_run_at=NULL, updated_at=?
          WHERE id=? AND enabled=1 AND trigger_type='once' AND run_at IS ? AND bot_id=?`)
          .run(Date.now(), snapshot.id, due, snapshot.bot_id);
        if (!claimed.changes) return;
        const automation = daemonDb.getBotAutomation(snapshot.id)!;
        const bot = daemonDb.getBot(automation.bot_id);
        const { run, duplicated } = daemonDb.createBotRun({
          id: `run_${randomUUID().slice(0, 10)}`,
          automationId: automation.id,
          botId: automation.bot_id,
          triggerType: "once",
          scheduledKey: `once:${due}`,
          scheduledAt: due,
          scheduledTimezone: automation.timezone,
          projectPath: automation.project_path || bot?.project_path || null,
          prompt: automation.prompt
        });
        if (duplicated) return;
        if (!bot?.enabled) {
          const error = "Bot 已暂停，一次性提醒未执行。";
          daemonDb.updateBotRun(run.id, { status: "skipped", error });
          daemonDb.updateBotAutomation(automation.id, { lastRunAt: run.created_at, lastRunStatus: "skipped" });
          return { run, automation };
        }
        return { run, bot, automation };
      })();
      if (!reservation) return;
      const { run, bot, automation } = reservation;
      this.hooks.emit({ type: "bot.automation.updated", botId: automation.bot_id, automationId: automation.id });
      if (!bot) return this.emitRun(run.id, run.bot_id);
      if (await this.blockedByPrecheck(automation, bot, run)) return;
      this.dispatchRegistered({ automationId: automation.id, source: "once", scheduledAt: due }, automation, bot, run);
    } catch (err) {
      console.error(`[Bots] 一次性提醒派发失败 ${snapshot.id}: ${String(err)}`);
    }
  }

  /** 对标 Orca `--precheck`：仅在定时/一次性自动触发时运行，非 0 退出直接记 `skipped_precheck`（零 Token 消耗）。 */
  private async blockedByPrecheck(automation: BotAutomationRow, bot: BotRow, run: BotRunRow): Promise<boolean> {
    const cmd = automation.precheck_command?.trim();
    if (!cmd) return false;
    let cwd: string | null = null;
    try {
      cwd = this.resolveProject(bot, automation);
    } catch {
      cwd = automation.project_path || bot.project_path || null;
    }
    const res = await runAutomationPrecheck(cmd, cwd, automation.precheck_timeout_sec);
    if (res.ok) return false;
    const error = res.reason || "precheck 未通过，跳过本轮执行";
    daemonDb.updateBotRun(run.id, { status: "skipped_precheck", error });
    daemonDb.updateBotAutomation(automation.id, { lastRunAt: run.created_at, lastRunStatus: "skipped_precheck" });
    this.hooks.emit({ type: "bot.automation.updated", botId: bot.id, automationId: automation.id });
    this.emitRun(run.id, bot.id);
    return true;
  }

  /** Claim one occurrence. No filesystem operation, event or dispatch runs before COMMIT. */
  private async advanceSchedule(snapshot: BotAutomationRow, now: number) {
    const due = snapshot.next_run_at;
    let next: number | null = null;
    try {
      next = nextRunAt(snapshot.schedule ?? "", snapshot.timezone, now);
    } catch {
      // Only invalid expressions are disabled. A transient SQLite failure leaves the cursor intact.
      console.error(`[Bots] 停用无效调度 ${snapshot.id}`);
    }
    try {
      const reservation = daemonDb.db.transaction(() => {
        const claimed = daemonDb.db.prepare(`UPDATE bot_automations SET next_run_at=?, enabled=?, updated_at=?
          WHERE id=? AND enabled=1 AND trigger_type='schedule' AND next_run_at IS ?
            AND schedule IS ? AND timezone=? AND bot_id=?`)
          .run(next, next === null ? 0 : 1, Date.now(), snapshot.id, due, snapshot.schedule, snapshot.timezone, snapshot.bot_id);
        if (!claimed.changes || next === null || due === null) return;
        const automation = daemonDb.getBotAutomation(snapshot.id)!;
        const bot = daemonDb.getBot(automation.bot_id);
        const { run, duplicated } = daemonDb.createBotRun({
          id: `run_${randomUUID().slice(0, 10)}`, automationId: automation.id, botId: automation.bot_id,
          triggerType: "schedule", scheduledKey: scheduleKey(due), scheduledAt: due, scheduledTimezone: automation.timezone,
          projectPath: automation.project_path || bot?.project_path || null, prompt: automation.prompt
        });
        if (duplicated) return;
        const expired = due <= this.startupCutoff || now - due >= 60_000;
        if (expired || !bot?.enabled || parseFilter(automation.webhook_filter).gitHubCheck) {
          const error = expired ? "停机或长时间阻塞期间错过该调度周期，未补跑。" : "Bot 已暂停或自动化配置已变化。";
          daemonDb.updateBotRun(run.id, { status: "skipped", error });
          daemonDb.updateBotAutomation(automation.id, { lastRunAt: run.created_at, lastRunStatus: "skipped" });
          return { run, automation };
        }
        return { run, bot, automation };
      })();
      if (!reservation) return;
      const { run, bot, automation } = reservation;
      if (!bot) return this.emitRun(run.id, run.bot_id);
      if (await this.blockedByPrecheck(automation, bot, run)) return;
      this.dispatchRegistered({ automationId: automation.id, source: "schedule", scheduledAt: due! }, automation, bot, run);
    } catch (err) {
      console.error(`[Bots] 调度登记或派发失败 ${snapshot.id}: ${String(err)}`);
    }
  }

  public validateSchedule(
    expression: string | null | undefined,
    timezone: string,
    enabled: boolean,
    trigger: BotTriggerType,
    runAt?: number | null
  ) {
    if (trigger === "once") {
      if (typeof runAt !== "number" || !Number.isFinite(runAt) || runAt <= 0) {
        throw new Error("一次性提醒必须指定有效的触发时间（runAt）");
      }
      return { nextRunAt: enabled ? runAt : null };
    }
    if (trigger !== "schedule") return { nextRunAt: null };
    if (!expression?.trim()) throw new Error("定时自动化必须填写 cron 或预设");
    const descriptor = parseSchedule(expression, timezone);
    // 即使停用也验证表达式，保证启用时可计算；nextRunAt 仅在启用时保存。
    const next = nextRunAt(descriptor.expression, descriptor.timezone, Date.now());
    return { nextRunAt: enabled ? next : null };
  }

  public resolveProject(bot: BotRow, automation: BotAutomationRow): string {
    const group = automation.group_id ? requireBotAutomationGroup(automation.group_id, bot.id) : undefined;
    const candidate = group?.project_path || automation.project_path || bot.project_path || daemonDb.listProjects()[0]?.path;
    if (!candidate) throw new Error("请为 Bot 或自动化选择项目");
    const resolved = path.resolve(candidate);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw new Error(`项目目录不存在: ${resolved}`);
    return resolved;
  }

  public trigger(input: TriggerBotRunInput): { run: BotRun; duplicated?: boolean; skipped?: boolean } {
    const automation = daemonDb.getBotAutomation(input.automationId);
    if (!automation) throw new Error("自动化不存在");
    if (!automation.enabled) throw new Error("自动化已停用");
    const bot = daemonDb.getBot(automation.bot_id);
    if (!bot) throw new Error("Bot 已删除");
    if (!bot.enabled) throw new Error("Bot 已停用");
    const check = input.gitHubCheck;
    const filter = parseFilter(automation.webhook_filter);
    if (filter.gitHubCheck || check) {
      requireCheckPolicy(automation);
      const target = parseGitHubCheckTarget(filter.gitHubCheck);
      if (input.source !== "webhook" || !input.externalEvent || !check || check.repository !== target.repository ||
        check.pullNumber !== target.pullNumber) throw new Error("此任务仅接收已核对的 GitHub 检查事件");
    }

    const scheduledAt = input.source === "schedule" ? input.scheduledAt ?? Date.now() : undefined;
    const scheduledKey = scheduledAt === undefined ? null : scheduleKey(scheduledAt);
    const deliveryId = input.deliveryId ? input.deliveryId.slice(0, 160) : null;
    const created = daemonDb.db.transaction(() => {
      const result = daemonDb.createBotRun({
        id: `run_${randomUUID().slice(0, 10)}`,
        automationId: automation.id,
        botId: bot.id,
        triggerType: input.source,
        status: "queued",
        scheduledKey, scheduledAt, scheduledTimezone: scheduledKey ? automation.timezone : undefined,
        deliveryId,
        eventName: input.eventName ?? null,
        projectPath: automation.project_path || bot.project_path,
        prompt: input.prompt || automation.prompt
      });
      if (result.duplicated) {
        if (input.source === "webhook") throw new DuplicateWebhookDelivery("投递记录已存在");
        return result;
      }
      // The run insertion holds the write lock. Reserve the delivery and its original run
      // together, before any external dispatch. A conflicting receipt rolls back this run.
      if (input.source === "webhook" && deliveryId) {
        const existing = daemonDb.getBotWebhookReceipt(automation.id, deliveryId, input.requestHash);
        if (existing || !daemonDb.recordBotWebhookDelivery({
          automationId: automation.id, deliveryId, requestHash: input.requestHash, contentHash: input.contentHash,
          runId: result.run.id, status: check ? "github-check" : "received"
        })) throw new DuplicateWebhookDelivery("投递记录已存在");
      }
      if (check) daemonDb.db.prepare(
        "INSERT INTO github_check_sources (run_id, automation_id, source) VALUES (?, ?, ?)"
      ).run(result.run.id, automation.id, JSON.stringify(check));
      return result;
    })();
    if (created.duplicated) {
      return { run: runView(created.run), duplicated: true };
    }
    return this.dispatchRegistered(input, automation, bot, created.run);
  }

  private dispatchRegistered(input: TriggerBotRunInput, automation: BotAutomationRow, bot: BotRow, run: BotRunRow) {
    const check = input.gitHubCheck;
    const emitUpdate = () => {
      const current = daemonDb.getBotRun(run.id);
      if (current) this.hooks.emit({ type: "bot.run.updated", botId: bot.id, runId: run.id, status: current.status, taskId: current.task_id });
    };

    if (input.allowOverlap !== true && daemonDb.hasActiveBotRun(automation.id, run.id)) {
      const error = "上一次运行尚未结束，本次触发已跳过";
      daemonDb.updateBotRun(run.id, { status: "skipped", error });
      this.finishAutomation(run, "skipped", { error });
      emitUpdate();
      return { run: runView(daemonDb.getBotRun(run.id)!), skipped: true };
    }

    try {
      const projectPath = this.resolveProject(bot, automation);
      // Group roles are resolved once at execution time. An external trigger must
      // not inherit public group history or workspace metadata through this path.
      const payload = { instruction: input.prompt || automation.prompt, externalEvent: input.externalEvent };
      const effectivePrompt = automation.group_id ? composeBotTaskInput(payload) : [
        loadBotPrompt(bot, { projectPath, ...payload, includeMemory: false }),
        buildDirectives()
      ].filter(Boolean).join("\n\n");
      const dispatched = this.hooks.dispatch({
        runId: run.id,
        bot,
        automation,
        projectPath,
        prompt: input.prompt || automation.prompt,
        effectivePrompt,
        requireApproval: !!check || bot.approval_mode === "manual",
        gitHubCheck: check,
        hasUntrustedEvent: Boolean(input.externalEvent)
      });
      // A synchronous launch failure or approval can settle before dispatch returns.
      // Never replace that newer state with the launcher's initial status.
      const state = daemonDb.getBotRun(run.id);
      if (state?.status === "queued") {
        const queued = dispatched.status === "queued";
        daemonDb.updateBotRun(run.id, {
          status: queued ? "queued" : "running",
          taskId: dispatched.taskId,
          workerId: dispatched.workerId,
          projectPath,
          startedAt: queued ? null : Date.now()
        });
      }
      const latest = daemonDb.getBotRun(run.id);
      if (latest && !TERMINAL.has(latest.status)) {
        daemonDb.updateBotAutomation(automation.id, { lastRunAt: Date.now(), lastRunStatus: latest.status });
      }
      emitUpdate();
      daemonDb.pruneBotRuns(automation.id, 200);
      return { run: runView(daemonDb.getBotRun(run.id)!) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      daemonDb.updateBotRun(run.id, { status: "failed", error: message });
      this.finishAutomation(run, "failed", { error: message });
      emitUpdate();
      return { run: runView(daemonDb.getBotRun(run.id)!) };
    }
  }

  public onTaskEvent(taskId: string, eventType: string, payload?: { status?: string; approvalId?: string; approved?: boolean }) {
    const runRow = daemonDb.getBotRunByTask(taskId);
    if (!runRow || TERMINAL.has(runRow.status)) return;
    if (eventType === "task.started" && (runRow.status === "queued" || runRow.status === "waiting_input")) {
      daemonDb.updateBotRun(runRow.id, { status: "running", result: null, startedAt: runRow.started_at ?? Date.now() });
      this.emitRun(runRow.id, runRow.bot_id);
      return;
    }
    if (eventType === "approval.required" || eventType === "approval.resolved") {
      const update = persistBotApproval(taskId, eventType);
      if (update) this.hooks.emit(update);
      return;
    }
    if (eventType !== "task.finished") return;
    const notifications: Record<string, unknown>[] = [];
    persistBotOutcome(taskId, payload?.status, notifications);
    for (const event of notifications) this.hooks.emit(event);
  }

  private finishAutomation(run: BotRunRow, status: BotRunStatus, extra: { result?: string | null; error?: string | null }) {
    daemonDb.updateBotAutomation(run.automation_id, { lastRunAt: run.created_at, lastRunStatus: status });
    this.hooks.emit({
      type: "bot.automation.updated",
      botId: run.bot_id,
      automationId: run.automation_id
    });
    if (status === "completed" || status === "failed" || status === "cancelled") {
      const current = daemonDb.getBotRun(run.id);
      this.hooks.emit({
        type: "bot.run.finished",
        botId: run.bot_id,
        runId: run.id,
        status,
        taskId: current?.task_id ?? null,
        error: extra.error ?? null
      });
    }
  }

  private emitRun(runId: string, botId: string) {
    const row = daemonDb.getBotRun(runId);
    if (!row) return;
    this.hooks.emit({ type: "bot.run.updated", botId, runId, status: row.status, taskId: row.task_id });
  }

  public review(runId: string, attemptId: string, decision: unknown): BotRun {
    const { row, changed } = decideBotRun(runId, attemptId, decision);
    if (changed) this.emitRun(row.id, row.bot_id);
    return runView(row);
  }

  public cancel(runId: string): BotRun {
    const run = daemonDb.getBotRun(runId);
    if (!run) throw new Error("运行不存在");
    if (TERMINAL.has(run.status)) return runView(run);
    if (run.task_id) this.hooks.cancelTask(run.task_id);
    // 对尚未创建任务的 queued/启动失败路径也立即终结；已有任务由 task.finished 幂等收尾。
    if (!run.task_id) {
      daemonDb.updateBotRun(runId, { status: "cancelled", error: "运行已取消" });
      this.finishAutomation(run, "cancelled", { error: "运行已取消" });
      this.emitRun(runId, run.bot_id);
    }
    return runView(daemonDb.getBotRun(runId)!);
  }

  public retry(runId: string): BotRun {
    const old = daemonDb.getBotRun(runId);
    if (!old) throw new Error("运行不存在");
    if (!TERMINAL.has(old.status)) throw new Error("运行尚未结束，不能重试");
    if (checkForRun(runId)) throw new Error("请使用当前 GitHub 检查事件，不能重放旧版本");
    // 只复用运行记录中的所有者指令；externalEvent 不持久化到 prompt，因此不会重放旧事件正文。
    const result = this.trigger({ automationId: old.automation_id, source: "manual", prompt: old.prompt });
    return result.run;
  }

  public webhookStatus(): BotWebhookStatus | null {
    return this.hooks.webhookStatus?.() ?? null;
  }
}
