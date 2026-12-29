import {
  MemoryGetSchema, MemoryIndexStatusQuerySchema, MemoryIndexStatusSchema,
  MemoryListSchema, MemoryManagedRecordSchema, MemoryPageSchema,
  MemoryRebuildIndexResultSchema, MemoryRebuildIndexSchema, MemorySearchSchema,
  MemorySourcesSchema, MemorySourcesResultSchema,
  MemoryUsageClearResultSchema, MemoryUsageClearSchema, MemoryUsageQuerySchema, MemoryUsageResultSchema
} from "@myagent/protocol-sdk";
import { memoryPage } from "../../memory/storage/browse.js";
import { projectMemoryView } from "../../system/memory-projection.js";
import { cloudSession } from "../../system/cloud-session.js";
import { addManualMemory, manageMemory, memoryMutationMethods } from "../../memory/management.js";
import { MemoryPipelineService, type AutoCaptureTurnInput } from "../../memory/pipeline/index.js";
import { createMemoryTools, type CreateMemoryToolsOptions } from "../../memory/tools.js";
import { relatedTopicIndex } from "../../system/bot/memory-recall.js";
import path from "node:path";
import { z } from "zod";
import { MemoryRequestIdSchema, MemoryPolicyQuerySchema, MemoryPolicyViewSchema, MemoryTextSchema, LegacyMemoryApprovalSchema, MemoryCandidateTargetSchema, MemoryReviewSchema, MemoryReviewResultSchema,
  ThreadMemoryTargetSchema, ThreadMemoryUpdateSchema } from "@myagent/protocol-sdk";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb } from "../../db/sqlite.js";
import { assertNoSecretInMemory } from "../../system/bot-store.js";
import { MemoryCandidateStore, recipeKey } from "../../memory/candidates.js";
import { LegacyApprovalError } from "../../memory/review.js";
import { memoryWrite } from "../../memory/storage/receipts.js";
import { MemorySummaries } from "../../system/memory-summaries.js";
import { resolveMemoryConflict } from "../../memory/resolution.js";
import { readThreadMemoryPolicy, updateThreadMemoryPolicy } from "../../system/thread-memory.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { guardRoutes, routeGroup, type RpcRoutes } from "./context.js";

function validateSession(id?: string) {
  if (id && cloudSession.status().sessionId !== id) throw new Error("账号已变化，请重新打开记忆管理");
}

export class MemoryRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "chat" | "connections" | "events" | "tasks">) {}

  private memoryCandidates?: MemoryCandidateStore;
  private pipelineInstance?: MemoryPipelineService;
  summaries?: MemorySummaries;

  get pipeline(): MemoryPipelineService {
    return this.pipelineInstance ??= new MemoryPipelineService({
      store: daemonDb.memory,
      isMemoryEnabled: () => engineSettings.memoryState()?.memoryEnabled ?? engineSettings.get().personalization.memoryEnabled,
      isRegisteredProject: (resolvedPath) => Boolean(daemonDb.getProject(resolvedPath)),
      isEnabledBot: (botId) => Boolean(daemonDb.getBot(botId)?.enabled),
      readBotTopics: (botId, query) => {
        const bot = daemonDb.getBot(botId);
        if (!bot?.enabled || !bot.directory) return [];
        return relatedTopicIndex(bot.directory, query, false);
      },
      onUpdated: () => this.services.events.emit({ type: "memory.updated" })
    });
  }

  scheduleAutoCapture(input: AutoCaptureTurnInput) {
    try {
      void this.pipeline.scheduleAutoCapture(input);
    } catch {
      console.warn("[Memory] Unable to schedule background memory extraction");
    }
  }

  createTools(options: CreateMemoryToolsOptions) {
    return createMemoryTools(this.pipeline, options);
  }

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
        enabled: () => engineSettings.memoryState()?.memoryEnabled === true,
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

  readonly routes: RpcRoutes = guardRoutes(({ stdio, remote, clientOwner }) => {
    if (!stdio || remote || clientOwner() !== daemonDb.memory.currentOwner()) {
      throw new Error("只有当前账号的本机桌面端可管理记忆");
    }
  }, {
    "memory.v2.policy": ({ params, reply }) => {
      const { sessionId } = MemoryPolicyQuerySchema.parse(params);
      const session = cloudSession.status().sessionId;
      validateSession(sessionId);
      const state = engineSettings.memoryState();
      if (!state) throw new Error("暂时无法确认记忆设置");
      reply(MemoryPolicyViewSchema.parse({ paging: true, resolveConflict: true, semantic: daemonDb.memory.semanticStatus(), sessionId: session,
        memoryEnabled: state.memoryEnabled,
        memoryAutoGenerate: state.memoryAutoGenerate, projectionState: state.projectionState, revision: state.revision,
        usageAudit: true, indexControl: true, autoPipeline: true }));
    },
    "memory.v2.usage": ({ params, reply }) => {
      const input = MemoryUsageQuerySchema.parse(params);
      validateSession(input.sessionId);
      const { sessionId: _, ...filter } = input;
      reply(MemoryUsageResultSchema.parse(daemonDb.memory.queryUsage(filter)));
    },
    "memory.v2.usageClear": ({ params, reply }) => {
      const input = MemoryUsageClearSchema.parse(params);
      validateSession(input.sessionId);
      const result = daemonDb.memory.clearUsage(
        input.threadKind && input.threadId ? { threadKind: input.threadKind, threadId: input.threadId } : undefined
      );
      reply(MemoryUsageClearResultSchema.parse(result));
      if (result.cleared > 0) this.services.events.emit({ type: "memory.updated" });
    },
    "memory.v2.indexStatus": ({ params, reply }) => {
      const input = MemoryIndexStatusQuerySchema.parse(params);
      validateSession(input.sessionId);
      reply(MemoryIndexStatusSchema.parse(daemonDb.memory.indexStatus()));
    },
    "memory.v2.rebuildIndex": ({ params, reply }) => {
      const input = MemoryRebuildIndexSchema.parse(params);
      validateSession(input.sessionId);
      if (!engineSettings.memoryState()?.memoryEnabled) throw new Error("长期记忆已关闭");
      const result = daemonDb.memory.rebuildIndex(input.includeVectors === true);
      reply(MemoryRebuildIndexResultSchema.parse(result));
      this.services.events.emit({ type: "memory.updated" });
    },
    ...routeGroup(["memory.v2.list", "memory.v2.search"], ({ method, params, reply }) => {
      const input = (method === "memory.v2.search" ? MemorySearchSchema : MemoryListSchema).parse(params);
      validateSession(input.sessionId);
      const owner = daemonDb.memory.currentOwner();
      const page = daemonDb.db.transaction(() => memoryPage(daemonDb.db, owner, input,
        (row, proof) => projectMemoryView(row, owner, proof)))();
      reply(MemoryPageSchema.parse(page));
    }),
    ...routeGroup(["memory.v2.get", "memory.v2.sources"], ({ method, params, reply }) => {
      const input = (method === "memory.v2.get" ? MemoryGetSchema : MemorySourcesSchema).parse(params);
      validateSession(input.sessionId);
      const row = daemonDb.db.transaction(() => {
        const record = daemonDb.getMemory(input.id);
        if (!record || input.revision !== undefined && input.revision !== record.updatedAt) {
          throw new Error("记忆或指定版本已不可用");
        }
        const proof = daemonDb.db.prepare("SELECT evidence_owner AS owner FROM project_memory_provenance WHERE memory_id=?")
          .get(input.id) as { owner?: string } | undefined;
        return projectMemoryView(record, daemonDb.memory.currentOwner(), proof?.owner);
      })();
      if (method === "memory.v2.get") reply(MemoryManagedRecordSchema.parse(row));
      else reply(MemorySourcesResultSchema.parse({ id: row.id, revision: row.updatedAt,
        sourceTaskId: row.sourceTaskId, sourceSessionId: row.sourceSessionId, provenance: row.provenance }));
    }),
    "memory.v2.resolveConflict": ({ params, reply }) => {
      if (!engineSettings.memoryState()?.memoryEnabled) throw new Error("长期记忆已关闭");
      const result = resolveMemoryConflict(daemonDb, params, cloudSession.status().sessionId);
      reply(result);
      if ("id" in result) this.services.events.emit({ type: "memory.updated" });
    },
    ...routeGroup(memoryMutationMethods, ({ method, params, reply }) => {
      const result = manageMemory(daemonDb, method, params, {
        sessionId: cloudSession.status().sessionId, enabled: () => engineSettings.memoryState()?.memoryEnabled === true
      });
      reply(result);
      if (!("count" in result)) this.services.events.emit({ type: "memory.updated" });
    }),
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
    "memory.list": ({ params, reply }) => {
      const list = z.object({
        sessionId: MemoryRequestIdSchema.optional(),
        projectPath: z.string().trim().min(1).max(4096).optional(),
        botId: z.string().trim().min(1).max(128).optional()
      }).parse(params);
      validateSession(list.sessionId);
      const rows = daemonDb.listMemories(list.projectPath ? path.resolve(list.projectPath) : undefined, list.botId);
      const owner = daemonDb.memory.currentOwner();
      const evidenceOwners = daemonDb.memoryEvidenceOwners();
      reply(rows.map(row => projectMemoryView(row, owner, evidenceOwners.get(row.id))));
    },
    "memory.add": ({ params, reply }) => {
      const input = z.object({
        content: MemoryTextSchema,
        scope: z.enum(["global", "project", "bot"]).default("global"),
        projectPath: z.string().trim().min(1).max(4096).nullable().optional(),
        botId: z.string().trim().min(1).max(128).nullable().optional(),
        pinned: z.boolean().optional()
      }).parse(params);
      if (input.scope === "project" && (!input.projectPath || !path.isAbsolute(input.projectPath)
          || !daemonDb.getProject(path.resolve(input.projectPath)))) throw new Error("项目级记忆必须指定已登记项目的 projectPath");
      if (input.scope === "bot" && (!input.botId || !daemonDb.getBot(input.botId))) {
        throw new Error("机器人级记忆必须指定存在的 botId");
      }
      if ((input.scope !== "project" && input.projectPath) || (input.scope !== "bot" && input.botId)) {
        throw new Error("记忆的项目或 Bot 标识与所选作用域不符");
      }
      assertNoSecretInMemory(input.content);
      if (!engineSettings.memoryState()?.memoryEnabled) throw new Error("长期记忆已关闭");
      const row = addManualMemory(daemonDb, {
        scope: input.scope,
        projectPath: input.scope === "project" ? path.resolve(input.projectPath!) : null,
        botId: input.scope === "bot" ? input.botId : null,
        content: input.content,
        pinned: input.pinned
      });
      this.services.events.emit({ type: "memory.updated" });
      reply(projectMemoryView(row, daemonDb.memory.currentOwner(), row.provenance ? daemonDb.memoryEvidenceOwners().get(row.id) : undefined));
    },
    "memory.update": ({ params, reply }) => {
      const { id: memoryId, ...changes } = z.object({
        id: z.string().trim().min(1).max(128),
        content: MemoryTextSchema.optional(),
        pinned: z.boolean().optional()
      }).parse(params);
      if (changes.content === undefined && changes.pinned === undefined) throw new Error("未提供记忆修改内容");
      if (changes.content !== undefined) assertNoSecretInMemory(changes.content);
      if (!engineSettings.memoryState()?.memoryEnabled) throw new Error("长期记忆已关闭");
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
    ...routeGroup(["memory.candidates.list", "memory.candidates.approve", "memory.candidates.reject", "memory.v2.review"], ({ method, params, reply, fail }) => {
      const owner = daemonDb.memory.currentOwner();
      const candidates = this.memoryCandidatesForOwner();
      if (!engineSettings.memoryState()?.memoryEnabled) {
        if (method === "memory.candidates.list") return reply([]);
        throw new Error("长期记忆已关闭");
      }
      let result: unknown;
      if (method === "memory.candidates.list") {
        const { projectPath, sessionId } = z.object({ projectPath: z.string().trim().min(1).max(4096).optional(),
          sessionId: MemoryRequestIdSchema.optional() }).strict().parse(params);
        validateSession(sessionId);
        const summaries = this.summaries?.list(projectPath) ?? [];
        const repeated = new Set(summaries.flatMap(({ projectPath: path, evidence }) =>
          evidence.insight?.kind === "verification" ? [JSON.stringify([path, recipeKey(evidence.insight.check)])] : []));
        const singles = candidates.list(owner, projectPath)
          .filter(row => !repeated.has(JSON.stringify([row.projectPath, row.evidence.check])));
        result = [...singles, ...summaries];
      } else {
        const input = method === "memory.v2.review" ? MemoryReviewSchema.parse(params)
          : method === "memory.candidates.approve"
            ? { ...LegacyMemoryApprovalSchema.parse(params), action: "approve" as const, requestId: undefined }
            : { ...MemoryCandidateTargetSchema.parse(params), action: "reject" as const, requestId: undefined };
        if ("sessionId" in input) validateSession(input.sessionId);
        const { candidateId, expectedRevision } = input;
        const decide = () => {
          const summary = candidateId.startsWith("mems_") && this.summaries;
          if (input.action === "reject") return summary ? summary.decide(candidateId, expectedRevision)
            : candidates.reject(owner, candidateId, expectedRevision);
          const { content, supersedesId, supersedesUpdatedAt } = input;
          const replaces = supersedesId && supersedesUpdatedAt !== undefined ? { id: supersedesId, updatedAt: supersedesUpdatedAt } : undefined;
          const legacy = method === "memory.candidates.approve";
          return summary ? summary.decide(candidateId, expectedRevision, content, replaces, legacy)
            : candidates.approve(owner, candidateId, expectedRevision, content, replaces, legacy);
        };
        try {
          if (input.requestId !== undefined) {
            const saved = memoryWrite(daemonDb, method, input, decide);
            result = MemoryReviewResultSchema.parse("id" in saved
              ? { id: saved.id, scope: saved.scope, projectPath: saved.projectPath } : saved);
          } else result = decide();
        } catch (error) {
          if (!(error instanceof LegacyApprovalError)) throw error;
          return fail({ code: -32602, message: error.message,
            data: { details: { code: "MEMORY_LEGACY_APPROVAL_REJECTED", reasonClass: error.reasonClass } } });
        }
        this.services.events.emit({ type: "memory.updated" });
      }
      reply(result);
    })
  });
}
