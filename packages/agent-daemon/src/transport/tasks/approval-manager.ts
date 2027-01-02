import { readOnlyGroupFiles } from "../../group-plan/state.js";
import { RemotePolicy } from "../../system/remote-policy.js";
import { randomUUID } from "node:crypto";
import { stricterSandboxMode, type EngineSettings } from "@myagent/protocol-sdk";
import { digest } from "../../git/collab-scan.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import type { ApprovalDecision } from "../../sandbox/approvals.js";
import type { FileAccess } from "../../sandbox/fs-safe.js";
import { executionRequest } from "../../system/group-requests.js";
import { taskToolRestrictions } from "../../orchestrator/tool-policy.js";
import { pendingAttemptId } from "../../system/task-settlement.js";
import { notifyDesktop } from "../../system/notify.js";
import { decideApproval, fullAccessAutoApproval } from "../../sandbox/policy.js";
import { sandboxResourcesCurrent, sandboxSignal, waitForSandboxApproval } from "../../sandbox/runtime/instance-pool.js";
import { taskSandbox } from "../../context/task-sandbox.js";
import { sameTerminalProfile } from "../../sandbox/terminal-isolation.js";
import type { ComputerActionType } from "../../sandbox/computer-use.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import { persistBotApproval, botRequiresManualApproval } from "../../system/bot-runtime.js";
import { recordBotReminder } from "../../system/bot-reminders.js";
import { guardianDecision, reviewWithGuardian } from "../../sandbox/guardian-review.js";
import { reviewLocalApproval } from "../../sandbox/approval-reviewer.js";
import { checkForTask, validateCheckTask } from "../../system/github-check.js";
import type { TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";
import type { DagEngineHooks } from "../../orchestrator/dag-engine.js";
import { liveConversation, localApprovalOwner, sameConversation, selectedConversation, type LiveConversation } from "./conversation-approval.js";

export const TERMINAL_PROFILE_CHANGED = "policy:terminal-profile-changed";

interface PendingApproval {
  resolve: (decision: ApprovalDecision) => void;
  /** Only a live built-in tool can supply this proof. Never reconstructed from persisted payloads. */
  canResumeLocally?: () => boolean;
  conversation?: LiveConversation;
  terminalProfile?: EngineSettings["sandbox"];
  taskMode?: EngineSettings["sandbox"]["mode"];
  taskId: string;
  planRound?: number;
  localOnly?: boolean;
  /** Explicit single-command host escalation; can only be granted by a local desktop human. */
  escalated?: boolean;
  /** MCP approval metadata for granular desktop-only task & persistent scopes. */
  actionType?: string;
  readOnlyMcp?: boolean;
  mcpOperation?: "connect" | "tool" | "grant";
  mcpServerKey?: string;
  mcpServerName?: string;
  mcpToolName?: string;
  /** Keyboard text and rationale belong to the live desktop review only. */
  computerPayload?: Record<string, unknown>;
  invalidated?: string;
  timer?: NodeJS.Timeout;
}

function recordApprovalChange(taskId: string, events: Record<string, unknown>[], change: () => void) {
  return daemonDb.db.transaction(() => {
    change();
    const update = persistBotApproval(taskId, String(events[0].type));
    const remind = update && events[0].type === "approval.required";
    const stored = events.map(value => {
      const event = remind ? { ...value, botReminder: true } : value;
      return { event, seq: daemonDb.appendTaskEvent(taskId, event) };
    });
    if (remind && typeof events[0].approvalId === "string") {
      // plan.review_required is a companion event for the same decision, not another alert.
      recordBotReminder(update.runId, taskId, stored[0].seq, events[0].approvalId);
    }
    return { stored, update };
  })();
}

export class ApprovalManager {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast" | "emit" | "hasOnlineClients">,
    private readonly tasks: Pick<TaskRuntime, "state">
  ) {}

  private readonly pendingApprovals = new Map<string, PendingApproval>();

  isDesktopAttempt(task: TaskRow | undefined, signal?: AbortSignal, allowDelegated = false): boolean {
    if (!task || task.status !== "running" || task.archivedAt || task.botId || task.workerId ||
        task.groupId || task.parentTaskId || task.untrustedEvent || !signal || signal.aborted) return false;
    const entry = this.tasks.state.activeTasks.get(task.id);
    if (!entry?.externalOutput || entry.controller.signal.aborted || entry.delegationOwner !== namedAgentOwner()) return false;
    return (entry.controller.signal === signal || allowDelegated && this.tasks.state.delegatedSignals.get(signal) === entry.controller.signal)
      && entry.attemptId === pendingAttemptId(task.id);
  }

  /**
   * 本机可信工作区任务：包括普通桌面任务，以及本机发起、未携带不可信事件且未强制人工审批的群聊 / Bot 交互任务。
   * 用于工作区权限预设和本机电脑操控。越界外部输出仍只允许 isDesktopAttempt。
   */
  isTrustedLocalWorkspaceAttempt(task: TaskRow | undefined, signal?: AbortSignal, allowDelegated = false): boolean {
    if (this.isDesktopAttempt(task, signal, allowDelegated)) return true;
    if (!task || task.status !== "running" || task.archivedAt || task.untrustedEvent ||
        botRequiresManualApproval(task) || !(task.botId || task.groupId) || !signal || signal.aborted) {
      return false;
    }
    const entry = this.tasks.state.activeTasks.get(task.id);
    if (!entry?.localWorkspace || entry.controller.signal.aborted || entry.delegationOwner !== namedAgentOwner()) return false;
    if (!historySync.canUseTask(task.id, task.createdAt) ||
        (task.groupId && !daemonDb.groupAttemptCurrent(task.id, entry.attemptId))) return false;
    return (entry.controller.signal === signal || allowDelegated && this.tasks.state.delegatedSignals.get(signal) === entry.controller.signal)
      && entry.attemptId === pendingAttemptId(task.id);
  }

  /** Capability discovery, preflight, and the mutation boundary use the same policy.
   * A rule that names particular paths cannot make the whole root writable. */
  fileAccess(task: TaskRow | undefined, signal?: AbortSignal, filePath?: string): FileAccess {
    const settings = engineSettings.get();
    if (settings.sandbox.mode === "read-only") return "read-only";
    if (!task || signal?.aborted || task.archivedAt || task.status !== "running") return "blocked";
    const round = daemonDb.getTaskRound(task.id, task.round);
    if (readOnlyGroupFiles(round?.groupStepKind) || taskToolRestrictions(round?.rawPrompt ?? "").noWrite) return "read-only";
    if (task.groupId && !daemonDb.groupAttemptCurrent(task.id, this.tasks.state.activeTasks.get(task.id)?.attemptId ?? "")) return "blocked";
    let request;
    try { request = executionRequest(task, namedAgentOwner()); } catch { return "blocked"; }
    if (request) {
      if (request.kind === "question") return "read-only";
      if (!this.isTrustedLocalWorkspaceAttempt(task, signal) ||
        filePath && !request.contract.outputs.includes(filePath.replaceAll("\\", "/"))) return "blocked";
      if (!filePath) return "by-path";
    }
    const local = this.isTrustedLocalWorkspaceAttempt(task, signal, true);
    const requireHuman = botRequiresManualApproval(task);
    const result = decideApproval({ actionType: "fs.writeFile", filePath, requireHuman,
      localOrigin: local ? "file" : undefined });
    if (result.decision === "allow") return "allowed";
    if (result.decision === "ask" && local && !requireHuman && historySync.canUseTask(task.id, task.createdAt)) {
      const scope = daemonDb.approvalConversation(task);
      if (scope && daemonDb.conversationGrant(namedAgentOwner(), scope)) return "allowed";
    }
    if (!filePath && settings.approval.allowedWritePaths.length && !requireHuman) return "by-path";
    return result.decision === "ask" ? "approval" : "blocked";
  }

  public async requestApproval(params: {
    /** 调用方需要在广播前关联计划等业务对象时可指定；普通审批自动生成 */
    approvalId?: string;
    taskId: string;
    riskLevel: "medium" | "high";
    actionType: "pty.execCommand" | "fs.writeFile" | "terminal.input" | "terminal.complete" | "plan.review" | "mcp.tool" | "computer.session" | ComputerActionType;
    summary: string;
    payload: { command?: string; filePath?: string; policyPath?: string; unifiedDiff?: string; [key: string]: unknown };
    readOnlyMcp?: boolean;
    mcpOperation?: "connect" | "tool" | "grant";
    requireHuman?: boolean;
    desktopOnly?: boolean;
    escalated?: boolean;
  }, signal?: AbortSignal, localOrigin?: "shell" | "file" | "computer", shellConfined?: boolean, newTextBytes?: number, guardianTerminal?: boolean): Promise<ApprovalDecision> {
    const cancellation = sandboxSignal(params.taskId, signal);
    if (cancellation?.aborted) return Promise.resolve({ approved: false });
    const approvalId = params.approvalId ?? `app_${randomUUID().slice(0, 8)}`;
    const computerPayload = params.desktopOnly && params.actionType.startsWith("computer.") ? params.payload : undefined;
    const storedPayload = computerPayload ? { frontApp: computerPayload.frontApp, source: "agent" } : params.payload;
    const create = () => daemonDb.createApproval({
      id: approvalId,
      taskId: params.taskId,
      attemptId: this.tasks.state.activeTasks.get(params.taskId)?.attemptId,
      actionType: params.actionType,
      summary: params.summary,
      payload: storedPayload
    });

    const task = daemonDb.getTask(params.taskId);
    const localOnly = localOrigin === "file" && params.actionType === "fs.writeFile" && params.payload.externalOutput === true;
    const escalated = localOrigin === "shell" && params.actionType === "pty.execCommand" && params.escalated === true;
    const trustedDesktop = this.isDesktopAttempt(task, signal, !localOnly && !escalated);
    const trustedLocalWorkspace = localOnly
      ? trustedDesktop
      : this.isTrustedLocalWorkspaceAttempt(task, signal, localOrigin !== "computer" && !escalated);
    const request = {
      actionType: params.actionType,
      command: params.payload.command,
      filePath: params.payload.policyPath,
      readOnlyMcp: params.readOnlyMcp,
      mcpOperation: params.mcpOperation,
      localOrigin: trustedLocalWorkspace && (localOrigin !== "computer" || computerPayload) ? localOrigin : undefined,
      shellConfined: localOrigin === "shell" && !escalated && shellConfined,
      externalOutput: localOnly,
      escalated,
      requireHuman: params.requireHuman || escalated || botRequiresManualApproval(task)
    };
    const outcome = decideApproval(request);
    const reviewSettings = engineSettings.get();
    const reviewAttempt = this.tasks.state.activeTasks.get(params.taskId);
    // Only a built-in workspace tool may reuse a local grant. Do not widen the sandbox,
    // bypass a hard denial, or transfer it to human-only, external or remote operations.
    const localTool = (request.localOrigin === "file" && params.actionType === "fs.writeFile") ||
      (request.localOrigin === "shell" && params.actionType === "pty.execCommand");
    const conversation = task && outcome.decision === "ask" && localTool && !localOnly && !escalated && !params.desktopOnly &&
      !request.requireHuman ? liveConversation(task, latest =>
        !cancellation?.aborted && this.tasks.state.activeTasks.get(task.id) === reviewAttempt &&
        this.isTrustedLocalWorkspaceAttempt(latest, signal, true) && !botRequiresManualApproval(latest) &&
        decideApproval(request).decision !== "deny") : undefined;
    const conversationGrantCurrent = conversation?.authorization();
    const terminalReview = localOrigin === "shell" && !escalated && guardianTerminal === true && Boolean(reviewAttempt?.externalOutput &&
      reviewAttempt.controller.signal === signal && reviewAttempt.delegationOwner === namedAgentOwner());
    const reviewTarget = terminalReview ? params.payload.command : params.payload.policyPath;
    const eligible = outcome.decision === "ask" && !conversationGrantCurrent && (localOrigin === "file" || terminalReview) && reviewLocalApproval(reviewSettings, {
      actionType: params.actionType,
      trustedDesktop,
      requiresHuman: Boolean(params.requireHuman || task?.requirePlanApproval),
      externalOutput: localOnly,
      target: params.payload.policyPath,
      confinedTerminal: terminalReview,
      command: params.payload.command,
      newTextBytes
    });
    let reviewed = false;
    if (eligible && task) {
      const round = daemonDb.getTaskRound(task.id, task.round);
      const model = round?.modelSelection;
      // Use only the exact existing API endpoint. No local CLI or fallback
      // provider may receive this data; default and legacy opt-ins stay manual.
      if (model?.endpointId && model.source === "official" && round?.rawPrompt && !round.attachmentIds.length) {
        const recordReview = (event: Record<string, unknown>, change: () => void) => {
          const { stored, update } = recordApprovalChange(params.taskId, [{
            taskId: params.taskId, approvalId, reviewer: "codex-guardian",
            reviewedPath: reviewTarget, round: task.round, ...event
          }], change);
          for (const { event, seq } of stored) this.host.broadcast(event, seq);
          if (update) this.host.emit(update);
        };
        // This event contains only the canonical relative path, not the patch
        // or user prompt; it never enters the interactive approval queue.
        recordReview({ type: "approval.review_started", reviewStatus: "inProgress" }, () => {});
        const deadline = AbortSignal.timeout(12_000);
        const reviewSignal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
        const verdict = await waitForSandboxApproval(params.taskId, reviewWithGuardian({
          userRequest: round.rawPrompt,
          ...(terminalReview ? { command: params.payload.command ?? "" } : {
            path: params.payload.policyPath ?? "", patch: params.payload.unifiedDiff ?? ""
          })
        }, reviewSignal, async input => (await modelPool.generateStructuredWithFallback({
          traceId: approvalId, expertId: "system-guardian-review", endpointId: model.endpointId,
          actualModelName: model.actualModelName, source: "official", strict: true, exactEndpoint: true,
          schema: guardianDecision, system: input.system, prompt: input.prompt, abortSignal: input.signal
        })).object));
        const current = daemonDb.getTask(params.taskId);
        const invalidated = cancellation?.aborted || !sandboxResourcesCurrent(params.taskId) ||
          this.tasks.state.activeTasks.get(params.taskId) !== reviewAttempt ||
          !current || current.status !== "running" || current.round !== task.round || current.archivedAt;
        if (invalidated || verdict !== "allowed" || engineSettings.get() !== reviewSettings) {
          const reviewStatus = invalidated ? "aborted" : deadline.aborted ? "timedOut"
            : verdict === "denied" ? "denied" : "aborted";
          const reason = reviewStatus === "timedOut" ? "Guardian 审阅超时，未执行"
            : reviewStatus === "denied" ? "Guardian 未批准此操作"
            : "Guardian 审阅取消、不可用或权限已变化，未执行";
          const resolvedBy = `reviewer:guardian-${reviewStatus}`;
          recordReview({ type: "approval.resolved", approved: false, auto: true, reason, reviewStatus, resolvedBy },
            () => { create(); daemonDb.resolveApproval(approvalId, false, resolvedBy); });
          return { approved: false, blockedByPolicy: true, denialCode: invalidated ? "PERMISSIONS_CHANGED" : "REVIEW_DENIED", feedback: reason };
        }
        reviewed = true;
      }
    }
    // Hard policy denials are never sent as actionable approval cards.
    if (outcome.decision !== "ask" || reviewed || conversationGrantCurrent) {
      const approved = reviewed || !!conversationGrantCurrent || outcome.decision === "allow";
      const resolvedBy = conversationGrantCurrent ? "policy:conversation" : reviewed ? "reviewer:codex-guardian" :
        outcome.decision === "allow" ? `policy:${outcome.policy}` : "policy:denied";
      const { stored, update } = recordApprovalChange(params.taskId, [{
        type: "approval.resolved", approvalId, taskId: params.taskId,
        approved, auto: true, reason: conversationGrantCurrent ? "当前对话已始终允许" : reviewed ? "Codex Guardian 审阅已批准此操作" : outcome.reason,
        ...(reviewed && { reviewer: "codex-guardian", reviewedPath: reviewTarget, round: task?.round, reviewStatus: "approved" }), resolvedBy
      }], () => {
        create();
        daemonDb.resolveApproval(approvalId, approved, resolvedBy);
      });
      for (const { event, seq } of stored) this.host.broadcast(event, seq);
      if (update) this.host.emit(update);
      return Promise.resolve(approved
        ? { approved: true, ...(localOnly && { autoExternal: true as const }),
          ...(conversationGrantCurrent && { conversationGrantCurrent }),
          ...(resolvedBy === "policy:local-auto" && { autoLocal: true as const }),
          ...(reviewed && (terminalReview ? { reviewedConfinedTerminal: true as const } : { reviewedNewFile: true as const })) }
        : { approved: false, feedback: outcome.reason, blockedByPolicy: true,
          denialCode: params.actionType === "fs.writeFile" && reviewSettings.sandbox.mode === "read-only" ? "READ_ONLY" : "POLICY_DENIED" });
    }

    const interactive = trustedLocalWorkspace && !request.requireHuman;
    const localShell = interactive && localOrigin === "shell" && params.actionType === "pty.execCommand";
    const sandboxScope = taskSandbox.snapshot();
    const shellAuthSettings = localShell && taskSandbox.commandMode() ? engineSettings.getTaskAuthorization() : reviewSettings;
    const resumable = localShell && shellAuthSettings.sandbox.mode === "full-access" ||
      interactive && localOrigin === "file" && params.actionType === "fs.writeFile";
    const events: Record<string, unknown>[] = [{ ...params, payload: storedPayload, type: "approval.required", approvalId,
      ...(escalated && { desktopOnly: true }),
      ...(resumable && { canResumeWithFullAccess: true }) }];
    const planRound = params.actionType === "plan.review" ? Number(params.payload.round ?? task?.round ?? 1) : undefined;
    if (planRound !== undefined) {
      events.push({ type: "plan.review_required", taskId: params.taskId, approvalId, round: planRound, plan: params.payload.plan });
    }
    const { stored, update } = recordApprovalChange(params.taskId, events, create);
    const decision = new Promise<ApprovalDecision>((resolve) => {
      const pending: PendingApproval = {
        resolve, taskId: params.taskId, planRound, computerPayload, conversation,
        actionType: params.actionType,
        readOnlyMcp: params.readOnlyMcp,
        mcpOperation: params.mcpOperation,
        mcpServerKey: typeof params.payload.pluginId === "string" ? params.payload.pluginId : undefined,
        mcpServerName: typeof params.payload.serverName === "string" ? params.payload.serverName : undefined,
        mcpToolName: typeof params.payload.toolName === "string" ? params.payload.toolName : undefined,
        localOnly: localOnly || escalated || params.desktopOnly,
        ...(escalated && { escalated: true })
      };
      if (localOrigin === "shell" && params.actionType === "pty.execCommand") {
        pending.terminalProfile = reviewSettings.sandbox;
        pending.taskMode = taskSandbox.current();
      }
      if (resumable) {
        pending.canResumeLocally = () => {
          const current = daemonDb.getTask(params.taskId);
          const stillTrusted = localOnly
            ? this.isDesktopAttempt(current, signal, false)
            : this.isTrustedLocalWorkspaceAttempt(current, signal, true);
          if (this.tasks.state.activeTasks.get(params.taskId) !== reviewAttempt || !stillTrusted
              || botRequiresManualApproval(current)) return false;
          return taskSandbox.runScope(sandboxScope, () => {
            if (localOrigin === "shell" && !sameTerminalProfile(reviewSettings.sandbox, engineSettings.get().sandbox)) return false;
            const next = decideApproval(request);
            return next.decision === "allow" && next.policy === "local-auto";
          });
        };
      }
      // 中风险审批超时自动拒绝，避免后台任务被永久卡死；高风险始终等待人工决策
      const approvalTimeoutMs = engineSettings.get().approval.timeoutMs;
      if (params.riskLevel === "medium" && approvalTimeoutMs > 0) {
        pending.timer = setTimeout(() => {
          console.log(`[Daemon] 审批 ${approvalId} 超时（${approvalTimeoutMs}ms），自动视为拒绝`);
          this.invalidateApproval(approvalId, "timeout");
        }, approvalTimeoutMs);
      }
      this.pendingApprovals.set(approvalId, pending);
    });
    for (const { event, seq } of stored) {
      // A grant is offered only on a live request. The journal and synced history
      // carry the audit trail, never the capability to grant future actions.
      const live = conversation && event.type === "approval.required" ? { ...event, canAlwaysAllow: true } : event;
      this.host.broadcast(computerPayload ? { ...live, payload: computerPayload } : live, seq);
    }
    if (update) this.host.emit(update);
    if (!update && engineSettings.get().notifications.onApprovalNeeded && !this.host.hasOnlineClients()) {
      notifyDesktop("MyAgent 等待审批", params.summary);
    }
    if (!cancellation) return waitForSandboxApproval(params.taskId, decision);
    const onAbort = () => this.invalidateApproval(approvalId, "execution-cancelled");
    cancellation.addEventListener("abort", onAbort, { once: true });
    if (cancellation.aborted) onAbort();
    const resolved = await waitForSandboxApproval(params.taskId,
      decision.finally(() => cancellation.removeEventListener("abort", onAbort)));
    if (resolved.approved && (cancellation.aborted || !sandboxResourcesCurrent(params.taskId) ||
        this.tasks.state.activeTasks.get(params.taskId) !== reviewAttempt)) {
      return { approved: false, blockedByPolicy: true, denialCode: "PERMISSIONS_CHANGED", feedback: "任务、目录或授权上下文已变化" };
    }
    return resolved;
  }

  /** A failed database write must not allow a stale prompt to be accepted, or escape a PTY/timeout callback. */
  invalidateApproval(approvalId: string, reason: string) {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return;
    pending.invalidated = reason;
    try {
      this.resolveApproval(approvalId, false, reason);
    } catch (error) {
      console.error("[Daemon] 待重新记录已失效的审批", error);
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = setTimeout(() => this.invalidateApproval(approvalId, reason), 1000);
      pending.timer.unref();
    }
  }

  /** content：逐块接受时由客户端回传的最终文件内容（仅 fs.writeFile 审批使用）；feedback：拒绝时附带的审阅意见 */
  public resolveApproval(
    approvalId: string,
    approved: boolean,
    resolvedBy = "client",
    content?: string,
    feedback?: string,
    mcpScope?: "once" | "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool",
    mcpOwner?: string
  ) {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending || (approved && pending.invalidated)) return false;
    const localAuto = resolvedBy === "policy:local-auto";
    const auto = localAuto || resolvedBy === "policy:conversation";
    const grant = resolvedBy === "client:conversation";
    const conversation = pending.conversation;
    if ((grant || resolvedBy === "policy:conversation") && (!approved || !conversation?.current())) return false;
    const conversationGrantCurrent = resolvedBy === "policy:conversation" ? conversation?.authorization() : undefined;
    if (resolvedBy === "policy:conversation" && !conversationGrantCurrent) return false;
    const withdrawn = resolvedBy === TERMINAL_PROFILE_CHANGED && !approved;
    if (localAuto && !pending.canResumeLocally?.()) return false;
    const validMcpScope =
      approved && !auto && pending.actionType === "mcp.tool" && pending.mcpOperation === "tool" &&
      (
        mcpScope === "tool" ||
        mcpScope === "permanent-tool" ||
        ((mcpScope === "server-readonly" || mcpScope === "permanent-readonly") && pending.readOnlyMcp === true)
      )
        ? mcpScope
        : undefined;
    const events: Record<string, unknown>[] = [{
      type: "approval.resolved", approvalId, taskId: pending.taskId, approved, reason: resolvedBy,
      ...(validMcpScope ? { scope: validMcpScope } : {}),
      ...(feedback ? { feedback } : {}), ...((auto || withdrawn) && { auto: true }), resolvedBy
    }];
    if (pending.planRound !== undefined) {
      events.push({ type: "plan.review_resolved", taskId: pending.taskId, approvalId,
        approved, feedback, round: pending.planRound });
    }
    const persistMcp =
      (validMcpScope === "permanent-readonly" || validMcpScope === "permanent-tool") &&
      Boolean(mcpOwner && pending.mcpServerKey);
    const { stored, update } = recordApprovalChange(pending.taskId, events, () => {
      if (!daemonDb.resolveApproval(approvalId, approved, resolvedBy)) throw new Error("审批已失效");
      if (grant && conversation) daemonDb.grantConversation(conversation.owner, conversation.scope, approvalId);
      if (persistMcp && mcpOwner && pending.mcpServerKey) {
        daemonDb.grantMcpRule({
          owner: mcpOwner,
          scopeKind: validMcpScope === "permanent-readonly" ? "server-readonly" : "tool",
          serverKey: pending.mcpServerKey,
          serverName: pending.mcpServerName ?? pending.mcpServerKey,
          toolName: pending.mcpToolName
        });
      }
    });
    this.pendingApprovals.delete(approvalId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve({
      approved,
      ...(validMcpScope ? { scope: validMcpScope } : {}),
      ...(!approved && pending.invalidated && { blockedByPolicy: true,
        denialCode: pending.invalidated === "timeout" ? "APPROVAL_EXPIRED" as const : "PERMISSIONS_CHANGED" as const }),
      ...(approved && !auto && { humanReviewed: true as const }),
      ...(approved && !auto && pending.escalated && { escalatedApproved: true as const }),
      ...(localAuto && { autoLocal: true as const, ...(pending.localOnly && { autoExternal: true as const }) }),
      ...(conversationGrantCurrent && { conversationGrantCurrent }),
      ...(withdrawn && { blockedByPolicy: true, feedback: "终端沙箱或联网权限已变化，旧命令未执行。仍需执行时请在当前权限下重新发起命令。" }),
      ...(approved && !pending.localOnly && typeof content === "string" ? { content } : {}),
      ...(feedback ? { feedback } : {})
    });

    for (const { event, seq } of stored) this.host.broadcast(event, seq);
    if (update) this.host.emit(update);
    if (grant && conversation) {
      this.host.emit({ type: "approval.conversationChanged" });
      for (const [id, sibling] of this.pendingApprovals) {
        if (sibling.conversation?.owner === conversation.owner && sameConversation(conversation.scope, sibling.conversation.scope)) {
          this.resolveApproval(id, true, "policy:conversation");
        }
      }
    }
    return true;
  }

  // Use durable requests for status views, including immediately after reconnect.
  hasPending(taskId: string) {
    return daemonDb.listPendingApprovals().some(approval => approval.taskId === taskId);
  }

  pendingTaskIds() {
    return new Set(daemonDb.listPendingApprovals().map(approval => approval.taskId));
  }

  rejectTask(taskId: string, reason: string) {
    for (const [approvalId, pending] of this.pendingApprovals) {
      if (pending.taskId === taskId) this.resolveApproval(approvalId, false, reason);
    }
  }

  invalidateTask(taskId: string, reason: string) {
    for (const [approvalId, pending] of this.pendingApprovals) {
      if (pending.taskId === taskId) this.invalidateApproval(approvalId, reason);
    }
  }

  onSettingsChanged(settings: EngineSettings) {
    // The terminal adapter will not launch a command reviewed under a different
    // sandbox or network boundary. Withdraw that obsolete request without running it.
    for (const [approvalId, pending] of this.pendingApprovals) {
      if (!pending.terminalProfile) continue;
      const mode = stricterSandboxMode(settings.sandbox.mode, pending.taskMode);
      if (!sameTerminalProfile(pending.terminalProfile, { ...settings.sandbox, mode })) {
        this.invalidateApproval(approvalId, TERMINAL_PROFILE_CHANGED);
      }
    }
  }

  validateResume(params: Record<string, unknown>, clientOwner: () => string | undefined) {
    const patch = params.patch as { sandbox?: { mode?: unknown }; approval?: { policy?: unknown } } | undefined;
    const resumeIds = new Set<string>();
    if (params.resumeTaskId !== undefined || params.resumeTaskIds !== undefined || params.resumeScope !== undefined) {
      if (!clientOwner() || params.replace || patch?.sandbox?.mode !== "full-access" ||
          patch.approval?.policy !== "local-auto") {
        throw new Error("仅可在本机对话确认开启完全访问时继续本轮操作");
      }
      if (params.resumeTaskId !== undefined) {
        if (typeof params.resumeTaskId !== "string" || !params.resumeTaskId ||
            params.resumeTaskIds !== undefined || params.resumeScope !== undefined) {
          throw new Error("请指定单个任务或当前对话");
        }
        resumeIds.add(params.resumeTaskId);
      } else {
        const scope = params.resumeScope as { kind?: unknown; id?: unknown } | undefined;
        if (!Array.isArray(params.resumeTaskIds) || !params.resumeTaskIds.length ||
            (scope?.kind !== "chat" && scope?.kind !== "group") || typeof scope.id !== "string" || !scope.id) {
          throw new Error("批量继续操作需要指定当前对话");
        }
        for (const taskId of params.resumeTaskIds) {
          if (typeof taskId !== "string" || !taskId || !daemonDb.taskInConversation(taskId, scope.kind, scope.id)) {
            throw new Error("只能继续当前对话的待审批操作");
          }
          resumeIds.add(taskId);
        }
      }
    }
    return resumeIds;
  }

  resume(resumeIds: Set<string>, settings: EngineSettings) {
    // Never replay old approvals on startup, import, or a settings file change.
    if (resumeIds.size > 0 && fullAccessAutoApproval(settings)) {
      for (const [approvalId, pending] of this.pendingApprovals) {
        if (resumeIds.has(pending.taskId) && pending.canResumeLocally) {
          this.resolveApproval(approvalId, true, "policy:local-auto");
        }
      }
    }
  }

  readonly reviewPlan: NonNullable<DagEngineHooks["reviewPlan"]> = async ({ taskId, round, plan, abortSignal }) => {
    const task = daemonDb.getTask(taskId);
    if (!task?.requirePlanApproval) return { approved: true };
    const check = checkForTask(taskId);
    const scope = check ? `${check.repository}#${check.pullNumber} · ${check.headSha.slice(0, 10)} · ` : "";
    const approvalId = `plan_${randomUUID().slice(0, 8)}`;
    const decisionPromise = this.requestApproval({
      approvalId,
      taskId,
      riskLevel: "high",
      actionType: "plan.review",
      summary: `${scope}第 ${round} 轮执行计划待批准：${plan.goalSummary}`,
      payload: { plan, round, ...(check && { gitHubCheck: check }) }
    });
    const onAbort = () => this.invalidateApproval(approvalId, "task-cancelled");
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    if (abortSignal?.aborted) onAbort();
    try {
      const decision = await decisionPromise;
      return { approved: decision.approved, feedback: decision.feedback };
    } finally {
      abortSignal?.removeEventListener("abort", onAbort);
    }
  };

  readonly routes: TaskRoutes = {
    "approval.getConversation": rpc => {
      const owner = localApprovalOwner(rpc);
      const scope = selectedConversation(rpc.params);
      rpc.reply({ allowed: !!scope && !!daemonDb.conversationGrant(owner, scope) });
    },
    "approval.revokeConversation": rpc => {
      const owner = localApprovalOwner(rpc);
      const scope = selectedConversation(rpc.params);
      if (!scope) throw new Error("当前对话已不可用");
      if (daemonDb.revokeConversation(owner, scope)) this.host.emit({ type: "approval.conversationChanged" });
      rpc.reply({ allowed: false });
    },
    "approval.resolve": async rpc => {
      const { params, remote, stdio, reply } = rpc;
      if (typeof params.approved !== "boolean") throw new Error("审批决定必须为布尔值");
      // Git confirmations never resume a task or trigger an execution.
      const gitId = String(params.approvalId);
      if (gitId.startsWith("git_") && daemonDb.getApproval(gitId)?.actionType.startsWith("git.")) {
        if (!stdio || remote) throw new Error("Git 交付只能在本机桌面端人工批准");
        const row = daemonDb.db.prepare("SELECT payload FROM approvals WHERE id=?").get(gitId) as {payload:string};
        const { identity, expiresAt } = JSON.parse(row.payload);
        if (identity && (digest(localApprovalOwner(rpc)) !== identity || params.scope && params.scope !== "once")) {
          throw new Error("APPROVAL_SCOPE_MISMATCH");
        }
        if (params.approved && expiresAt <= Date.now()) throw new Error("APPROVAL_EXPIRED");
        const resolved = daemonDb.resolveApproval(gitId, params.approved, identity ? `client:${identity}` : "client");
        if (resolved) this.host.broadcast({ type: "approval.resolved", approvalId: gitId, approved: params.approved });
        reply({ resolved });
        return;
      }
      const pending = this.pendingApprovals.get(String(params.approvalId));
      const always = params.scope === "conversation";
      const mcpScope =
        params.scope === "server-readonly" ||
        params.scope === "tool" ||
        params.scope === "permanent-readonly" ||
        params.scope === "permanent-tool"
          ? params.scope
          : undefined;
      if (params.scope !== undefined && !always && !mcpScope && params.scope !== "once") throw new Error("无效的审批范围");
      if (always && (!params.approved || (pending && pending.conversation?.owner !== localApprovalOwner(rpc)))) {
        throw new Error("此操作不支持始终允许");
      }
      if (mcpScope) {
        if (!stdio || remote) throw new Error("此操作只能在本机桌面端确认");
        if (
          !params.approved ||
          pending?.actionType !== "mcp.tool" ||
          pending.mcpOperation !== "tool" ||
          ((mcpScope === "server-readonly" || mcpScope === "permanent-readonly") && pending.readOnlyMcp !== true)
        ) {
          throw new Error("此操作不支持该 MCP 审批范围");
        }
      }
      if (pending?.localOnly && (!stdio || remote)) {
        throw new Error("此操作只能在本机桌面端确认");
      }
      const approval = params.approved && daemonDb.getApproval(String(params.approvalId));
      // Plans are checked in prepareExecution so a stale plan stops the task before any project hook runs.
      if (approval && approval.status === "pending" && approval.actionType !== "plan.review" && checkForTask(approval.taskId)) {
        await validateCheckTask(approval.taskId);
        if (remote) {
          const denial = new RemotePolicy().denial("approval.resolve", params);
          if (denial) throw new Error(denial);
        }
      }
      const ownerForPersist =
        mcpScope === "permanent-readonly" || mcpScope === "permanent-tool" ? localApprovalOwner(rpc) : undefined;
      const ok = this.resolveApproval(
        String(params.approvalId),
        params.approved,
        always ? "client:conversation" : mcpScope ? `client:mcp-${mcpScope}` : "client",
        typeof params.content === "string" ? params.content : undefined,
        typeof params.feedback === "string" ? params.feedback : undefined,
        mcpScope,
        ownerForPersist
      );
      if (ok && ownerForPersist) {
        this.host.broadcast({ type: "pluginV2.changed", phase: "registry", status: "completed" });
      }
      if (ok) historySync.poke();
      const resolvedScope = always ? "conversation" : mcpScope;
      reply({ resolved: ok, ...(ok && resolvedScope && { scope: resolvedScope }) });
    },
    "approval.list": ({ remote, stdio, clientOwner, reply }) => {
      // 重连补拉：当前仍在等待人工决策的审批（含其他客户端触发的）
      const policy = remote ? new RemotePolicy() : undefined;
      const approvals = daemonDb.listPendingApprovals().filter(item => !item.approvalId.startsWith("git_") || (stdio && !remote)).filter(item => !policy ||
        policy.taskEvent({ ...item, type: "approval.required" }, item.taskId));
      const owner = stdio && !remote && clientOwner();
      reply(owner ? approvals.map(item => {
        const pending = this.pendingApprovals.get(item.approvalId);
        if (pending?.computerPayload) return { ...item, payload: pending.computerPayload };
        return { ...item, ...(pending?.canResumeLocally && { canResumeWithFullAccess: true }),
          ...(pending?.conversation?.owner === owner && pending.conversation.current() && { canAlwaysAllow: true }) };
      }) : approvals.filter(item => !this.pendingApprovals.get(item.approvalId)?.localOnly));
    }
  };
}
