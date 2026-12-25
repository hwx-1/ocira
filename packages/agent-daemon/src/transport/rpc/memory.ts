import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { ThreadMemoryTargetSchema, ThreadMemoryUpdateSchema } from "@myagent/protocol-sdk";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb } from "../../db/sqlite.js";
import { assertNoSecretInMemory } from "../../system/bot-store.js";
import { MemoryCandidateStore, recipeKey } from "../../memory/candidates.js";
import { MemorySummaries } from "../../system/memory-summaries.js";
import { readThreadMemoryPolicy, updateThreadMemoryPolicy } from "../../system/thread-memory.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class MemoryRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "chat" | "connections" | "events" | "tasks">) {}

  private memoryCandidates?: MemoryCandidateStore;
  summaries?: MemorySummaries;
  memoryCandidatesForOwner() {
    return this.memoryCandidates ??= new MemoryCandidateStore(daemonDb, (id, createdAt) => historySync.canUseTask(id, createdAt));
  }

  completeMemoryCapture(capture: () => number) {
    try {
      if (capture() > 0) this.services.events.emit({ type: "memory.updated" });
    } catch {
      // Do not expose candidate text, or convert a persisted answer into an error.
      console.warn("[Memory] Unable to persist optional memory");
    }
  }

  start() {
    try {
      this.memoryCandidatesForOwner(); // Also initializes the verified legacy receipt table.
      this.summaries = new MemorySummaries(daemonDb, {
        owner: namedAgentOwner,
        enabled: () => engineSettings.get().personalization.memoryEnabled,
        canRead: (target, createdAt) => target.kind === "chat"
          ? historySync.canUseConversation(target.id, createdAt) : historySync.canUseTask(target.id, createdAt),
        busy: () => this.services.tasks.state.busy || this.services.chat.activeChats.size > 0
          || ![...this.services.connections.clients].some(client => this.services.connections.agentOwner(client) && this.services.connections.isAuthed(client)),
        notify: () => this.services.events.emit({ type: "memory.updated" })
      });
      this.summaries.start();
    } catch {
      console.warn("[Memory] Local background summaries unavailable");
    }
  }

  readonly routes: RpcRoutes = {
    ...routeGroup(["memory.thread.get", "memory.thread.update"], ({ method, params, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("会话记忆设置仅在本机桌面端可用");
      const input = ThreadMemoryTargetSchema.parse({ kind: params.kind, id: params.id });
      if (input.kind === "chat") this.services.chat.namedAgents.assertOwns(input.id, owner);
      const patch = method === "memory.thread.update" ? ThreadMemoryUpdateSchema.parse(params) : undefined;
      if (patch?.summarize !== undefined && !this.summaries) throw new Error("旧会话总结不可用");
      const result = daemonDb.db.transaction(() => {
        const state = patch ? updateThreadMemoryPolicy(patch) : readThreadMemoryPolicy(ThreadMemoryTargetSchema.parse(params));
        return this.summaries?.policy(state, patch?.summarize) ?? state;
      })();
      reply(result);
      if (method === "memory.thread.update") {
        for (const client of this.services.connections.clients) {
          if (this.services.connections.agentOwner(client) === owner && this.services.connections.isAuthed(client)) {
            this.services.connections.sendTo(client, { type: "memory.thread_updated", kind: input.kind, id: input.id });
          }
        }
        if (result.summarize !== undefined) this.services.events.emit({ type: "memory.updated" });
      }
    }),
    "memory.list": ({ params, clientOwner, reply }) => {
      const list = z.object({
        projectPath: z.string().trim().min(1).max(4096).optional(),
        botId: z.string().trim().min(1).max(128).optional()
      }).parse(params);
      const rows = daemonDb.listMemories(list.projectPath ? path.resolve(list.projectPath) : undefined, list.botId);
      const owner = clientOwner();
      const evidenceOwners = daemonDb.memoryEvidenceOwners();
      const result = rows.flatMap(row => {
        const { provenance, ...base } = row;
        if (!owner && (provenance?.supersededAt !== undefined || provenance?.conflict)) return [];
        const evidenceOwner = evidenceOwners.get(row.id);
        if (!owner || (evidenceOwner && evidenceOwner !== owner)) {
          if (evidenceOwner) base.sourceTaskId = null;
          return [{ ...base, ...(owner && (provenance?.supersededAt !== undefined || provenance?.conflict) && {
            provenance: { ...(provenance?.supersededAt !== undefined && { supersededAt: provenance.supersededAt, supersededBy: provenance.supersededBy }),
              ...(provenance?.conflict && { conflict: provenance.conflict }) }
          }) }];
        }
        if (!provenance?.sources?.length) return [row];
        // Source identifiers are local evidence, not a way to discover a
        // deleted conversation, revoked account scope, or another project.
        const sources = provenance.sources.filter(ref => {
          if (ref.kind === "task") {
            const task = daemonDb.getTask(ref.id);
            return task?.workspacePath === row.projectPath && !task.archivedAt && historySync.canUseTask(ref.id, task.createdAt) &&
              Boolean(daemonDb.db.prepare("SELECT 1 FROM task_checkpoints WHERE task_id=? AND round=?").get(ref.id, ref.turn));
          }
          const chat = daemonDb.getChatSession(ref.id);
          return chat?.projectPath === row.projectPath && !chat.archivedAt && historySync.canUseConversation(ref.id, chat.createdAt) &&
            Boolean(daemonDb.db.prepare("SELECT 1 FROM chat_messages WHERE session_id=? AND id=? AND role='user'").get(ref.id, ref.turn));
        });
        if (row.sourceTaskId && !sources.some(ref => ref.kind === "task" && ref.id === row.sourceTaskId)) base.sourceTaskId = null;
        return [{ ...base, provenance: { ...provenance, sources } }];
      });
      reply(result);
    },
    "memory.add": ({ params, reply }) => {
      const input = z.object({
        content: z.string().trim().min(1).max(500),
        scope: z.enum(["global", "project", "bot"]).default("global"),
        projectPath: z.string().trim().min(1).max(4096).nullable().optional(),
        botId: z.string().trim().min(1).max(128).nullable().optional(),
        pinned: z.boolean().optional()
      }).parse(params);
      if (input.scope === "project" && !input.projectPath) throw new Error("项目级记忆必须指定 projectPath");
      if (input.scope === "bot" && (!input.botId || !daemonDb.getBot(input.botId))) {
        throw new Error("机器人级记忆必须指定存在的 botId");
      }
      if ((input.scope !== "project" && input.projectPath) || (input.scope !== "bot" && input.botId)) {
        throw new Error("记忆的项目或 Bot 标识与所选作用域不符");
      }
      assertNoSecretInMemory(input.content);
      const row = daemonDb.addMemory({
        id: `mem_${randomUUID()}`,
        scope: input.scope,
        projectPath: input.scope === "project" ? path.resolve(input.projectPath!) : null,
        botId: input.scope === "bot" ? input.botId : null,
        content: input.content,
        pinned: input.pinned
      });
      this.services.events.emit({ type: "memory.updated" });
      reply(row);
    },
    "memory.update": ({ params, reply }) => {
      const { id: memoryId, ...changes } = z.object({
        id: z.string().trim().min(1).max(128),
        content: z.string().trim().min(1).max(500).optional(),
        pinned: z.boolean().optional()
      }).parse(params);
      if (changes.content === undefined && changes.pinned === undefined) throw new Error("未提供记忆修改内容");
      if (changes.content !== undefined) assertNoSecretInMemory(changes.content);
      if (!daemonDb.updateMemory(memoryId, changes)) throw new Error("记忆条目不存在");
      this.services.events.emit({ type: "memory.updated" });
      reply({ updated: true });
    },
    "memory.delete": ({ params, reply }) => {
      const { id: memoryId } = z.object({ id: z.string().trim().min(1).max(128) }).parse(params);
      const ok = daemonDb.deleteMemory(memoryId);
      if (ok) this.services.events.emit({ type: "memory.updated" });
      reply({ deleted: ok });
    },
    ...routeGroup(["memory.summaries.get", "memory.summaries.set", "memory.summaries.run"], async ({ method, params, clientOwner, reply }) => {
      if (!clientOwner() || !this.summaries) throw new Error("旧会话总结仅在本机桌面端可用");
      const schema = z.object({ projectPath: z.string().min(1).max(4096) }).strict();
      let result;
      if (method === "memory.summaries.set") {
        const { projectPath, enabled } = schema.extend({ enabled: z.boolean() }).parse(params);
        result = this.summaries.set(projectPath, enabled);
      } else {
        const { projectPath } = schema.parse(params);
        result = method === "memory.summaries.run" ? await this.summaries.run(projectPath) : this.summaries.status(projectPath);
      }
      reply(result);
    }),
    ...routeGroup(["memory.candidates.list", "memory.candidates.approve", "memory.candidates.reject"], ({ method, params, stdio, remote, reply }) => {
      if (!stdio || remote) throw new Error("只有本机桌面可管理记忆候选");
      const owner = namedAgentOwner();
      const candidates = this.memoryCandidatesForOwner();
      const target = z.object({
        candidateId: z.string().regex(/^mem[cs]_[a-f0-9-]{36}$/u),
        expectedRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
      }).strict();
      let result: unknown;
      if (method === "memory.candidates.list") {
        const { projectPath } = z.object({ projectPath: z.string().trim().min(1).max(4096).optional() }).strict().parse(params);
        const summaries = this.summaries?.list(projectPath) ?? [];
        const repeated = new Set(summaries.flatMap(({ projectPath: path, evidence }) =>
          evidence.insight?.kind === "verification" ? [JSON.stringify([path, recipeKey(evidence.insight.check)])] : []));
        const singles = candidates.list(owner, projectPath)
          .filter(row => !repeated.has(JSON.stringify([row.projectPath, row.evidence.check])));
        result = [...singles, ...summaries];
      } else if (method === "memory.candidates.approve") {
        const { candidateId, expectedRevision, content, supersedesId, supersedesUpdatedAt } = target.extend({
          content: z.string().trim().min(1).max(500),
          supersedesId: z.string().trim().min(1).max(128).optional(),
          supersedesUpdatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
        }).refine(p => (p.supersedesId === undefined) === (p.supersedesUpdatedAt === undefined)).parse(params);
        const replaces = supersedesId && supersedesUpdatedAt !== undefined ? { id: supersedesId, updatedAt: supersedesUpdatedAt } : undefined;
        result = candidateId.startsWith("mems_") && this.summaries ? this.summaries.decide(candidateId, expectedRevision, content, replaces)
          : candidates.approve(owner, candidateId, expectedRevision, content, replaces);
        this.services.events.emit({ type: "memory.updated" });
      } else {
        const { candidateId, expectedRevision } = target.parse(params);
        result = candidateId.startsWith("mems_") && this.summaries ? this.summaries.decide(candidateId, expectedRevision)
          : candidates.reject(owner, candidateId, expectedRevision);
        this.services.events.emit({ type: "memory.updated" });
      }
      reply(result);
    })
  };
}
