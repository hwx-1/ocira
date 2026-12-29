import os from "node:os";
import path from "node:path";
import { daemonDb } from "../db/sqlite.js";
import { explicitMemoryFrom } from "../memory/capture-policy.js";
import { inferCategory } from "../memory/pipeline/extractor.js";
import { engineSettings } from "./settings.js";
import { explicitMemoryRevision } from "./thread-memory.js";

/** Both switches must be on when accepting a local owner turn and again at
 * successful completion. Capture never loads outputs, tools or another model. */
export function memoryCaptureEnabled(): boolean {
  const { memoryEnabled, memoryAutoGenerate } = engineSettings.get().personalization;
  return memoryEnabled && memoryAutoGenerate;
}

function registeredProject(input?: string | null): string | undefined {
  if (!input || !path.isAbsolute(input)) return;
  const resolved = path.resolve(input);
  if (resolved === path.parse(resolved).root || resolved === path.resolve(os.homedir())) return;
  if (daemonDb.listProjects().some(({ path: registered }) => registered === resolved)) return resolved;
}

interface ChatMemoryCapture {
  sessionId: string;
  userMessageId: number;
  assistantMessageId: number;
  rawUserMessage: string;
  revision?: number;
  projectPath?: string;
  botId?: string;
}

/** Only call from confirmed owner-local chat acceptance + successful completion.
 * Revalidate the saved records rather than accepting free-form callers' provenance. */
export function captureChatMemories(input: ChatMemoryCapture): number {
  if (!memoryCaptureEnabled()) return 0;
  const candidate = explicitMemoryFrom(input.rawUserMessage);
  if (!candidate) return 0;
  const live = explicitMemoryRevision({ kind: "chat", id: input.sessionId });
  if (live === undefined || (input.revision !== undefined && input.revision !== live)) return 0;
  const session = daemonDb.getChatSession(input.sessionId);
  if (!session || session.groupId || session.archivedAt || (session.botId ?? undefined) !== input.botId) return 0;
  if (session.projectPath && (!input.projectPath || path.resolve(input.projectPath) !== path.resolve(session.projectPath))) return 0;
  if (!daemonDb.hasCompletedChatTextPair(input.sessionId, input.userMessageId, input.assistantMessageId, input.rawUserMessage)) return 0;
  const projectPath = input.botId ? undefined : registeredProject(input.projectPath);
  if (input.botId) {
    const bot = daemonDb.getBot(input.botId);
    if (!bot?.enabled || (bot.project_path && (!input.projectPath || path.resolve(input.projectPath) !== path.resolve(bot.project_path)))) return 0;
  } else if (input.projectPath && !projectPath) {
    return 0;
  }
  const scope = input.botId ? "bot" : projectPath ? "project" : "global";
  // A global directive in a scoped chat is not silently repurposed, and plain
  // unscoped chat is never promoted to global memory.
  if (candidate.global !== (scope === "global")) return 0;
  const category = inferCategory(candidate.content);
  const saved = daemonDb.memory.addStructuredAutomaticMemories({
    scope,
    projectPath,
    botId: input.botId,
    entries: [{ content: candidate.content, category, importance: 0.85 }],
    sourceSessionId: input.sessionId,
    operationId: `chat:${input.sessionId}:${input.userMessageId}`
  });
  if (saved.length > 0) {
    daemonDb.memory.recordUsage(saved.map(row => ({
      memoryId: row.id,
      memoryRevision: row.updatedAt,
      threadKind: "chat",
      threadId: input.sessionId,
      turnId: String(input.userMessageId),
      action: "auto_saved",
      scope: row.scope,
      category: row.category ?? category,
      reason: "explicit_directive",
      score: 0.85
    })));
  }
  return saved.length;
}

/** This entrypoint requires positive in-memory provenance from owner-local
 * dispatch. A persisted rawPrompt alone is not sufficient: synthetic tasks,
 * retries after restart, group runs, and webhooks are not eligible. */
export function captureTaskMemories(input: { taskId: string; round: number; rawUserMessage: string; revision?: number }): number {
  if (!memoryCaptureEnabled()) return 0;
  const candidate = explicitMemoryFrom(input.rawUserMessage);
  if (!candidate || candidate.global) return 0;
  const live = explicitMemoryRevision({ kind: "task", id: input.taskId });
  if (live === undefined || (input.revision !== undefined && input.revision !== live)) return 0;
  const task = daemonDb.getTask(input.taskId);
  if (!task || task.status !== "completed" || task.round !== input.round || task.groupId
      || task.workerId || task.parentTaskId || task.untrustedEvent || task.archivedAt) return 0;
  const execution = daemonDb.getTaskRound(task.id, input.round);
  if (execution?.rawPrompt?.trim() !== input.rawUserMessage.trim() || execution.attachmentIds.length) return 0;
  const projectPath = registeredProject(task.workspacePath);
  const category = inferCategory(candidate.content);
  if (projectPath) {
    const saved = daemonDb.memory.addStructuredAutomaticMemories({
      scope: "project",
      projectPath,
      entries: [{ content: candidate.content, category, importance: 0.85 }],
      sourceTaskId: task.id,
      operationId: `task:${task.id}:${task.round}`
    });
    if (saved.length > 0) {
      daemonDb.memory.recordUsage(saved.map(row => ({
        memoryId: row.id,
        memoryRevision: row.updatedAt,
        threadKind: "task",
        threadId: task.id,
        turnId: String(task.round),
        action: "auto_saved",
        scope: row.scope,
        category: row.category ?? category,
        reason: "explicit_directive",
        score: 0.85
      })));
    }
    return saved.length;
  }
  if (!task.botId || !daemonDb.getBot(task.botId)?.enabled) return 0;
  const saved = daemonDb.memory.addStructuredAutomaticMemories({
    scope: "bot",
    botId: task.botId,
    entries: [{ content: candidate.content, category, importance: 0.85 }],
    sourceTaskId: task.id,
    operationId: `task:${task.id}:${task.round}`
  });
  if (saved.length > 0) {
    daemonDb.memory.recordUsage(saved.map(row => ({
      memoryId: row.id,
      memoryRevision: row.updatedAt,
      threadKind: "task",
      threadId: task.id,
      turnId: String(task.round),
      action: "auto_saved",
      scope: row.scope,
      category: row.category ?? category,
      reason: "explicit_directive",
      score: 0.85
    })));
  }
  return saved.length;
}
