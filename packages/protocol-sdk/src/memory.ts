import { z } from "zod";

// Wire limits are UTF-16 code units, matching z.string().max and the desktop
// counter. Never silently truncate a record or promote a truncated review.
export const LEGACY_APPROVAL_LIMIT = 500;
export const MEMORY_TEXT_LIMIT = 4000;
export const MEMORY_CATEGORIES = [
  "general",
  "preference",
  "fact",
  "decision",
  "troubleshooting",
  "workflow"
] as const;
export const MemoryCategorySchema = z.enum(MEMORY_CATEGORIES);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;
export const MemoryImportanceSchema = z.number().min(0).max(1);
export const MEMORY_USAGE_ACTIONS = [
  "recalled",
  "tool_read",
  "auto_saved",
  "auto_updated",
  "tool_saved",
  "tool_forgotten"
] as const;
export const MemoryUsageActionSchema = z.enum(MEMORY_USAGE_ACTIONS);
export type MemoryUsageAction = z.infer<typeof MemoryUsageActionSchema>;
export const MemoryTextSchema = z.string().trim().min(1).max(MEMORY_TEXT_LIMIT)
  .refine(value => !/[\u0000\uD800-\uDFFF]/u.test(value), "记忆内容包含无效字符");
export const MemoryRequestIdSchema = z.string().uuid();
export const MemoryRevisionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const MemoryCandidateTargetSchema = z.object({
  candidateId: z.string().regex(/^mem[cs]_[a-f0-9-]{36}$/u),
  expectedRevision: MemoryRevisionSchema
}).strict();

const approval = MemoryCandidateTargetSchema.extend({
  supersedesId: z.string().trim().min(1).max(128).optional(),
  supersedesUpdatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
});

function completePair(value: z.infer<typeof approval>) {
  return (value.supersedesId === undefined) === (value.supersedesUpdatedAt === undefined);
}

// Compare the unmodified V1 text with the stored candidate inside the daemon
// after checking source access. Parsing must not first trim away differences.
export const LegacyMemoryApprovalSchema = approval.extend({ content: z.string() }).refine(completePair);
export const MemoryReviewSchema = z.discriminatedUnion("action", [
  approval.extend({ requestId: MemoryRequestIdSchema, sessionId: MemoryRequestIdSchema, action: z.literal("approve"), content: MemoryTextSchema }),
  MemoryCandidateTargetSchema.extend({ requestId: MemoryRequestIdSchema, sessionId: MemoryRequestIdSchema, action: z.literal("reject") })
]).refine(value => value.action === "reject" || completePair(value));

export type MemoryReview = z.infer<typeof MemoryReviewSchema>;

export const MemoryReviewResultSchema = z.union([
  z.object({ id: z.string().min(1), scope: z.literal("project"), projectPath: z.string().min(1) }).strict(),
  z.object({ rejected: z.literal(true) }).strict()
]);
export type MemoryReviewResult = z.infer<typeof MemoryReviewResultSchema>;

// Selection hints never carry an account. Only policy.get can bootstrap
// without a session. All V2 changes, including reviews, must name the
// session in which the user saw the form.
const id = z.string().min(1).max(128).refine(value => !value.includes("\0"));
const project = z.string().min(1).max(4096).refine(value => !value.includes("\0"));
const local = z.object({ sessionId: MemoryRequestIdSchema }).strict();
const write = local.extend({ requestId: MemoryRequestIdSchema });
const existing = write.extend({ id, expectedRevision: MemoryRevisionSchema });
const expires = z.number().int().positive().max(8640000000000000).nullable().optional();
export const MemoryScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project"), projectPath: project }).strict(),
  z.object({ kind: z.literal("global"), confirmCrossProject: z.literal(true) }).strict(),
  z.object({ kind: z.literal("bot"), botId: id }).strict()
]);
export const MemoryCreateSchema = write.extend({
  scope: MemoryScopeSchema,
  content: MemoryTextSchema,
  pinned: z.boolean().optional(),
  validUntil: expires,
  category: MemoryCategorySchema.optional(),
  importance: MemoryImportanceSchema.optional()
}).strict();
export const MemoryUpdateSchema = existing.extend({
  content: MemoryTextSchema.optional(),
  pinned: z.boolean().optional(),
  validUntil: expires,
  category: MemoryCategorySchema.optional(),
  importance: MemoryImportanceSchema.optional()
}).strict().refine(row => row.content !== undefined || row.pinned !== undefined || row.validUntil !== undefined
  || row.category !== undefined || row.importance !== undefined);
export const MemorySetStatusSchema = existing.extend({ status: z.enum(["active", "disabled", "stale"]), validUntil: expires });
export const MemoryDeleteSchema = existing;
export const MemoryClearSchema = z.discriminatedUnion("action", [
  local.extend({ action: z.literal("preview"), projectPath: project.optional() }),
  write.extend({ action: z.literal("confirm"), projectPath: project.optional(), expectedRevision: z.string().regex(/^[0-9a-f]{64}$/u) })
]);
// Review the exact alternatives before replacing anything. A newly
// conflicting row must invalidate the whole confirmation, even when the
// anchor has not changed.
export const MemoryResolveConflictSchema = z.discriminatedUnion("action", [
  local.extend({ action: z.literal("preview"), id, expectedRevision: MemoryRevisionSchema }),
  existing.extend({ action: z.literal("keep"), expectedGroupRevision: z.string().regex(/^[0-9a-f]{64}$/u) })
]);
export const MemoryConflictPreviewSchema = z.object({
  revision: z.string().regex(/^[0-9a-f]{64}$/u),
  alternatives: z.array(z.object({
    id, revision: MemoryRevisionSchema, content: z.string(), pinned: z.boolean()
  }).strict()).min(1).max(100)
}).strict();
export type MemoryConflictPreview = z.infer<typeof MemoryConflictPreviewSchema>;
export const MemoryClearPreviewSchema = z.object({
  count: z.number().int().nonnegative(), revision: z.string().regex(/^[0-9a-f]{64}$/u)
}).strict();
export const MemoryDeleteResultSchema = z.object({ deleted: z.literal(true), recallBlocked: z.literal(true) }).strict();
export const MemorySavedSchema = z.object({ id, revision: MemoryRevisionSchema }).strict();
export const MemoryPolicyQuerySchema = local.partial().extend({ op: z.literal("get") });
export const MemoryPolicyViewSchema = z.object({
  sessionId: MemoryRequestIdSchema,
  memoryEnabled: z.boolean(), memoryAutoGenerate: z.boolean(),
  revision: MemoryRevisionSchema, projectionState: z.enum(["pending", "in_sync", "failed"]),
  paging: z.literal(true).optional(), resolveConflict: z.literal(true).optional(),
  semantic: z.enum(["off", "local", "building", "unavailable"]).optional(),
  usageAudit: z.literal(true).optional(),
  indexControl: z.literal(true).optional(),
  autoPipeline: z.literal(true).optional()
}).strict();

export type MemoryCreate = z.infer<typeof MemoryCreateSchema>;
export type MemoryUpdate = z.infer<typeof MemoryUpdateSchema>;
export type MemorySetStatus = z.infer<typeof MemorySetStatusSchema>;
export type MemoryDelete = z.infer<typeof MemoryDeleteSchema>;
export type MemoryClear = z.infer<typeof MemoryClearSchema>;
export type MemoryClearPreview = z.infer<typeof MemoryClearPreviewSchema>;
export type MemoryPolicyView = z.infer<typeof MemoryPolicyViewSchema>;

// V2 management is local-only. Authentication comes from the transport. A
// cursor refers to the last visible revision, never to an unrestricted offset.
const revisionRef = z.object({ id, revision: z.number().int().nonnegative().safe() }).strict();
export const MemoryGetSchema = z.object({
  sessionId: MemoryRequestIdSchema, id, revision: revisionRef.shape.revision.optional()
}).strict();
export const MemorySourcesSchema = MemoryGetSchema;
export const MemoryListSchema = z.object({
  sessionId: MemoryRequestIdSchema,
  limit: z.number().int().min(1).max(100).optional(),
  after: revisionRef.optional(),
  scope: z.enum(["global", "project", "bot"]).optional(),
  projectPath: project.optional(), botId: id.optional(),
  source: z.enum(["manual", "automatic"]).optional(),
  category: MemoryCategorySchema.optional(),
  pinned: z.boolean().optional(), conflicted: z.boolean().optional()
}).strict();
export const MemorySearchSchema = MemoryListSchema.extend({
  query: z.string().trim().min(1).max(512).refine(value => !value.includes("\0"))
}).strict();
const sourceRef = z.object({
  kind: z.enum(["task", "chat"]), id, turn: z.number().int().positive(), completedAt: z.number().int().positive(),
  verifiedRevision: z.string().regex(/^[a-f0-9]{40}$/iu).optional()
}).strict();
const evidence = z.object({
  edited: z.boolean().optional(), sources: z.array(sourceRef).max(4).optional(), historicalCheck: z.string().optional(),
  supersededAt: z.number().int().nonnegative().optional(), supersededBy: id.nullable().optional(),
  conflict: z.object({ topic: z.string(), state: z.literal("unresolved") }).strict().optional()
}).strict();
export const MemorySourcesResultSchema = revisionRef.extend({
  sourceTaskId: id.nullable(), sourceSessionId: id.nullable(), provenance: evidence.optional()
});
// Retain the literal body of an older record on reads; the V2 input validator
// enforces length and normalization only for new and modified text.
export const MemoryManagedRecordSchema = z.object({
  id, scope: z.enum(["global", "project", "bot"]), projectPath: project.nullable(), botId: id.nullable(),
  content: z.string(), createdAt: z.number().int().safe(), updatedAt: z.number().int().safe(),
  source: z.enum(["manual", "automatic"]), pinned: z.boolean(), sourceTaskId: id.nullable(), sourceSessionId: id.nullable(),
  provenance: evidence.optional(), state: z.enum(["active", "disabled", "stale"]).optional(),
  validUntil: z.number().int().safe().optional(),
  category: MemoryCategorySchema.optional(),
  importance: MemoryImportanceSchema.optional(),
  accessCount: z.number().int().nonnegative().optional(),
  lastAccessedAt: z.number().int().safe().optional()
}).strict();
export const MemoryPageSchema = z.object({
  records: z.array(MemoryManagedRecordSchema).max(100),
  total: z.number().int().nonnegative(), matches: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(), next: revisionRef.optional()
}).strict();

export const MemoryUsageQuerySchema = z.object({
  sessionId: MemoryRequestIdSchema,
  threadKind: z.enum(["chat", "task"]).optional(),
  threadId: id.optional(),
  memoryId: id.optional(),
  action: MemoryUsageActionSchema.optional(),
  limit: z.number().int().min(1).max(100).optional()
}).strict().refine(value => (value.threadKind === undefined) === (value.threadId === undefined),
  "threadKind 与 threadId 须成对指定");

export const MemoryUsageEntrySchema = z.object({
  id,
  memoryId: id,
  memoryRevision: z.number().int().nonnegative().safe(),
  threadKind: z.enum(["chat", "task"]),
  threadId: id,
  turnId: z.string().min(1).max(128).optional(),
  action: MemoryUsageActionSchema,
  scope: z.enum(["global", "project", "bot"]),
  category: MemoryCategorySchema,
  reason: z.string().min(1).max(160).optional(),
  score: z.number().min(0).max(10000).optional(),
  preview: z.string().max(240).optional(),
  createdAt: z.number().int().safe()
}).strict();

export const MemoryUsageResultSchema = z.object({
  entries: z.array(MemoryUsageEntrySchema).max(100),
  total: z.number().int().nonnegative()
}).strict();

export const MemoryUsageClearSchema = write.extend({
  threadKind: z.enum(["chat", "task"]).optional(),
  threadId: id.optional()
}).strict().refine(value => (value.threadKind === undefined) === (value.threadId === undefined),
  "threadKind 与 threadId 须成对指定");

export const MemoryUsageClearResultSchema = z.object({
  cleared: z.number().int().nonnegative()
}).strict();

export const MemoryIndexStatusQuerySchema = local;
export const MemoryIndexStatusSchema = z.object({
  lexicalVersion: z.number().int().nonnegative(),
  totalActive: z.number().int().nonnegative(),
  lexicalIndexed: z.number().int().nonnegative(),
  pendingLexical: z.number().int().nonnegative(),
  semanticMode: z.enum(["off", "local", "building", "unavailable"]),
  semanticIndexed: z.number().int().nonnegative(),
  modelVersion: z.string().max(256).nullable()
}).strict();

export const MemoryRebuildIndexSchema = write.extend({
  includeVectors: z.boolean().optional()
}).strict();

export const MemoryRebuildIndexResultSchema = z.object({
  rebuilt: z.literal(true),
  lexicalIndexed: z.number().int().nonnegative(),
  semanticQueued: z.boolean()
}).strict();

export type MemoryList = z.infer<typeof MemoryListSchema>;
export type MemorySearch = z.infer<typeof MemorySearchSchema>;
export type MemoryPage = z.infer<typeof MemoryPageSchema>;
export type MemoryGet = z.infer<typeof MemoryGetSchema>;
export type MemoryUsageQuery = z.infer<typeof MemoryUsageQuerySchema>;
export type MemoryUsageEntry = z.infer<typeof MemoryUsageEntrySchema>;
export type MemoryUsageResult = z.infer<typeof MemoryUsageResultSchema>;
export type MemoryUsageClear = z.infer<typeof MemoryUsageClearSchema>;
export type MemoryIndexStatus = z.infer<typeof MemoryIndexStatusSchema>;
export type MemoryRebuildIndex = z.infer<typeof MemoryRebuildIndexSchema>;
export type MemoryRebuildIndexResult = z.infer<typeof MemoryRebuildIndexResultSchema>;
