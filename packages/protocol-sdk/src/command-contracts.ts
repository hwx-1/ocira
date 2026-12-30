import { z } from "zod";
import { GROUP_IMAGE_LIMITS } from "./group-attachments.js";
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
const groupShape = {
  groupId: id, threadId: id.max(128).optional(), content: z.string(), mode: z.enum(["chat", "board", "task"]).optional(),
  replyToId: numberId.nullish(), targetBotIds: z.array(id.max(128)).max(50).optional(),
  skillIds: task.shape.skillIds, requestId: id.max(128).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  // 多图片消息：附件 ID 有序引用（推荐）或历史内联 dataURL；与文本可为空组合由业务层校验。
  attachmentIds: z.array(id.max(128)).max(GROUP_IMAGE_LIMITS.maxImagesPerMessage).optional(),
  images: z.array(z.string().min(1)).max(GROUP_IMAGE_LIMITS.maxImagesPerMessage).optional()
};
const groupBase = z.object(groupShape);
const group = groupBase.refine(
  value => (value.attachmentIds?.length ?? 0) + (value.images?.length ?? 0) <= GROUP_IMAGE_LIMITS.maxImagesPerMessage,
  { message: `每条消息最多 ${GROUP_IMAGE_LIMITS.maxImagesPerMessage} 张图片`, path: ["images"] }
);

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
      groupId: id, messageId: numberId, mode: groupBase.shape.mode.unwrap(),
      dispatches: z.array(z.object({ botId: id, status: id }).passthrough()),
      attachmentIds: z.array(id).optional(),
      images: z.array(z.string().min(1)).optional()
    }).passthrough()
  }
} satisfies Record<CommandMethod, { input: z.ZodTypeAny; result: z.ZodTypeAny }>;
