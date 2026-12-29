import { z } from "zod";
import { ChatSendInputSchema } from "./model-pool.js";
import { BotReviewAttemptIdSchema, TaskStartParamsSchema } from "./rpc.js";
import { TaskInputReplySchema } from "./task-input.js";
import type { CommandMethod } from "./rpc-client.js";

const id = z.string().min(1);
const numberId = z.number().int().positive().safe();
const requestId = id.max(128).regex(/^\S+$/).optional();
const task = TaskStartParamsSchema.extend({ requestId });
const followUp = task.pick({
  requestId: true, prompt: true, modelChoice: true, attachmentIds: true, preferredModelId: true,
  strict: true, expertId: true, botId: true, skillIds: true, sandboxMode: true, autoWorkflow: true
}).extend({
  taskId: id, prompt: z.string().optional(), inputReply: TaskInputReplySchema.optional(),
  returnAttemptId: BotReviewAttemptIdSchema.optional()
}).passthrough();
const taskAccepted = z.object({ taskId: id, status: id }).passthrough();
const group = z.object({
  groupId: id, threadId: id.max(128).optional(), content: z.string(), mode: z.enum(["chat", "board", "task"]).optional(),
  replyToId: numberId.nullish(), targetBotIds: z.array(id.max(128)).max(50).optional(),
  skillIds: task.shape.skillIds, requestId: id.max(128).regex(/^[a-zA-Z0-9_-]+$/).optional()
});

// Validate before selecting a workspace or calling a model. Output validation must
// retain additional fields negotiated by newer clients.
export const commandContracts = {
  "task.start": { input: task, result: taskAccepted },
  "task.followUp": { input: followUp, result: z.union([
    taskAccepted.extend({ round: numberId }),
    z.object({ taskId: id, queued: z.literal(true), followUpId: numberId }).passthrough(),
    z.object({ taskId: id, forwarded: z.literal(true), workerId: id, instructionId: z.union([id, numberId]) }).passthrough()
  ]) },
  "chat.send": {
    input: ChatSendInputSchema.extend({ requestId }),
    result: z.object({ chatId: id, sessionId: id, status: z.literal("accepted") }).passthrough()
  },
  "group.send": {
    input: group, result: z.object({
      groupId: id, messageId: numberId, mode: group.shape.mode.unwrap(),
      dispatches: z.array(z.object({ botId: id, status: id }).passthrough())
    }).passthrough()
  }
} satisfies Record<CommandMethod, { input: z.ZodTypeAny; result: z.ZodTypeAny }>;
