import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  MemoryClearPreviewSchema, MemoryClearSchema, MemoryCreateSchema, MemoryDeleteResultSchema, MemoryDeleteSchema,
  MemorySavedSchema, MemorySetStatusSchema, MemoryUpdateSchema
} from "@myagent/protocol-sdk";
import type { MemoryCategory } from "@myagent/protocol-sdk";
import type { DaemonDatabase } from "../db/sqlite.js";
import { memoryWrite } from "./storage/receipts.js";
import { clearMemories, previewClear } from "./storage/bulk-forget.js";
import { assertNoSecretInMemory } from "./privacy.js";
import type { MemoryRow, MemoryScopeInput } from "./storage/records.js";

export const memoryMutationMethods = [
  "memory.v2.create", "memory.v2.update", "memory.v2.setStatus", "memory.v2.delete", "memory.v2.clear"
] as const;
type Method = (typeof memoryMutationMethods)[number];

export function addManualMemory(storage: DaemonDatabase,
  input: MemoryScopeInput & { content: string; pinned?: boolean; validUntil?: number | null; category?: MemoryCategory; importance?: number }) {
  return storage.transaction(() => {
    assertNoSecretInMemory(input.content);
    const duplicate = storage.memory.duplicate(input);
    if (duplicate) {
      if (input.pinned && !duplicate.pinned) throw new Error("已有相同记忆，请在原记录上置顶");
      return duplicate;
    }
    return storage.addMemory({ ...input, id: `mem_${randomUUID()}` });
  });
}

function knownProject(storage: DaemonDatabase, value: string) {
  if (!path.isAbsolute(value) || value !== path.resolve(value) || !storage.getProject(value)) {
    throw new Error("项目不存在或无法确认记忆范围");
  }
  return value;
}

function current(storage: DaemonDatabase, input: { id: string; expectedRevision: number }): MemoryRow {
  const row = storage.getMemory(input.id);
  if (!row) throw new Error("记忆已不存在或不可用");
  if (row.updatedAt !== input.expectedRevision) throw new Error("记忆内容或状态已更新，请刷新后重新操作");
  return row;
}

/** Desktop-only entry. The caller resolves identity and passes a session
 * fence, never an owner supplied in a request. All business checks are run
 * under the same SQLite writer lock as the operation receipt. */
export function manageMemory(storage: DaemonDatabase, method: Method, params: unknown,
  context: { sessionId?: string; enabled(): boolean }) {
  if (!context.sessionId) throw new Error("无法确认记忆会话");
  const input = method === "memory.v2.clear" ? { ...MemoryClearSchema.parse(params), op: "clear" as const }
    : method === "memory.v2.create" ? { ...MemoryCreateSchema.parse(params), op: "create" as const }
    : method === "memory.v2.delete" ? { ...MemoryDeleteSchema.parse(params), op: "delete" as const }
    : method === "memory.v2.setStatus" ? { ...MemorySetStatusSchema.parse(params), op: "status" as const }
    : { ...MemoryUpdateSchema.parse(params), op: "update" as const };
  if (input.sessionId !== context.sessionId) throw new Error("账号已变化，请重新打开记忆管理");
  if (input.op === "clear" && input.action === "preview") {
    const project = input.projectPath && knownProject(storage, input.projectPath);
    return MemoryClearPreviewSchema.parse(previewClear(storage, project));
  }
  const result = memoryWrite(storage, method, input, () => {
    if (input.op === "clear") {
      const project = input.projectPath && knownProject(storage, input.projectPath);
      return clearMemories(storage, input.expectedRevision, project);
    }
    if (input.op === "delete") {
      const row = current(storage, input);
      if (!storage.deleteMemory(row.id)) throw new Error("删除未完成，请刷新后重试");
      return { deleted: true };
    }
    if (!context.enabled()) throw new Error("长期记忆已关闭");
    if (input.op === "create") {
      const { scope, content, pinned, validUntil, category, importance } = input;
      return addManualMemory(storage, {
        scope: scope.kind, content, pinned, validUntil, category, importance,
        projectPath: scope.kind === "project" ? knownProject(storage, scope.projectPath) : null,
        botId: scope.kind === "bot" ? scope.botId : null
      });
    }
    const row = current(storage, input);
    if (input.op === "status" && input.status === "active" && row.scope === "project") {
      knownProject(storage, row.projectPath ?? "");
    }
    const patch = input.op === "status" ? { state: input.status, validUntil: input.validUntil }
      : { content: input.content, pinned: input.pinned, validUntil: input.validUntil,
        category: input.category, importance: input.importance };
    if (patch.content !== undefined || patch.validUntil !== undefined || patch.state === "active") {
      const duplicate = storage.memory.duplicate({ ...row, content: patch.content ?? row.content,
        validUntil: patch.validUntil === undefined ? row.validUntil : patch.validUntil }, row.id);
      if (duplicate) throw new Error("此范围已有相同的有效记忆，请核对原记录");
    }
    if (!storage.updateMemory(row.id, patch)) throw new Error("该记忆不可修改，请刷新后核对");
    return storage.getMemory(row.id)!;
  });
  if ("id" in result) return MemorySavedSchema.parse({ id: result.id, revision: result.updatedAt });
  return MemoryDeleteResultSchema.parse({ ...result, recallBlocked: true });
}
