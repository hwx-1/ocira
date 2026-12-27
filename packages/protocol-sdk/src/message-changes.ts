import { z } from "zod";

const id = z.number().int().positive().safe();
const ref = z.string().min(1).max(256);

// Native identities are never interchangeable. Compare the version the editor
// actually displayed, not the most recent version at the time of submission.
export const TaskTurnTarget = z.object({
  taskId: ref, round: id, expectedRound: id, lastSeq: z.number().int().nonnegative().safe()
});
export const ChatTurnTarget = z.object({ sessionId: ref, messageId: id, expectedLastId: id });
// A share carries only reviewed text and the recipient snapshot. No task
// mode, skill IDs, attachments, source session, or execution flags.
export const GroupShare = z.object({
  groupId: ref, projectPath: z.string().min(1).max(4096), memberIds: z.array(ref),
  content: z.string().trim().min(1).max(100_000), requestId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/)
}).strict();
export type GroupShare = z.infer<typeof GroupShare>;
export const GroupChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("edit"), groupId: ref, messageId: id, revision: id, content: z.string().trim().min(1).max(100_000) }),
  z.object({ action: z.literal("recall"), groupId: ref, messageId: id, revision: id })
]);
export type TaskTurnTarget = z.infer<typeof TaskTurnTarget>;
export type ChatTurnTarget = z.infer<typeof ChatTurnTarget>;
export type GroupChange = z.infer<typeof GroupChange>;
export type GroupEditState = "readonly" | "discussion" | "protected" | "recalled" | "superseded";

const activityKind = z.enum(["chat", "group", "task"]);
const activityCursor = z.object({ updatedAt: id, kind: activityKind, id: ref });
export const ProjectActivityQuery = z.object({
  projectPath: z.string().min(1).max(4096),
  kind: activityKind.optional(),
  before: activityCursor.optional(),
  limit: z.number().int().min(1).max(100).default(40)
});
export type ProjectActivityQuery = z.infer<typeof ProjectActivityQuery>;
export type ProjectActivityItem = z.infer<typeof activityCursor> & {
  title: string; botId: string | null; groupId: string | null; status: string | null;
};
export type ProjectActivityPage = { items: ProjectActivityItem[]; next?: z.infer<typeof activityCursor> };
