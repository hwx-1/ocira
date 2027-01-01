import { createHash, randomUUID } from "node:crypto";
import { daemonDb as db, type TaskRow } from "../db/sqlite.js";
import type { GroupRequest, RequestKind } from "../db/groups/requests.js";
import type { DeliveryContract } from "../delivery/contract.js";
import { inputHint } from "../group-plan/instruction.js";
import { findGitIgnoredPaths } from "../sandbox/worktree-transaction.js";
import { sensitiveMemoryReason } from "../memory/privacy.js";
import { groupWorkerScope, publicGroupSource } from "./group-handoff.js";
import type { TaskEvent, TaskOutcome } from "./task-outcomes.js";

export const MAX_COLLAB_MAILS_PER_TASK = 5;
export const REQUEST_GATE_PREFIX = "handoff_";

export interface RequestActor {
  taskId: string;
  workerId: string;
  attemptId: string;
  owner: string;
  groupId: string;
  botId: string;
}

function checkActor(actor: RequestActor) {
  const task = db.getTask(actor.taskId);
  const worker = db.getWorker(actor.workerId);
  if (!task || task.status !== "running" || task.archivedAt || task.workerId !== actor.workerId ||
      task.botId !== actor.botId || groupWorkerScope(task)?.id !== actor.groupId || !db.groupAttemptCurrent(task.id, actor.attemptId) ||
      !worker || worker.released_at || worker.task_id !== task.id || worker.group_id !== actor.groupId ||
      worker.bot_id !== actor.botId || worker.project_path !== task.workspacePath ||
      !db.db.prepare("SELECT 1 FROM task_attempts WHERE id=? AND task_id=? AND round=? AND status='running' AND intent IS NULL")
        .get(actor.attemptId, actor.taskId, task.round)) throw new Error("协作来源已失效");
  return task;
}

/** Each request has a single immutable sender, recipient and attempt. No parsing of message text. */
export function createGroupRequest(actor: RequestActor, targetBotId: string, kind: RequestKind, subject: string,
  body: string, contract: DeliveryContract) {
  return db.transaction(() => {
    const task = checkActor(actor);
    if (db.groupRequestForTask(task.id) || db.findGroupBoardTaskByTaskId(task.id)?.planSourceId) {
      throw new Error("协作接收方和计划步骤不可再次转派");
    }
    const target = db.getBot(targetBotId);
    const targetMembership = db.groupMembership(actor.groupId, targetBotId);
    if (!target?.enabled || target.id === actor.botId || !targetMembership ||
      (target.agent_runner ?? "builtin") !== "builtin") throw new Error("请选择群内已启用的受管成员");
    if (kind === "handoff" && !contract.outputs.length) throw new Error("转交文件工作需要明确的 outputs 相对文件路径。仅咨询请使用 question。");
    if (kind === "handoff" && task.isolation === "worktree") {
      const ignored = findGitIgnoredPaths(task.workspacePath, contract.outputs);
      if (ignored.length) {
        throw new Error(`以下转交目标被项目 .gitignore 忽略，无法通过任务分支交付：${JSON.stringify(ignored)}。请改用未被忽略的相对路径。`);
      }
    }
    if (kind === "question" && contract.outputs.length) throw new Error("只读咨询不能要求文件交付");
    if (sensitiveMemoryReason(JSON.stringify([subject, body, contract]))) throw new Error("协作请求包含疑似凭据");
    const requestKey = createHash("sha256").update(JSON.stringify([actor.attemptId, target.id, kind, subject, body, contract])).digest("hex");
    const prior = db.groupRequestForKey(requestKey);
    if (prior) return { request: prior };
    if (db.groupRequestCount(task.id) >= MAX_COLLAB_MAILS_PER_TASK) throw new Error("当前任务的协作请求已达上限");
    const mail = db.appendMailboxMessage({ workerId: actor.workerId, to: "bot:" + target.id,
      type: kind, subject, body, priority: kind === "handoff" ? 1 : 0, requestId: "collab_" + requestKey });
    const request = db.insertGroupRequest(mail.id, {
      requestKey, kind, owner: actor.owner, project: task.workspacePath, groupId: actor.groupId,
      sourceMessageId: db.getTaskRound(task.id, task.round)?.groupBeforeMessageId ?? null,
      sourceBotId: actor.botId, sourceTaskId: task.id, sourceWorkerId: actor.workerId,
      sourceAttemptId: actor.attemptId, targetBotId, targetMembership, contract
    });
    const message = db.appendGroupMessage({
      groupId: actor.groupId, threadId: task.groupThreadId, sender: "bot", botId: actor.botId, taskId: task.id, kind: "collab",
      content: (kind === "handoff" ? "建议转交给 " : "只读咨询 ") + target.name + " · " + subject + "\n" + body.slice(0, 600),
      meta: { collabKind: "mail", mailId: mail.id, mailType: kind, fromBotId: actor.botId, toBotId: target.id, subject }
    });
    return { request, mail, message };
  });
}

function sameMembers(r: GroupRequest) {
  return !!r.targetMembership && db.groupMembership(r.groupId, r.targetBotId) === r.targetMembership &&
    db.groupAttemptCurrent(r.sourceTaskId, r.sourceAttemptId);
}

export function validateRequest(r: GroupRequest, owner: string) {
  const source = db.getTask(r.sourceTaskId);
  const target = db.getBot(r.targetBotId);
  const mail = db.getMailboxMessage(r.mailId);
  if (!source || source.archivedAt || source.workerId !== r.sourceWorkerId || source.botId !== r.sourceBotId ||
      !sameMembers(r) || groupWorkerScope(source)?.id !== r.groupId ||
      source.workspacePath !== r.project || !owner || owner !== r.owner ||
      (r.sourceMessageId !== null && publicGroupSource(r.groupId, r.sourceMessageId)?.sender !== "user") ||
      !target?.enabled || (target.agent_runner ?? "builtin") !== "builtin" ||
      mail?.to_addr !== "bot:" + target.id ||
      mail.type !== r.kind || mail.worker_id !== r.sourceWorkerId || mail.state !== "pending") {
    throw new Error("协作请求的来源、成员、项目或账号已变化");
  }
  if (r.kind === "handoff") {
    if (source.isolation === "worktree") {
      if (!r.commitSha || db.groupRequestCommit(r) !== r.commitSha) {
        throw new Error("上游交付版本已失效，请从原任务重新转交");
      }
    } else if (r.commitSha !== null || !db.groupRequestWorkspaceDelivery(r)) {
      throw new Error("上游工作区交付已失效，请从原任务重新转交");
    }
  }
  return { source, target, mail };
}

function expectedRequestIsolation(r: GroupRequest): "local" | "worktree" {
  if (r.kind === "handoff") return r.commitSha ? "worktree" : "local";
  return db.getTask(r.sourceTaskId)?.isolation ?? db.getGroup(r.groupId)?.isolation ?? "local";
}

/** Both ends of the persisted link must agree. A removed request must never turn the child
 * into an unrestricted worker. Worktree recipients pin their base; local recipients share the project branch. */
export function executionRequest(task: TaskRow, owner: string) {
  if (!task.groupId) return;
  const mailId = db.getTaskRound(task.id, task.round)?.groupRequestId;
  const request = db.groupRequestForTask(task.id);
  if (!mailId && !request) return;
  const expectedIsolation = request ? expectedRequestIsolation(request) : "worktree";
  if (!mailId || !request || request.mailId !== mailId || request.state !== "running" ||
      request.targetWorkerId !== task.workerId || request.targetBotId !== task.botId ||
      request.groupId !== task.groupId || request.project !== task.workspacePath || task.isolation !== expectedIsolation ||
      (request.kind === "handoff" && expectedIsolation === "worktree" && task.worktreePath && request.commitSha !== task.baseRef)) {
    throw new Error("协作任务已失效，请从原请求重新启动。");
  }
  validateRequest(request, owner);
  return request;
}

export function bindRequest(mailId: number, taskId: string, workerId: string, owner: string, note?: string | null) {
  const r = db.getGroupRequest(mailId);
  const task = db.getTask(taskId);
  if (!r || !task || r.groupId !== task.groupId || r.targetBotId !== task.botId ||
      r.project !== task.workspacePath || task.workerId !== workerId || task.isolation !== expectedRequestIsolation(r)) {
    throw new Error("协作请求与目标任务不匹配");
  }
  validateRequest(r, owner);
  if (r.kind === "handoff") {
    if (!r.gateId || r.state !== "proposed" || !db.resolveDecisionGate({ id: r.gateId,
      status: "resolved", selectedOption: "start", note, resolvedBy: "user" })) throw new Error("转交请求已失效");
  } else {
    checkActor({ taskId: r.sourceTaskId, workerId: r.sourceWorkerId, attemptId: r.sourceAttemptId,
      owner, botId: r.sourceBotId, groupId: r.groupId });
  }
  db.bindGroupRequest(mailId, taskId, workerId);
}

function saveReply(r: GroupRequest, body: string) {
  const mail = db.getMailboxMessage(r.mailId);
  if (!r.targetTaskId || !mail || mail.to_addr !== "bot:" + r.targetBotId ||
      !db.markMailboxHandled(r.mailId)) throw new Error("该请求已回复或失效");
  const reply = db.appendMailboxMessage({ workerId: r.targetWorkerId, to: "bot:" + r.sourceBotId,
    type: "reply", subject: "回复 " + mail.subject, body, replyTo: r.mailId, requestId: "reply_" + r.mailId });
  if (!db.recordGroupReply(r.mailId, r.targetTaskId, reply.id)) throw new Error("协作回复已处理");
  const threadId = db.getTask(r.targetTaskId)?.groupThreadId ?? db.getTask(r.sourceTaskId)?.groupThreadId;
  const message = db.appendGroupMessage({ groupId: r.groupId, threadId, sender: "bot", botId: r.targetBotId,
    taskId: r.targetTaskId, kind: "collab", content: "回复 #" + r.mailId + " · " + body.slice(0, 600),
    meta: { collabKind: "mail_reply", mailId: reply.id, replyToMailId: r.mailId,
      fromBotId: r.targetBotId, toBotId: r.sourceBotId, subject: mail.subject } });
  return { reply, message };
}

export function answerQuestion(actor: RequestActor, mailId: number, body: string) {
  return db.transaction(() => {
    checkActor(actor);
    const r = db.getGroupRequest(mailId);
    if (!r || r.kind !== "question" || r.state !== "running" || r.targetTaskId !== actor.taskId ||
        r.targetWorkerId !== actor.workerId || r.targetBotId !== actor.botId || actor.groupId !== r.groupId ||
        r.replyMailId || sensitiveMemoryReason(body)) throw new Error("只能回复本任务收到且未处理的咨询");
    validateRequest(r, actor.owner);
    return { ...saveReply(r, body), sourceTaskId: r.sourceTaskId };
  });
}

/** Called only in the same transaction that publishes the immutable attempt receipt. */
export function settleGroupRequests(task: TaskRow, attemptId: string, status: TaskOutcome,
  finalAnswer: string | undefined, events: TaskEvent[], continuing: boolean) {
  if (!task.groupId || !task.botId) return;
  const groupId = task.groupId;
  const threadId = task.groupThreadId;
  const publish = (message: ReturnType<typeof db.appendGroupMessage>) =>
    events.push({ type: "group.message", groupId, threadId: message.threadId, message });
  for (const r of db.pendingGroupRequests(attemptId)) {
    const isWorktreeSource = task.isolation === "worktree";
    const sha = !continuing && status === "completed" && r.kind === "handoff" && isWorktreeSource
      ? db.groupRequestCommit(r) : undefined;
    const localReady = !continuing && status === "completed" && r.kind === "handoff" && !isWorktreeSource
      && db.groupRequestWorkspaceDelivery(r);
    const target = db.getBot(r.targetBotId);
    const mail = db.getMailboxMessage(r.mailId);
    if ((!sha && !localReady) || !target?.enabled || !sameMembers(r) || !mail || mail.state !== "pending") {
      db.closeGroupRequest(r, "blocked");
      db.markMailboxHandled(r.mailId);
      publish(db.appendGroupMessage({ groupId, threadId, sender: "system", kind: "collab", botId: null, taskId: task.id,
        content: "协作请求 #" + r.mailId + " 未启动，请核对来源任务的交付版本和接收成员。" }));
      continue;
    }
    const gateId = REQUEST_GATE_PREFIX + randomUUID();
    if (!db.proposeGroupRequest(r.mailId, gateId, sha ?? null)) continue;
    const question = ["转交给 " + target.name + " · " + mail.subject.replace(/[\p{Cc}\p{Cf}]/gu, " "),
      ...(sha ? ["上游版本 " + sha.slice(0, 12)] : ["上游已在本地当前分支完成交付"]),
      ...(r.contract.inputs.length ? [inputHint(r.contract.inputs)] : []),
      "仅可写入 " + JSON.stringify(r.contract.outputs),
      sha ? "从桌面确认后在独立任务分支执行，沿用当前审批设置。" : "从桌面确认后在当前项目目录（共享分支）执行，沿用当前审批设置。"].join("\n");
    const gate = db.createDecisionGate({ id: gateId, groupId, taskId: task.id, botId: r.sourceBotId, sourceAttemptId: attemptId,
      question, options: [{ key: "start", label: "按上述范围启动" }] });
    events.push({ type: "group.gate.updated", groupId, gate });
    publish(db.appendGroupMessage({ groupId, threadId, sender: "system", kind: "gate", botId: r.sourceBotId,
      taskId: task.id, content: question, meta: { gateId, gateQuestion: question,
        gateOptions: gate.options, gateStatus: "pending", mailId: r.mailId, mailType: "handoff", requestText: mail.body } }));
  }

  const request = db.groupRequestForTask(task.id);
  if (!request || request.state !== "running" || status === "waiting_input" || continuing) return;
  if (!request.replyMailId && db.getMailboxMessage(request.mailId)?.state === "pending") {
    // A failed or cancelled run cannot send its speculative output back as a delivery.
    const body = status === "completed" && finalAnswer && !sensitiveMemoryReason(finalAnswer)
      ? finalAnswer.slice(0, 4000) : status === "completed" ? "请查看本轮交付回执。" : "本次协作未完成，请核对任务回执。";
    publish(saveReply(request, body).message);
  }
  db.closeGroupRequest(request, status === "completed" ? "finished" : status === "cancelled" ? "cancelled" : "blocked");
}
