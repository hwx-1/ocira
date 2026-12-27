import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-task-rewind-"));
process.env.MYAGENT_HOME = tempRoot;
process.env.DAEMON_DB_PATH = path.join(tempRoot, "daemon.db");

let db: typeof import("./sqlite.js").daemonDb;

beforeAll(async () => {
  ({ daemonDb: db } = await import("./sqlite.js"));
});

afterAll(() => {
  db.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("按轮编辑与图片分析持久化", () => {
  it("撤回已停止的追问后，状态来自仍可见的末轮，跳过之前已撤回的轮次", () => {
    const id = "restore-status";
    db.createTask({ id, prompt: "first", workspacePath: tempRoot });
    db.appendTaskEvent(id, { type: "task.finished", status: "completed", round: 1 });
    db.updateTaskStatus(id, "completed");
    for (const round of [2, 3]) {
      const turn = { prompt: "cancel", attachmentIds: [] };
      db.queueTaskFollowUp(id, round - 1, turn);
      const seq = db.appendTaskEvent(id, { type: "task.follow_up", round, prompt: turn.prompt });
      db.appendTaskEvent(id, { type: "task.finished", status: "cancelled", round });
      db.updateTaskStatus(id, "cancelled");
      db.recallTaskTurn(id, round, round, seq, turn);
      expect(db.getTask(id)).toMatchObject({ round, status: "completed" });
    }
  });

  it("keeps recent decisions in capped history without losing edit boundaries", () => {
    const id = "long";
    db.createTask({ id, prompt: "first", workspacePath: tempRoot });
    const boundary = db.appendTaskEvent(id, { type: "task.follow_up", round: 2, prompt: "second" });
    db.db.transaction(() => {
      for (let i = 0; i < 50_000; i++) db.appendTaskEvent(id, { type: "test", i });
    })();
    const rows = db.getAllTaskEvents(id);
    expect(rows).toHaveLength(50_000);
    expect(rows[0].event.i).toBe(0);
    expect(rows.at(-1)?.event.i).toBe(49_999);
    expect(db.getAllTaskEvents(id, 3).map(row => row.event.i)).toEqual([49997, 49998, 49999]);
    expect(db.followUpBoundary(id, 2)).toBe(boundary);
  });

  it("atomically consumes only pending steering and preserves the queue on write failure", () => {
    const id = "steer";
    db.createTask({ id, prompt: "first", workspacePath: tempRoot });
    const item = db.enqueueFollowUp(id, { prompt: "update", attachmentIds: [] });
    db.db.exec("CREATE TEMP TRIGGER fail_steer BEFORE INSERT ON task_transcript BEGIN SELECT RAISE(ABORT, 'offline'); END");
    try {
      expect(() => db.consumeSteering(id, 1, [item.id])).toThrow("offline");
      expect(db.listQueuedFollowUps(id)).toHaveLength(1);
    } finally {
      db.db.exec("DROP TRIGGER fail_steer");
    }
    db.updateQueuedFollowUp(id, item.id, "revised");
    expect(db.consumeSteering(id, 1, [item.id, item.id])).toEqual([{ followUpId: item.id, prompt: "revised" }]);
    expect(db.listTaskTranscript(id).map(row => row.content)).toEqual(["revised"]);
    expect(db.listQueuedFollowUps(id)).toEqual([]);
  });

  it("合并追问只在全部来源都是同一桌面账号时保留本机权限来源", () => {
    const id = "queue_trust";
    db.createTask({ id, prompt: "fixture", workspacePath: tempRoot });
    const local = { desktopOwner: "alice", guidanceOwner: "alice" };
    for (const context of [undefined, { disableDocumentOutput: true },
      { guidanceOwner: "alice", botPrompt: "Bot" }, { guidanceOwner: "bob", desktopOwner: "bob" }, local]) {
      db.enqueueFollowUp(id, { prompt: "first", context, attachmentIds: [] });
      db.enqueueFollowUp(id, { prompt: "last", context: local, attachmentIds: [] });
      const merged = db.collapseQueuedFollowUps(id);
      expect(merged?.context?.desktopOwner).toBe(context === local ? "alice" : undefined);
      db.clearQueuedFollowUps(id);
    }
  });

  it("最近对话取文字记录，不被工具摘要、改名、状态或归档时间改写", () => {
    const taskId = "task_recency";
    db.createTask({ id: taskId, prompt: "原始需求", workspacePath: tempRoot, status: "running" });
    const createdAt = db.getTask(taskId)!.createdAt;
    expect(db.getTask(taskId)?.lastConversationAt).toBe(createdAt);
    const append = db.db.prepare("INSERT INTO task_transcript (task_id, round, role, content, created_at) VALUES (?, 1, 'assistant', ?, ?)");
    append.run(taskId, "已回复", createdAt + 100);
    append.run(taskId, "", createdAt + 500);
    db.renameTask(taskId, "新标题");
    db.updateTaskStatus(taskId, "completed");
    db.setTaskArchived(taskId, true);
    expect(db.getTask(taskId)?.lastConversationAt).toBe(createdAt + 100);
    expect(db.listArchivedTasks()).toContainEqual(expect.objectContaining({ id: taskId, lastConversationAt: createdAt + 100 }));
  });

  it("撤回范围同时覆盖排队原文、后续轮次、附件和检查点，失败回滚且保留执行凭据", () => {
    const id = "recall-range";
    const execution = { prompt: "keep", attachmentIds: [] };
    db.createTask({ id, prompt: "keep", workspacePath: tempRoot, execution });
    db.updateTaskStatus(id, "completed");
    db.appendTaskEvent(id, { type: "task.finished", round: 1, finalAnswer: "keep" });
    db.appendTaskEvent(id, { type: "task.follow_up_queued", followUpId: 77, prompt: "secret-queued" });
    for (const round of [2, 3]) {
      const prompt = "secret-" + round;
      db.queueTaskFollowUp(id, round - 1, { prompt, attachmentIds: ["secret-file"] });
      db.appendTaskEvent(id, { type: "task.follow_up", round, prompt, followUpId: round === 2 ? 77 : undefined });
      db.appendTaskTranscript({ taskId: id, round, role: "user", content: prompt });
      db.saveTaskVision({ taskId: id, round, summary: "secret-image", attachmentIds: ["secret-file"] });
      db.appendTaskEvent(id, { type: "task.finished", round, finalAnswer: "secret-answer" });
      db.updateTaskStatus(id, "completed");
    }
    db.db.prepare(`INSERT INTO task_attempts(id,task_id,round,status,operation_id,updated_at)
      VALUES ('audit',?,3,'completed','git-proof',1)`).run(id);
    db.db.prepare(`INSERT INTO task_checkpoints(task_id,round,attempt_id,scope,updated_at)
      VALUES (?,3,'audit','local',1)`).run(id);
    const boundary = db.followUpBoundary(id, 2)!;
    const last = db.getTaskRound(id, 3)!;
    db.db.exec(`CREATE TEMP TRIGGER recall_failure BEFORE INSERT ON task_events
      WHEN json_extract(NEW.event_json,'$.type')='task.round_recalled' BEGIN SELECT RAISE(ABORT,'no disk'); END`);
    try {
      expect(() => db.recallTaskTurn(id, 2, 3, boundary, last)).toThrow("no disk");
      expect(db.listTaskTranscript(id)).toHaveLength(2);
      expect(db.followUpBoundary(id, 2)).toBe(boundary);
    } finally {
      db.db.exec("DROP TRIGGER recall_failure");
    }
    const { seq } = db.recallTaskTurn(id, 2, 3, boundary, last);
    expect(db.taskRewrittenSince(id, boundary)).toBe(true);
    expect(db.taskRewrittenSince(id, seq)).toBe(false);
    expect(db.getAllTaskEvents(id).map(r => r.event.type)).toEqual(["task.finished", "task.round_recalled"]);
    expect(db.listTaskVision(id)).toEqual([]);
    expect(db.listTaskTranscript(id)).toEqual([]);
    expect(db.followUpBoundary(id, 2)).toBeUndefined();
    expect(JSON.stringify(db.listTaskRoundsForSync(id))).not.toContain("secret");
    expect(db.db.prepare("SELECT * FROM task_checkpoints WHERE task_id=?").get(id)).toBeUndefined();
    expect(db.db.prepare("SELECT operation_id FROM task_attempts WHERE task_id=?").get(id)).toEqual({ operation_id: "git-proof" });
    expect(db.db.prepare("SELECT count(*) n FROM task_events WHERE task_id=? AND recalled_at IS NOT NULL").get(id)).toEqual({ n: 5 });
  });

  it("覆盖指定轮次时删除该轮及之后的事件、对话记录与图片分析", () => {
    const taskId = "task_rewind";
    db.createTask({
      id: taskId, prompt: "原始需求", workspacePath: tempRoot, status: "running",
      execution: { prompt: "第一轮有效提示", rawPrompt: "原始需求", attachmentIds: [] }
    });
    db.appendTaskEvent(taskId, { type: "task.started" });
    db.appendTaskEvent(taskId, { type: "task.finished", status: "failed" });
    const boundary = db.appendTaskEvent(taskId, { type: "task.follow_up", round: 2, prompt: "继续" });
    db.appendTaskEvent(taskId, { type: "dag.node_update", round: 2, nodeId: "r2_step_1", status: "failed" });
    db.appendTaskEvent(taskId, { type: "task.finished", status: "failed" });

    db.appendTaskTranscript({ taskId, round: 1, role: "user", content: "原始需求" });
    db.appendTaskTranscript({ taskId, round: 1, role: "assistant", content: "第一轮结果" });
    db.appendTaskTranscript({ taskId, round: 2, role: "user", content: "继续" });
    db.appendTaskTranscript({ taskId, round: 2, role: "assistant", content: "失败结果", status: "failed" });

    db.saveTaskVision({ taskId, round: 1, summary: "图一：登录页", attachmentIds: ["att_1"] });
    db.saveTaskVision({ taskId, round: 2, summary: "图二：报错截图", attachmentIds: ["att_2"] });

    db.updateTaskStatus(taskId, "failed");
    db.rewindTask(taskId, 2, boundary, {
      prompt: "第二轮新提示", rawPrompt: "请按新图重做", turnIntent: "resume_edit", attachmentIds: ["att_2"]
    });

    expect(db.getTask(taskId)?.round).toBe(2);
    expect(db.getTask(taskId)?.status).toBe("queued");
    expect(db.getTaskRound(taskId, 2)).toMatchObject({ rawPrompt: "请按新图重做", attachmentIds: ["att_2"] });
    expect(db.getTaskRound(taskId, 3)).toBeUndefined();
    expect(db.getAllTaskEvents(taskId).map((row) => row.event.type)).toEqual(["task.started", "task.finished"]);
    expect(db.listTaskTranscript(taskId).map((entry) => `${entry.round}:${entry.role}`)).toEqual(["1:user", "1:assistant"]);
    expect(db.listTaskVision(taskId)).toEqual([{ round: 1, summary: "图一：登录页", attachmentIds: ["att_1"] }]);
  });

  it("编辑已消费的排队追问会清除提前出现的排队原文，同时保留工作树凭据和手动标题", () => {
    const id = "edit-queued";
    const execution = { prompt: "first", attachmentIds: [] };
    db.createTask({ id, prompt: "first", title: "custom", workspacePath: tempRoot, execution });
    db.updateTaskStatus(id, "completed");
    db.appendTaskEvent(id, { type: "task.follow_up_queued", followUpId: 85, prompt: "obsolete" });
    db.appendTaskEvent(id, { type: "task.finished", status: "completed" });
    db.queueTaskFollowUp(id, 1, { ...execution, prompt: "obsolete" });
    const boundary = db.appendTaskEvent(id, { type: "task.follow_up", round: 2, prompt: "obsolete", followUpId: 85 });
    db.appendTaskEvent(id, { type: "worktree.committed", branch: "keep" });
    db.updateTaskStatus(id, "completed");
    db.editTaskTurn(id, 2, boundary, { ...execution, prompt: "replacement" });
    const rows = db.getAllTaskEvents(id);
    expect(JSON.stringify(rows)).not.toContain("obsolete");
    expect(rows.map(row => row.event.type)).toEqual(["task.finished", "worktree.committed", "task.follow_up", "task.turn_edited"]);
    db.updateTaskStatus(id, "completed");
    db.editTaskTurn(id, 1, 0, { ...execution, prompt: "new title", attachmentIds: ["file"] });
    expect(db.getTask(id)).toMatchObject({ title: "custom", prompt: "new title", attachmentIdsJson: '["file"]' });
  });

  it("编辑第 1 轮时清空全部事件并同步更新任务原文", () => {
    const taskId = "task_rewind_first";
    db.createTask({
      id: taskId, prompt: "旧首轮需求", workspacePath: tempRoot, status: "running",
      execution: { prompt: "旧首轮提示", rawPrompt: "旧首轮需求", attachmentIds: [] }
    });
    db.appendTaskEvent(taskId, { type: "task.started" });
    db.appendTaskEvent(taskId, { type: "dag.plan_created", plan: { goalSummary: "旧计划", nodes: [] } });
    db.updateTaskStatus(taskId, "failed");
    db.rewindTask(taskId, 1, 0, {
      prompt: "新的首轮提示", rawPrompt: "新的首轮需求", turnIntent: "default", attachmentIds: []
    }, "新的首轮需求");
    expect(db.getTask(taskId)?.prompt).toBe("新的首轮需求");
    expect(db.getAllTaskEvents(taskId)).toEqual([]);
    expect(db.getTaskRound(taskId, 1)).toMatchObject({ rawPrompt: "新的首轮需求" });
  });

  it("编辑记录与新指令原子落盘，旧设备可以按原游标收到覆盖通知", () => {
    const taskId = "rewind_rollback";
    db.createTask({ id: taskId, prompt: "first", workspacePath: tempRoot });
    db.updateTaskStatus(taskId, "completed");
    const prior = db.appendTaskEvent(taskId, { type: "task.finished", status: "completed" });
    const edit = () => db.editTaskTurn(taskId, 1, 0, {prompt:"new", rawPrompt:"new", attachmentIds:[]});
    db.db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON task_events WHEN json_extract(NEW.event_json,'$.type')='task.turn_edited' BEGIN SELECT RAISE(ABORT,'edit failed'); END");
    try { expect(edit).toThrow("edit failed"); } finally { db.db.exec("DROP TRIGGER fault"); }
    expect(db.getTask(taskId)).toMatchObject({prompt:"first", status:"completed"});
    expect(db.listTaskTranscript(taskId)).toHaveLength(0);
    expect(db.getAllTaskEvents(taskId).map(r => r.seq)).toEqual([prior]);
    const result = edit();
    expect(db.getTask(taskId)).toMatchObject({prompt:"new", status:"queued"});
    expect(db.listTaskTranscript(taskId).map(r => r.content)).toEqual(["new"]);
    const records = db.getTaskEventWindow({taskId,sinceSeq:prior}).events;
    expect(records.map(r => r.event.type)).toEqual(["task.turn_edited"]);
    expect(records[0].seq).toBe(result[0].seq);
  });

  it("同一轮的图片分析重跑时覆盖旧值，不产生重复记录", () => {
    const taskId = "task_vision_upsert";
    db.createTask({
      id: taskId, prompt: "看图改 UI", workspacePath: tempRoot, status: "running",
      execution: { prompt: "看图改 UI", rawPrompt: "看图改 UI", attachmentIds: ["att_1"] }
    });
    db.saveTaskVision({ taskId, round: 1, summary: "旧摘要", attachmentIds: ["att_1"] });
    db.saveTaskVision({ taskId, round: 1, summary: "新摘要", attachmentIds: ["att_1", "att_2"] });
    expect(db.listTaskVision(taskId)).toEqual([
      { round: 1, summary: "新摘要", attachmentIds: ["att_1", "att_2"] }
    ]);
  });
});
