import type Database from "better-sqlite3";
import type { DeliveryContract } from "../../delivery/contract.js";

export type RequestKind = "question" | "handoff";
export interface RequestSource {
  requestKey: string;
  kind: RequestKind;
  owner: string;
  project: string;
  groupId: string;
  sourceMessageId: number | null;
  sourceBotId: string;
  sourceWorkerId: string;
  sourceTaskId: string;
  sourceAttemptId: string;
  targetBotId: string;
  targetMembership: string;
  contract: DeliveryContract;
}

export interface GroupRequest extends RequestSource {
  mailId: number;
  state: "ready" | "awaiting_delivery" | "proposed" | "running" | "finished" | "blocked" | "cancelled";
  targetTaskId: string | null;
  targetWorkerId: string | null;
  gateId: string | null;
  commitSha: string | null;
  replyMailId: number | null;
}

const select = `SELECT mail_id AS mailId,request_key AS requestKey,kind,state,owner,project,
  group_id AS groupId,source_message_id AS sourceMessageId,source_bot_id AS sourceBotId,
  source_task_id AS sourceTaskId,source_worker_id AS sourceWorkerId,source_attempt_id AS sourceAttemptId,
  target_bot_id AS targetBotId,target_membership AS targetMembership,target_task_id AS targetTaskId,target_worker_id AS targetWorkerId,
  gate_id AS gateId,commit_sha AS commitSha,contract,reply_mail_id AS replyMailId FROM group_requests`;
type Row = Omit<GroupRequest, "contract"> & { contract: string };
const parse = (row: Row): GroupRequest => ({ ...row, contract: JSON.parse(row.contract) });

export function createGroupRequestsRepository(db: Database.Database) {
  const one = (key: "mail_id" | "request_key" | "target_task_id" | "gate_id", value: string | number) => {
    const row = db.prepare(select + " WHERE " + key + "=?").get(value) as Row | undefined;
    return row && parse(row);
  };

  function insertGroupRequest(mailId: number, r: RequestSource) {
    db.prepare(`INSERT INTO group_requests(mail_id,request_key,kind,state,owner,project,group_id,
      source_message_id,source_bot_id,source_task_id,source_worker_id,source_attempt_id,target_bot_id,target_membership,contract,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mailId, r.requestKey, r.kind, r.kind === "question" ? "ready" : "awaiting_delivery",
      r.owner, r.project, r.groupId, r.sourceMessageId, r.sourceBotId, r.sourceTaskId, r.sourceWorkerId,
      r.sourceAttemptId, r.targetBotId, r.targetMembership, JSON.stringify(r.contract), Date.now());
    return one("mail_id", mailId)!;
  }

  function pendingGroupRequests(attemptId: string) {
    const rows = db.prepare(select + " WHERE source_attempt_id=? AND state IN ('ready','awaiting_delivery') ORDER BY mail_id")
      .all(attemptId) as Row[];
    return rows.map(parse);
  }

  function bindGroupRequest(mailId: number, taskId: string, workerId: string) {
    const claim = db.prepare(`UPDATE group_requests SET target_task_id=?,target_worker_id=?,state='running',updated_at=?
      WHERE mail_id=? AND target_task_id IS NULL AND
        ((kind='question' AND state='ready') OR (kind='handoff' AND state='proposed'
          AND (commit_sha IS NOT NULL OR EXISTS (
            SELECT 1 FROM tasks t WHERE t.id=group_requests.source_task_id AND t.isolation='local'
          ))
          AND EXISTS (SELECT 1 FROM decision_gates WHERE id=gate_id AND status='resolved' AND selected_option='start')))`)
      .run(taskId, workerId, Date.now(), mailId);
    if (claim.changes !== 1) throw new Error("协作请求已处理或尚未获准启动");
  }

  function proposeGroupRequest(mailId: number, gateId: string, sha: string | null) {
    return db.prepare(`UPDATE group_requests SET gate_id=?,commit_sha=?,state='proposed',updated_at=?
      WHERE mail_id=? AND state='awaiting_delivery'`).run(gateId, sha, Date.now(), mailId).changes === 1;
  }

  function closeGroupRequest(r: GroupRequest, state: "cancelled" | "blocked" | "finished") {
    return db.prepare("UPDATE group_requests SET state=?,updated_at=? WHERE mail_id=? AND state=?")
      .run(state, Date.now(), r.mailId, r.state).changes === 1;
  }

  function recordGroupReply(mailId: number, targetTaskId: string, reply: number) {
    return db.prepare(`UPDATE group_requests SET reply_mail_id=?,updated_at=?
      WHERE mail_id=? AND target_task_id=? AND state='running' AND reply_mail_id IS NULL`)
      .run(reply, Date.now(), mailId, targetTaskId).changes === 1;
  }

  function consumeGroupReplies(taskId: string, attemptId: string, owner: string) {
    return db.transaction(() => {
      const rows = db.prepare(`SELECT r.mail_id AS mailId,m.body FROM group_requests r
        JOIN mailbox_messages m ON m.id=r.reply_mail_id AND m.reply_to=r.mail_id
        JOIN task_attempts a ON a.id=r.source_attempt_id AND a.task_id=r.source_task_id
        JOIN tasks t ON t.id=a.task_id AND t.round=a.round AND t.group_id=r.group_id AND t.bot_id=r.source_bot_id
        JOIN group_members src ON src.membership_id=a.group_membership AND src.bot_id=t.bot_id AND src.group_id=t.group_id
        JOIN group_members dst ON dst.membership_id=r.target_membership AND dst.bot_id=r.target_bot_id AND dst.group_id=t.group_id
        JOIN workers w ON w.id=r.source_worker_id AND w.task_id=t.id AND w.released_at IS NULL
        WHERE a.id=? AND t.id=? AND r.owner=? AND r.consumed_at IS NULL AND t.status='running' AND a.status='running'
          AND a.intent IS NULL ORDER BY r.mail_id`).all(attemptId, taskId, owner) as { mailId: number; body: string }[];
      const consume = db.prepare("UPDATE group_requests SET consumed_at=? WHERE mail_id=? AND consumed_at IS NULL");
      return rows.filter(r => consume.run(Date.now(), r.mailId).changes === 1);
    })();
  }

  function groupRequestCommit(r: GroupRequest) {
    const row = db.prepare(`SELECT json_extract(a.receipt_json,'$.commitSha') AS sha FROM task_attempts a
      JOIN tasks t ON t.id=a.task_id AND t.group_id=? AND t.bot_id=? AND t.worker_id=? AND t.workspace_path=?
      WHERE a.id=? AND a.task_id=? AND a.status='completed' AND a.round=t.round AND t.status='completed'
        AND json_extract(a.receipt_json,'$.delivery')='task_branch'
        AND json_extract(a.receipt_json,'$.evidence') IN ('executor','user_review')
        AND COALESCE(json_extract(a.receipt_json,'$.files.outcome'),'satisfied')='satisfied'`)
      .get(r.groupId, r.sourceBotId, r.sourceWorkerId, r.project, r.sourceAttemptId, r.sourceTaskId) as { sha?: string } | undefined;
    if (row?.sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.sha)) return row.sha;
  }

  function groupRequestWorkspaceDelivery(r: GroupRequest): boolean {
    const row = db.prepare(`SELECT 1 AS ok FROM task_attempts a
      JOIN tasks t ON t.id=a.task_id AND t.group_id=? AND t.bot_id=? AND t.worker_id=? AND t.workspace_path=? AND t.isolation='local'
      WHERE a.id=? AND a.task_id=? AND a.status='completed' AND a.round=t.round AND t.status='completed'
        AND json_extract(a.receipt_json,'$.delivery')='workspace'
        AND json_extract(a.receipt_json,'$.evidence') IN ('executor','user_review')
        AND COALESCE(json_extract(a.receipt_json,'$.files.outcome'),'satisfied')='satisfied'`)
      .get(r.groupId, r.sourceBotId, r.sourceWorkerId, r.project, r.sourceAttemptId, r.sourceTaskId) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  return {
    insertGroupRequest, pendingGroupRequests, bindGroupRequest, proposeGroupRequest, closeGroupRequest,
    recordGroupReply, consumeGroupReplies, groupRequestCommit, groupRequestWorkspaceDelivery,
    getGroupRequest: (id: number) => one("mail_id", id),
    groupRequestForGate: (id: string) => one("gate_id", id),
    groupRequestForTask: (id: string) => one("target_task_id", id),
    groupRequestForKey: (key: string) => one("request_key", key),
    groupRequestCount: (taskId: string) => (db.prepare("SELECT COUNT(*) AS n FROM group_requests WHERE source_task_id=?")
      .get(taskId) as { n: number }).n
  };
}
