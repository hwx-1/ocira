import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BotReviewAttemptIdSchema, TaskModelChoiceSchema, formatTaskInputReply, simplifyTaskTitle } from "@myagent/protocol-sdk";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";
import { resolveTurnIntent } from "../../orchestrator/prompt-intent.js";
import { createWorktree, type WorktreeInfo } from "../../sandbox/git-worktree.js";
import { isImageAttachment, parseTaskAttachmentIds, requireAttachments } from "../../system/attachments.js";
import { resolveTaskWorkspace } from "../../system/task-workspace.js";
import { requireSummonedSkillsPrompt } from "../../skills/local-skills.js";
import { loadBotPrompt } from "../../system/bot-store.js";
import { memoryCaptureEnabled } from "../../system/memory-auto.js";
import { taskMemoryContributionRevision } from "../../system/thread-memory.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import type { TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";
import { buildFollowUpContext, followUpRoute } from "./task-context.js";

export class TaskCommands {
  constructor(
    private readonly host: Pick<TaskHost,
      | "broadcast" | "instructWorker" | "localSkillScanOptions"
      | "parseSkillIds" | "requireBot"
    >,
    private readonly tasks: Pick<TaskRuntime, "dag" | "followUps" | "lifecycle" | "state" | "workers">
  ) {}

  readonly routes: TaskRoutes = {
    "task.start": async ({ params, remote, stdio, clientOwner, reply }) => {
      const taskId = `task_${randomUUID().slice(0, 8)}`;
      const owner = clientOwner();
      const prompt = String(params.prompt || "");
      const summonedBot = params.botId ? this.host.requireBot(String(params.botId)) : undefined;
      if (summonedBot && !summonedBot.enabled) throw new Error("Bot 已暂停，请先启用");
      const expertId = params.expertId ? String(params.expertId) : summonedBot?.expert_id ?? undefined;
      const skillIds = this.host.parseSkillIds(params.skillIds);
      const attachmentIds = parseTaskAttachmentIds(params.attachmentIds);
      if (remote && requireAttachments(attachmentIds).some((row) => !isImageAttachment(row))) throw new Error("文档附件仅支持本机桌面端");
      const modelChoice = params.modelChoice === undefined ? undefined : TaskModelChoiceSchema.parse(params.modelChoice);
      const modelSelection: TaskModelSelection | undefined =
        summonedBot && summonedBot.preferred_model_id && (!modelChoice || modelChoice.mode === "auto") && !params.preferredModelId
          ? modelPool.selectBotModel(summonedBot.preferred_model_id, summonedBot.reasoning_effort)
          : modelChoice
            ? await modelPool.selectTaskModel(modelChoice, requireAttachments(attachmentIds).some(isImageAttachment))
            : params.preferredModelId
              ? { preferredModelId: String(params.preferredModelId), strict: Boolean(params.strict) }
              : undefined;

      const { workspace, isolation, extraRoots, project } = resolveTaskWorkspace(taskId, params);
      // DAG planner / executor each inject global directives once as system context.
      const summonedSkills = requireSummonedSkillsPrompt(
        skillIds,
        this.host.localSkillScanOptions({ workspacePath: workspace, bot: summonedBot })
      );
      const effectivePrompt = [summonedSkills.prompt, `【任务指令】${prompt}`].filter(Boolean).join("\n\n");
      // 项目外任务的专用目录不注册为用户项目。
      for (const root of project ? [workspace, ...extraRoots] : []) {
        if (!daemonDb.listProjects().some((p) => p.path === root)) {
          const name = path.basename(root);
          daemonDb.addProject(root, name);
          this.host.broadcast({ type: "project.added", path: root, name });
        }
      }

      // 计划批准任务的工作树延迟到批准后创建；普通任务保持原有“先建工作树再落任务”行为。
      const requirePlanApproval = params.requirePlanApproval === true || summonedBot?.approval_mode === "manual";
      let worktree: WorktreeInfo | null = null;
      if (isolation === "worktree" && !requirePlanApproval) {
        worktree = createWorktree(workspace, taskId);
      }
      const initialTitle = simplifyTaskTitle(prompt) || undefined;
      daemonDb.createTask({
        id: taskId,
        prompt,
        title: initialTitle,
        status: "queued",
        workspacePath: workspace,
        extraRoots,
        isolation,
        worktreePath: worktree?.worktreePath,
        branchName: worktree?.branch,
        baseRef: worktree?.baseRef,
        worktreeState: worktree ? "active" : undefined,
        attachmentIds,
        expertId,
        botId: summonedBot?.id,
        requirePlanApproval,
        execution: { prompt: effectivePrompt, rawPrompt: prompt, turnIntent: resolveTurnIntent(prompt, summonedSkills.prompt), expertId, attachmentIds, modelChoice, modelSelection,
          desktopOwner: owner, disableDocumentOutput: remote }
      });
      daemonDb.appendTaskTranscript({ taskId, round: 1, role: "user", content: prompt });
      if (worktree) {
        this.host.broadcast({
          type: "worktree.created",
          taskId,
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
          baseRef: worktree.baseRef
        });
      }
      const status = this.tasks.lifecycle.launchTask(taskId, effectivePrompt, worktree?.worktreePath ?? workspace, expertId, modelSelection, 1, attachmentIds, extraRoots, {
        collaboratorOwner: owner, guidanceOwner: project ? owner : undefined,
        summaryOwner: project && !extraRoots.length && !attachmentIds.length && !summonedBot && !skillIds.length
          && engineSettings.get().personalization.memoryEnabled ? clientOwner() : undefined,
        remember: stdio && !remote && typeof params.workspace === "string"
          && Boolean(params.workspace.trim()) && !attachmentIds.length && memoryCaptureEnabled()
          ? { round: 1, text: prompt } : undefined
      });
      reply({
        taskId, title: initialTitle, status, workspacePath: workspace, isolation, extraRoots, branch: worktree?.branch, modelChoice,
        modelName: modelSelection?.displayName, modelSource: modelSelection?.source
      });
    },
    "task.followUp": async ({ params, remote, stdio, clientOwner, reply }) => {
      const taskId = String(params.taskId || "");
      const followUpAttachmentIds = parseTaskAttachmentIds(params.attachmentIds);
      if (remote && requireAttachments(followUpAttachmentIds).some((row) => !isImageAttachment(row))) {
        throw new Error("文档附件仅支持本机桌面端");
      }
      const task = daemonDb.getTask(taskId);
      if (!task) throw new Error(`任务不存在: ${taskId}`);
      const returnAttemptId = params.returnAttemptId === undefined ? undefined : BotReviewAttemptIdSchema.parse(params.returnAttemptId);
      if (returnAttemptId && !task.workerId) throw new Error("任务与退回记录不匹配，请刷新后核对");
      // A card reply is never queued as a new instruction, and cannot change agent, tools or model.
      if (params.inputReply !== undefined && Object.keys(params).some(k => k !== "taskId" && k !== "inputReply")) {
        throw new Error("请单独提交本轮回答");
      }
      const input = params.inputReply !== undefined ? this.tasks.followUps.requirePendingInput(taskId, params.inputReply) : undefined;
      const prompt = input ? formatTaskInputReply(input, params.inputReply)
        : String(params.prompt || "").trim() || (followUpAttachmentIds.length ? "请阅读并总结附件。" : "");
      if (!prompt) throw new Error("追加内容不能为空");
      // worker 任务：追加指令走 worker 指令队列（可覆盖），不再走 task_followups
      if (task.workerId && !input) {
        const forwarded = await this.host.instructWorker(task.workerId, {
          desktopOwner: clientOwner(),
          prompt,
          followUpTaskId: task.id,
          returnAttemptId,
          source: "user",
          requestId: params.requestId ? String(params.requestId) : null,
          expertId: params.expertId ? String(params.expertId) : undefined,
          attachmentIds: followUpAttachmentIds,
          modelChoice: params.modelChoice !== undefined ? TaskModelChoiceSchema.parse(params.modelChoice) : undefined
        });
        reply({
              taskId,
              forwarded: true,
              workerId: forwarded.instruction.workerId,
              instructionId: forwarded.instruction.id,
              position: forwarded.position,
              duplicated: forwarded.duplicated
            });
        return;
      }
      const taskEntry = this.tasks.state.activeTasks.get(taskId);
      const active = taskEntry || this.tasks.state.resumingFollowUps.has(taskId) || task.status === "running" || task.status === "queued";
      const summonedBot = params.botId ? this.host.requireBot(String(params.botId)) : undefined;
      if (summonedBot && !summonedBot.enabled) throw new Error("Bot 已暂停，请先启用");
      const skillIds = this.host.parseSkillIds(params.skillIds);
      const summonedSkills = requireSummonedSkillsPrompt(
        skillIds,
        this.host.localSkillScanOptions({ workspacePath: path.resolve(task.workspacePath), bot: summonedBot })
      );
      const summonedBotBlock = summonedBot && summonedBot.id !== task.botId
        ? loadBotPrompt(summonedBot, { projectPath: path.resolve(task.workspacePath), includeMemory: false })
        : "";
      const guidanceOwner = clientOwner();
      const desktopOwner = task.parentTaskId || task.untrustedEvent || (!task.botId && !task.groupId && (summonedBot || task.workerId))
        ? undefined : guidanceOwner;
      const choice = params.modelChoice !== undefined ? TaskModelChoiceSchema.parse(params.modelChoice) : undefined;
      const override: TaskModelSelection | undefined = !choice && params.preferredModelId
        ? { preferredModelId: String(params.preferredModelId), strict: Boolean(params.strict) }
        : summonedBot?.preferred_model_id && choice?.mode !== "manual" && !params.preferredModelId
          ? modelPool.selectBotModel(summonedBot.preferred_model_id, summonedBot.reasoning_effort)
          : undefined;
      if (active) {
        const followUpMode = engineSettings.get().followUp.mode;
        if (followUpMode === "interrupt") {
          throw new Error("请等待本轮完成，或在设置中更改执行中的追问行为");
        }
        const expertId = params.expertId ? String(params.expertId) : summonedBot?.expert_id ?? undefined;
        const attachmentIds = followUpAttachmentIds;
        const queued = daemonDb.enqueueFollowUp(taskId, {
          prompt, expertId, attachmentIds, modelChoice: choice,
          context: guidanceOwner || summonedBotBlock || summonedSkills.prompt || remote || override
            ? { guidanceOwner, desktopOwner, botPrompt: summonedBotBlock, skillPrompt: summonedSkills.prompt, disableDocumentOutput: remote, modelSelection: override } : undefined
        });
        // A different model, Bot or desktop source needs a separate turn.
        const steered = followUpMode === "steer" && Boolean(taskEntry?.started) && attachmentIds.length === 0
          && (!taskEntry?.guidanceOwner || taskEntry.guidanceOwner === guidanceOwner)
          && (taskEntry?.localWorkspace ? taskEntry.delegationOwner : undefined) === desktopOwner
          && !override && choice?.mode !== "manual" && !summonedBotBlock;
        if (steered && taskEntry) {
          daemonDb.prioritizeQueuedFollowUp(taskId, queued.id);
          // 对标 Codex 实时引导：优先在工具步之间无损注入当前推理上下文；若本轮无后续工具调用，结束时自动由 queued_followups 接力。
          (taskEntry.steeringIds ??= new Set()).add(queued.id);
        }
        const position = steered ? 1 : daemonDb.countQueuedFollowUps(taskId);
        this.host.broadcast({ type: "task.follow_up_queued", taskId, prompt, position, followUpId: queued.id });
        this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason: "created", followUpId: queued.id });
        reply({ taskId, queued: true, position, followUpId: queued.id, steered });
        return;
      }
      if (task.isolation === "worktree" && task.worktreeState === "discarded") {
        throw new Error("该任务的隔离工作树已丢弃，无法续跑，请新建任务");
      }
      const executionRoot = task.worktreePath ?? task.workspacePath;
      if (task.isolation === "worktree" && (!task.worktreePath || !fs.existsSync(task.worktreePath))) {
        throw new Error("隔离工作树目录已不存在（可能被手动清理），请新建任务");
      }
      const previous = daemonDb.getTaskRound(taskId, task.round);
      const expertId = input ? previous?.expertId ?? task.expertId ?? undefined : params.expertId ? String(params.expertId) : summonedBot?.expert_id ?? undefined;
      const attachmentIds = followUpAttachmentIds;
      const { modelChoice, modelSelection } = await followUpRoute(
        previous, attachmentIds, choice, override
      );
      // A different client may have answered, cancelled or rewritten this same round during routing.
      if (input) this.tasks.followUps.requirePendingInput(taskId, params.inputReply);
      const { prompt: effectivePrompt, turnIntent } = buildFollowUpContext(task, prompt, task.round + 1, {
        botPrompt: summonedBotBlock, skillPrompt: summonedSkills.prompt
      });
      const round = daemonDb.queueTaskFollowUp(taskId, task.round, {
        prompt: effectivePrompt, rawPrompt: prompt, turnIntent: input ? "default" : turnIntent,
        expertId, attachmentIds, modelChoice, modelSelection,
        desktopOwner: !input || previous?.desktopOwner === desktopOwner ? desktopOwner : undefined,
        disableDocumentOutput: remote || Boolean(input && previous?.disableDocumentOutput)
      });
      daemonDb.appendTaskTranscript({ taskId, round, role: "user", content: prompt });
      if (input && task.workerId) {
        // Resume the waiting worker before (not in place of) older queued instructions.
        const workerId = task.workerId;
        const { instruction } = daemonDb.enqueueWorkerInstruction(workerId, {
          prompt, source: "user", expertId, modelChoice
        });
        daemonDb.appendWorkerAudit({ workerId, action: "instruct", actor: "user", newPrompt: prompt });
        this.tasks.workers.markWorkerStarted(workerId, taskId, instruction.id, round);
      }
      this.host.broadcast({ type: "task.follow_up", taskId, prompt, round, attachmentIds });
      const candidateRevision = !input && stdio && !remote
        && !task.groupId && !task.botId && !task.workerId && !task.parentTaskId && !task.untrustedEvent
        && !attachmentIds.length && !summonedBot && engineSettings.get().personalization.memoryEnabled
        && historySync.canUseTask(task.id, task.createdAt)
        ? taskMemoryContributionRevision(task.id) : undefined;
      const candidateProject = candidateRevision !== undefined ? daemonDb.getProject(task.workspacePath) : undefined;
      const status = this.tasks.lifecycle.launchTask(taskId, effectivePrompt, executionRoot, expertId, modelSelection, round, attachmentIds, task.extraRootsJson ? JSON.parse(task.extraRootsJson) as string[] : [], {
        guidanceOwner,
        summaryOwner: !input && !summonedBot && !task.botId && !task.groupId && !task.workerId && !task.parentTaskId
          && !task.untrustedEvent && !attachmentIds.length && !skillIds.length
          && engineSettings.get().personalization.memoryEnabled ? clientOwner() : undefined,
        remember: !input && stdio && !remote && !task.groupId && !task.workerId && !summonedBot
          && !attachmentIds.length && !task.untrustedEvent && memoryCaptureEnabled()
          ? { round, text: prompt } : undefined,
        memoryCandidate: candidateRevision === undefined || !candidateProject ? undefined
          : { revision: candidateRevision, owner: namedAgentOwner(), projectCreatedAt: candidateProject.createdAt }
      });
      reply({
        taskId, round, status, modelChoice, modelName: modelSelection?.displayName, modelSource: modelSelection?.source
      });
    },
    "task.editTurn": ({ params, remote, clientOwner, reply }) => {
      const taskId = String(params.taskId || "");
      const prompt = String(params.prompt || "").trim();
      const round = Number(params.round);
      if (!prompt) throw new Error("编辑内容不能为空");
      if (!Number.isInteger(round) || round < 1) throw new Error("轮次非法");
      const task = daemonDb.getTask(taskId);
      if (!task) throw new Error(`任务不存在: ${taskId}`);
      if (this.tasks.state.isBusy(taskId) ||
          task.status === "running" || task.status === "queued") {
        throw new Error("任务执行中，请等待本轮结束后再编辑");
      }
      if (round > task.round) throw new Error("该轮对话已不存在，请刷新后重试");
      if (task.workerId) throw new Error("该任务由 Worker 驱动，暂不支持覆盖编辑");
      if (task.isolation === "worktree" && task.worktreeState === "discarded") {
        throw new Error("该任务的隔离工作树已丢弃，无法重新执行");
      }
      if (task.isolation === "worktree" && (!task.worktreePath || !fs.existsSync(task.worktreePath))) {
        throw new Error("隔离工作树目录已不存在（可能被手动清理），无法重新执行");
      }
      if (daemonDb.countQueuedFollowUps(taskId) > 0) {
        throw new Error("还有排队中的追问，请先发送或撤回后再编辑");
      }
      const previous = daemonDb.getTaskRound(taskId, round);
      if (!previous) throw new Error("找不到该轮对话记录，请刷新后重试");
      const boundary = round > 1 ? daemonDb.followUpBoundary(taskId, round) : 0;
      if (boundary === undefined) throw new Error("找不到该轮对话起点，请刷新后重试");
      const attachmentIds = parseTaskAttachmentIds(params.attachmentIds ?? previous.attachmentIds);
      if (remote && requireAttachments(attachmentIds).some((row) => !isImageAttachment(row))) throw new Error("文档附件仅支持本机桌面端");
      const expertId = params.expertId ? String(params.expertId) : previous.expertId;
      const { prompt: effectivePrompt, turnIntent } = round === 1
        ? {
            prompt: `【任务指令】${prompt}`,
            turnIntent: resolveTurnIntent(prompt, "")
          }
        : buildFollowUpContext(task, prompt, round);
      // 覆盖本轮：删除该轮及之后的事件/对话记录，再用新内容重新执行同一轮。
      const guidanceOwner = clientOwner();
      const edited = daemonDb.editTaskTurn(taskId, round, boundary, {
        desktopOwner: guidanceOwner,
        prompt: effectivePrompt,
        rawPrompt: prompt,
        disableDocumentOutput: remote,
        turnIntent,
        expertId,
        attachmentIds,
        modelChoice: previous.modelChoice,
        modelSelection: previous.modelSelection
      });
      this.tasks.dag.clearCollaborators(taskId);
      for (const { event, seq } of edited) this.host.broadcast(event, seq);
      const status = this.tasks.lifecycle.launchTask(
        taskId,
        effectivePrompt,
        task.worktreePath ?? task.workspacePath,
        expertId,
        previous.modelSelection,
        round,
        attachmentIds,
        task.extraRootsJson ? JSON.parse(task.extraRootsJson) as string[] : [], { guidanceOwner }
      );
      reply({ taskId, round, status });
    }
  };
}
