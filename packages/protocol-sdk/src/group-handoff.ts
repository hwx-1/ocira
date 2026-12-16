import { z } from "zod";

export const HANDOFF_ENTRY_LIMIT = 8;
export const HANDOFF_TEXT_LIMIT = 280;
export const HANDOFF_SHEET_LIMIT = 1200;
const key = z.string().min(1).max(128);
const entry = z.object({
  kind: z.enum(["decision", "contract", "handoff", "question"]),
  text: z.string().trim().min(1).max(HANDOFF_TEXT_LIMIT),
  sourceMessageId: z.number().int().positive().safe().nullable()
}).strict();
const mutation = z.object({
  groupId: key, revision: z.number().int().nonnegative().safe(), confirmed: z.literal(true)
});
export const GroupHandoffEditSchema = z.discriminatedUnion("action", [
  mutation.extend({ action: z.literal("save"), id: key.optional(), entry }).strict(),
  mutation.extend({ action: z.literal("remove"), id: key }).strict()
]);
export type GroupHandoffEdit = z.infer<typeof GroupHandoffEditSchema>;
export interface GroupHandoffEntry extends z.infer<typeof entry> {
  id: string;
  updatedAt: number;
}
export interface GroupHandoffSource {
  messageId: number;
  taskId: string | null;
  botId: string | null;
  text: string;
  createdAt: number;
  status?: string;
}
export interface GroupHandoffView {
  groupId: string;
  revision: number;
  entries: GroupHandoffEntry[];
  /** Public sources are not confirmed text and cannot provide authorization. */
  sources: GroupHandoffSource[];
  receipts: GroupHandoffSource[];
}
