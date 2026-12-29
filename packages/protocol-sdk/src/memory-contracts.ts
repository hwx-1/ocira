import { z } from "zod";
import type { RpcRequest } from "./rpc.js";
import {
  MemoryClearPreviewSchema, MemoryClearSchema, MemoryConflictPreviewSchema,
  MemoryCreateSchema, MemoryDeleteResultSchema, MemoryDeleteSchema, MemoryGetSchema,
  MemoryIndexStatusQuerySchema, MemoryIndexStatusSchema,
  MemoryListSchema, MemoryManagedRecordSchema, MemoryPageSchema, MemoryPolicyQuerySchema,
  MemoryPolicyViewSchema, MemoryRebuildIndexResultSchema, MemoryRebuildIndexSchema,
  MemoryResolveConflictSchema, MemoryReviewResultSchema,
  MemoryReviewSchema, MemorySavedSchema, MemorySearchSchema, MemorySetStatusSchema,
  MemorySourcesResultSchema, MemorySourcesSchema, MemoryUpdateSchema,
  MemoryUsageClearResultSchema, MemoryUsageClearSchema, MemoryUsageQuerySchema, MemoryUsageResultSchema
} from "./memory.js";

type Method = Extract<RpcRequest["method"], `memory.v2.${string}`>;

/** Only methods exposed by a running daemon belong here. A newly registered
 * RPC requires both schemas and removing an RPC invalidates its entry. The
 * per-action handler still checks which response the specific action admits. */
export const MemoryV2Contracts = {
  "memory.v2.list": { request: MemoryListSchema, response: MemoryPageSchema },
  "memory.v2.search": { request: MemorySearchSchema, response: MemoryPageSchema },
  "memory.v2.get": { request: MemoryGetSchema, response: MemoryManagedRecordSchema },
  "memory.v2.sources": { request: MemorySourcesSchema, response: MemorySourcesResultSchema },
  "memory.v2.policy": { request: MemoryPolicyQuerySchema, response: MemoryPolicyViewSchema },
  "memory.v2.create": { request: MemoryCreateSchema, response: MemorySavedSchema },
  "memory.v2.update": { request: MemoryUpdateSchema, response: MemorySavedSchema },
  "memory.v2.setStatus": { request: MemorySetStatusSchema, response: MemorySavedSchema },
  "memory.v2.delete": { request: MemoryDeleteSchema, response: MemoryDeleteResultSchema },
  "memory.v2.clear": {
    request: MemoryClearSchema, response: z.union([MemoryClearPreviewSchema, MemoryDeleteResultSchema])
  },
  "memory.v2.review": { request: MemoryReviewSchema, response: MemoryReviewResultSchema },
  "memory.v2.resolveConflict": {
    request: MemoryResolveConflictSchema, response: z.union([MemoryConflictPreviewSchema, MemorySavedSchema])
  },
  "memory.v2.usage": { request: MemoryUsageQuerySchema, response: MemoryUsageResultSchema },
  "memory.v2.usageClear": { request: MemoryUsageClearSchema, response: MemoryUsageClearResultSchema },
  "memory.v2.indexStatus": { request: MemoryIndexStatusQuerySchema, response: MemoryIndexStatusSchema },
  "memory.v2.rebuildIndex": { request: MemoryRebuildIndexSchema, response: MemoryRebuildIndexResultSchema }
} as const satisfies Record<Method, { request: z.ZodTypeAny; response: z.ZodTypeAny }>;
