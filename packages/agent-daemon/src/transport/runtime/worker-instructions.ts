import type { WorkerInstruction } from "@myagent/protocol-sdk";
import { daemonDb, type WorkerInstructionRow } from "../../db/sqlite.js";
import { parseTaskAttachmentIds } from "../../system/attachments.js";
import { currentReturnAttempt, prepareReturn } from "../../system/bot-review.js";
import type { InstructionInput } from "../tasks/task-host.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class WorkerInstructions {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "tasks" | "workers">) {}

  /** 追加指令（requestId 幂等）：空闲则立刻起下一轮，执行中则排队等本轮结算后续跑 */
  async instructWorker(
    workerId: string,
    input: InstructionInput
  ): Promise<{ instruction: WorkerInstruction; position: number; duplicated: boolean }> {
    const worker = this.services.workers.requireWorker(workerId);
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("指令内容不能为空");
    // 缺省沿用 worker 所属 bot 的专家：续跑轮次与首轮保持同一条执行路径（不退回主控规划器）
    const bot = worker.bot_id ? daemonDb.getBot(worker.bot_id) : undefined;
    const attachmentIds = parseTaskAttachmentIds(input.attachmentIds, input.desktopOwner);
    const expertId = input.expertId ?? bot?.expert_id ?? null;
    const source = input.source ?? "user";
    const task = input.followUpTaskId && source === "user" ? daemonDb.getTask(input.followUpTaskId) : undefined;
    const accept = (row: WorkerInstructionRow, position: number) => input.admission?.accept({
      taskId: input.followUpTaskId, forwarded: true, workerId: row.worker_id, instructionId: row.id, position
    });
    const currentReturn = task && currentReturnAttempt(task);
    const returnAttemptId = input.returnAttemptId ?? currentReturn;
    if (returnAttemptId) {
      if (!task || task.archivedAt || task.workerId !== worker.id || task.id !== worker.task_id || task.botId !== worker.bot_id) {
        throw new Error("任务与退回记录不匹配，请刷新后核对");
      }
      // A lost reply can be retried after the replacement worker has finished or the daemon restarted.
      const previous = daemonDb.workerInstructionForReturn(worker.id, returnAttemptId);
      if (previous) {
        if (previous.prompt !== prompt || previous.source !== source || previous.expert_id !== expertId ||
            previous.attachment_ids !== JSON.stringify(attachmentIds) ||
            previous.model_choice !== (input.modelChoice ? JSON.stringify(input.modelChoice) : null)) {
          throw new Error("本轮退回已收到不同的补充要求，内容不一致，请刷新后核对");
        }
        const position = daemonDb.countQueuedWorkerInstructions(worker.id);
        if (input.admission) daemonDb.transaction(() => accept(previous, position));
        return { instruction: this.services.workers.instructionView(previous), position, duplicated: true };
      }
      if (currentReturn !== returnAttemptId) throw new Error("退回记录已变化，请刷新后核对");
    }
    const replace = worker.released_at && task ? prepareReturn(worker, task.id, input.requestId) : undefined;
    if (worker.released_at && !replace) throw new Error("worker 已释放，无法追加指令（请重新派发，或在释放前开启 keepOpen）");
    const { instruction, position, duplicated } = daemonDb.db.transaction(() => {
      if (replace) workerId = replace();
      const result = daemonDb.enqueueWorkerInstruction(workerId, {
        prompt, source, expertId, attachmentIds, returnAttemptId, desktopOwner: input.desktopOwner,
        requestId: input.requestId ?? null,
        modelChoice: input.modelChoice
      });
      accept(result.instruction, result.position);
      return result;
    })();
    if (replace) this.services.events.emit({ type: "worker.created", worker: this.services.workers.workerView(this.services.workers.requireWorker(workerId)) });
    if (duplicated) return { instruction: this.services.workers.instructionView(instruction), position, duplicated: true };
    daemonDb.setWorkerFlags(workerId, { paused: false });
    daemonDb.appendWorkerAudit({ workerId, action: "instruct", actor: input.actor ?? "user", newPrompt: prompt });
    this.services.events.emit({ type: "worker.instruction_queued", workerId, instruction: this.services.workers.instructionView(instruction), position });
    this.services.workers.emitWorkerStatus(workerId);
    void this.services.tasks.workers.continueWorkerInstructions(workerId);
    return { instruction: this.services.workers.instructionView(instruction), position, duplicated: false };
  }

  /**
   * 覆盖改写：作废排队中与执行中的指令（原文只进审计，不进入模型上下文），换成新指令。
   * 新指令先入队再打断当前回合，回合结算时自动接上；无活跃回合则立刻起轮。
   */
  async overrideWorker(
    workerId: string,
    input: { prompt: string; reason?: string; actor?: string; requestId?: string | null; desktopOwner?: string }
  ): Promise<{ workerId: string; instruction: WorkerInstruction; overriddenIds: number[]; interrupted: boolean }> {
    const worker = this.services.workers.requireWorker(workerId);
    if (worker.released_at) throw new Error("worker 已释放，无法覆盖指令");
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("指令内容不能为空");
    const actor = input.actor ?? "user";
    const {instruction, overriddenIds, duplicated} = daemonDb.db.transaction(() => {
      const existing = input.requestId && daemonDb.workerInstructionForRequest(workerId, input.requestId);
      if (existing) return { instruction: existing, overriddenIds: [] as number[], duplicated: true };
      const overridden = daemonDb.overrideQueuedWorkerInstructions(workerId, actor);
      const overriddenIds = overridden.map((r) => r.id);
      const audited: WorkerInstructionRow[] = [...overridden];
      const currentId = this.services.workers.workerCurrentInstruction.get(workerId);
      if (currentId !== undefined) {
        const current = daemonDb.getWorkerInstruction(currentId);
        if (current && current.state === "running") {
          daemonDb.markWorkerInstruction(currentId, {
            state: "overridden",
            overriddenBy: actor,
            overriddenAt: Date.now(),
            finishedAt: Date.now()
          });
          overriddenIds.push(currentId);
          audited.push(current);
        }
      }
      const { instruction, duplicated } = daemonDb.enqueueWorkerInstruction(workerId, {
        prompt,
        source: "user",
        desktopOwner: input.desktopOwner,
        requestId: input.requestId ?? null,
        expertId: worker.bot_id ? (daemonDb.getBot(worker.bot_id)?.expert_id ?? null) : null
      });
      if (audited.length > 0) {
        for (const row of audited) {
          daemonDb.appendWorkerAudit({
            workerId,
            action: "override",
            actor,
            originalInstructionId: row.id,
            originalPrompt: row.prompt,
            newPrompt: prompt,
            reason: input.reason ?? null
          });
        }
      } else {
        daemonDb.appendWorkerAudit({ workerId, action: "override", actor, newPrompt: prompt, reason: input.reason ?? null });
      }
      daemonDb.setWorkerFlags(workerId, { paused: false });
      return { instruction, overriddenIds, duplicated };
    })();
    if (duplicated) return { workerId, instruction: this.services.workers.instructionView(instruction), overriddenIds, interrupted: false };
    this.services.events.emit({
      type: "worker.instruction_overridden",
      workerId,
      instructionId: instruction.id,
      overriddenIds,
      actor,
      ...(input.reason ? { reason: input.reason } : {})
    });
    this.services.events.emit({
      type: "worker.instruction_queued",
      workerId,
      instruction: this.services.workers.instructionView(instruction),
      position: daemonDb.countQueuedWorkerInstructions(workerId)
    });
    const interrupted = this.services.tasks.workers.abortWorkerTurn(worker);
    this.services.workers.emitWorkerStatus(workerId);
    if (!worker.task_id || !this.services.tasks.state.isActive(worker.task_id)) void this.services.tasks.workers.continueWorkerInstructions(workerId);
    return { workerId, instruction: this.services.workers.instructionView(instruction), overriddenIds, interrupted };
  }
}
