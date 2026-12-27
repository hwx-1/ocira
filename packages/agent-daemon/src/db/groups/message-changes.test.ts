import { afterAll, expect, it } from "vitest";
import { daemonDb as db } from "../sqlite.js";
import { publicGroupSource, recentGroupDialogue } from "../../system/group-handoff.js";

afterAll(() => db.close());

function discussion(groupId: string) {
  db.createGroup({ id: groupId, name: groupId, projectPath: "/project", isolation: "local" });
  const row = { groupId, kind: "text" as const, taskId: null };
  const { id: messageId } = db.appendGroupMessage({ ...row, authorId: "owner", sender: "user", botId: null,
    content: "old", meta: { mode: "chat", intent: "discussion", editState: "discussion", revision: 1 } });
  for (const botId of ["first", "second"]) db.appendGroupMessage({ ...row, sender: "bot", botId,
    content: "answer", meta: { mode: "chat", replyToId: messageId } });
  return { groupId, messageId, revision: 1, action: "recall" as const };
}

it("keeps authors private and checks the original account, group and message", () => {
  const target = discussion("ownership");
  const rows = db.getGroupMessages(target.groupId, 50, { owner: "other" });
  expect(rows[0].meta?.editState).toBe("readonly");
  expect(JSON.stringify(rows)).not.toContain('"owner"');
  expect(() => db.changeGroupMessage(target, "other")).toThrow("本人");
  expect(() => db.changeGroupMessage({ ...target, groupId: "elsewhere" }, "owner")).toThrow("本人");
  expect(db.getGroupMessages(target.groupId, 50, { owner: "owner" })[0].meta?.editState).toBe("discussion");
});

it("rolls back the source and all replies together and excludes recalled text from future context", () => {
  const target = discussion("rollback");
  db.db.exec(`CREATE TEMP TRIGGER abort_group_change BEFORE UPDATE ON group_messages
    WHEN OLD.bot_id='second' BEGIN SELECT RAISE(ABORT,'write failed'); END`);
  try {
    expect(() => db.changeGroupMessage(target, "owner")).toThrow("write failed");
    expect(recentGroupDialogue(target.groupId).messages.map(m => m.content)).toEqual(["old", "answer", "answer"]);
  } finally {
    db.db.exec("DROP TRIGGER abort_group_change");
  }
  expect(db.changeGroupMessage(target, "owner")).toHaveLength(3);
  expect(publicGroupSource(target.groupId, target.messageId)).toBeUndefined();
  expect(recentGroupDialogue(target.groupId).messages).toEqual([]);
});

it("blocks rewriting a thread if any Bot answer has already become a handoff or a plan", () => {
  const target = discussion("handoff");
  const source = db.getGroupMessages(target.groupId).at(-1)!.id;
  db.db.prepare("INSERT INTO group_handoffs(group_id,revision,entries) VALUES (?,1,?)")
    .run(target.groupId, JSON.stringify([{ sourceMessageId: source }]));
  expect(() => db.changeGroupMessage(target, "owner")).toThrow("交接");
  const plan = discussion("plan");
  db.db.prepare("INSERT INTO group_plans(source_id,group_id,coordinator_id,state,created_at) VALUES (?,?,?,'executing',1)")
    .run(plan.messageId, plan.groupId, "bot");
  expect(() => db.changeGroupMessage(plan, "owner")).toThrow("派发");
});
