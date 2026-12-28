import type { ThreadMemoryPolicy, ThreadMemoryTarget } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { captureGlobalMemory, guardOnceRevoked, noMemory, type MemoryGuard } from "./memory-access.js";
import { engineSettings } from "./settings.js";
import { historySync } from "./history-sync.js";

type StoredPolicy = { read_version: number; read_memory: 0 | 1; contribute: 0 | 1 | null; contribution_version: number };
const DEFAULT = { read_version: 0, read_memory: 1, contribute: null, contribution_version: 0 } as const;
const tableFor = (kind: ThreadMemoryTarget["kind"]) => kind === "task"
  ? { table: "task_memory_policy", key: "task_id" } as const
  : { table: "chat_memory_policy", key: "session_id" } as const;

function stored({ kind, id }: ThreadMemoryTarget): StoredPolicy {
  const { table, key } = tableFor(kind);
  return (daemonDb.db.prepare("SELECT read_memory,read_version,contribute,contribution_version FROM " + table + " WHERE " + key + "=?")
    .get(id) as StoredPolicy | undefined) ?? DEFAULT;
}

function ownerThread({ kind, id }: ThreadMemoryTarget): boolean {
  if (kind === "chat") {
    const session = daemonDb.getChatSession(id);
    return Boolean(session && !session.groupId && !session.archivedAt && historySync.canUseConversation(id, session.createdAt));
  }
  const task = daemonDb.getTask(id);
  return Boolean(task && !task.groupId && !task.workerId && !task.parentTaskId && !task.untrustedEvent && !task.archivedAt
    && historySync.canUseTask(id, task.createdAt) && !daemonDb.getTaskRound(task.id, task.round)?.disableDocumentOutput);
}

export function readThreadMemoryPolicy(input: ThreadMemoryTarget): ThreadMemoryPolicy {
  if (!ownerThread(input)) throw new Error("当前会话不支持本机记忆权限设置");
  const policy = stored(input);
  const { memoryEnabled: enabled, memoryAutoGenerate } = engineSettings.get().personalization;
  const mode = input.kind === "task" && !daemonDb.getTask(input.id)?.botId ? "candidate" : "explicit";
  const contribute = mode === "candidate" ? policy.contribute === 1 : policy.contribute !== 0;
  return {
    kind: input.kind, id: input.id, read: policy.read_memory === 1, contribute, contributionMode: mode,
    effectiveRead: enabled && policy.read_memory === 1,
    effectiveContribute: enabled && contribute && (mode === "candidate" || memoryAutoGenerate)
  };
}

export function updateThreadMemoryPolicy(input: ThreadMemoryTarget & { read?: boolean; contribute?: boolean }): ThreadMemoryPolicy {
  return daemonDb.db.transaction(() => {
    if (!ownerThread(input)) throw new Error("当前会话不支持本机记忆权限设置");
    const { table, key } = tableFor(input.kind);
    const prior = stored(input);
    const read = input.read === undefined ? prior.read_memory : Number(input.read);
    const contribute = input.contribute === undefined ? prior.contribute : Number(input.contribute);
    const version = prior.contribution_version + Number(prior.contribute !== contribute);
    daemonDb.db.prepare("INSERT INTO " + table + "(" + key + ",read_memory,contribute,contribution_version) VALUES (?,?,?,?)"
      + " ON CONFLICT(" + key + ") DO UPDATE SET read_memory=excluded.read_memory,contribute=excluded.contribute,"
      + "contribution_version=excluded.contribution_version").run(input.id, read, contribute, version);
    return readThreadMemoryPolicy(input);
  })();
}

/** Follow the actual task chain, including caller restrictions. Comparing
 * each parent separately catches a changed ancestor or two equal max epochs. */
function taskReadChain(taskId: string) {
  const seen = new Set<string>();
  const chain = [];
  let workspace: string | undefined;
  let id: string | null | undefined = taskId;
  while (id) {
    if (seen.has(id) || seen.size >= 16) return;
    seen.add(id);
    const task = daemonDb.getTask(id);
    if (!task || task.untrustedEvent || task.archivedAt || !historySync.canUseTask(id, task.createdAt)) return;
    // workspacePath is the stable project, not the execution worktree.
    // Parent read permission does not grant access to another project.
    if (workspace !== undefined && workspace !== task.workspacePath) return;
    workspace = task.workspacePath;
    const project = daemonDb.getProject(workspace);
    const bot = task.botId && daemonDb.getBot(task.botId);
    if (task.botId && (!bot || !bot.enabled)) return;
    const policy = stored({ kind: "task", id });
    if (!policy.read_memory) return;
    chain.push([id, task.createdAt, workspace, project?.createdAt, task.botId, bot && bot.created_at,
      bot && bot.project_path, task.groupId, task.workerId, policy.read_version]);
    id = task.parentTaskId;
  }
  return chain.length ? JSON.stringify(chain) : undefined;
}

export function canReadTaskMemory(taskId: string): boolean {
  return taskReadChain(taskId) !== undefined;
}

export function captureTaskRead(taskId: string): MemoryGuard {
  const global = captureGlobalMemory();
  try {
    const chain = global() && taskReadChain(taskId);
    if (!chain) return noMemory;
    return guardOnceRevoked(() => global() && taskReadChain(taskId) === chain);
  } catch { return noMemory; }
}

/** First chat turns are assembled before the local session is inserted.
 * Once present, the original binding must survive every subsequent send. */
export function captureChatRead(id: string, owner: () => string | undefined): MemoryGuard {
  const global = captureGlobalMemory();
  const target = { kind: "chat", id } as const;
  try {
    const requester = owner();
    if (!requester || !global()) return noMemory;
    const initial = stored(target);
    if (!initial.read_memory) return noMemory;
    let bound = daemonDb.getChatSession(id);
    const check = guardOnceRevoked(() => {
      if (!global() || owner() !== requester) return false;
      const live = stored(target);
      if (!live.read_memory || live.read_version !== initial.read_version) return false;
      const session = daemonDb.getChatSession(id);
      if (!session) return !bound;
      bound ??= session;
      return !session.archivedAt && historySync.canUseConversation(id, session.createdAt)
        && bound.createdAt === session.createdAt && bound.projectPath === session.projectPath
        && bound.botId === session.botId && bound.groupId === session.groupId;
    });
    return check() ? check : noMemory;
  } catch { return noMemory; }
}

function contributionBinding(target: ThreadMemoryTarget) {
  const chat = target.kind === "chat" ? daemonDb.getChatSession(target.id) : undefined;
  const task = target.kind === "task" ? daemonDb.getTask(target.id) : undefined;
  if (!chat && !task) return;
  const project = task?.workspacePath ?? chat?.projectPath;
  const botId = task?.botId ?? chat?.botId;
  const bot = botId && daemonDb.getBot(botId);
  if (botId && (!bot || !bot.enabled)) return;
  return JSON.stringify([task?.createdAt ?? chat?.createdAt, project, project && daemonDb.getProject(project)?.createdAt,
    botId, bot && bot.created_at, bot && bot.project_path]);
}

/** An automatic save has an extra global gate. Ordinary evidence instead
 * follows the contribution revision, independently of the auto-save switch. */
export function captureContribution(target: ThreadMemoryTarget, explicit = false): MemoryGuard {
  const global = captureGlobalMemory(explicit);
  try {
    if (!global() || !ownerThread(target)) return noMemory;
    const prior = stored(target);
    const binding = contributionBinding(target);
    if (prior.contribute === 0 || !binding) return noMemory;
    return guardOnceRevoked(() => {
      if (!global() || !ownerThread(target) || contributionBinding(target) !== binding) return false;
      const next = stored(target);
      return next.contribute === prior.contribute && next.contribution_version === prior.contribution_version;
    });
  } catch { return noMemory; }
}

/** The originating route still controls scope, group and remote access. */
export function canReadThreadMemory(input: ThreadMemoryTarget): boolean {
  return stored(input).read_memory === 1;
}

/** An accepted contribution never survives disabling and re-enabling the
 * setting mid-run. Project identity and ownership are still checked by the
 * capture layer before any candidate is saved. */
export function taskMemoryContributionRevision(taskId: string): number | undefined {
  const input = { kind: "task", id: taskId } as const;
  if (!engineSettings.get().personalization.memoryEnabled || !ownerThread(input) || daemonDb.getTask(taskId)?.botId) return;
  const policy = stored(input);
  return policy.contribute === 1 ? policy.contribution_version : undefined;
}

export function canContributeTaskMemory(taskId: string, acceptedRevision?: number): boolean {
  const live = taskMemoryContributionRevision(taskId);
  return live !== undefined && (acceptedRevision === undefined || live === acceptedRevision);
}

/** Preserve explicit 'remember' behavior in legacy threads until the owner
 * explicitly disables this thread's contribution. This is user text only,
 * not automatic candidate extraction, and it still obeys the master setting. */
export function explicitMemoryRevision(input: ThreadMemoryTarget): number | undefined {
  if (!ownerThread(input)) return;
  const policy = stored(input);
  return policy.contribute === 0 ? undefined : policy.contribution_version;
}
