import type Database from "better-sqlite3";

export interface GroupRow {
  id: string;
  name: string;
  project_path: string;
  isolation: "local" | "worktree";
  group_soul?: string;
  coordinator_id?: string | null;
  created_at: number;
  updated_at: number;
}

export function createGroupsRepository(db: Database.Database) {
  function createGroup(row: { id: string; name: string; projectPath: string; isolation: "local" | "worktree" }) {
    const now = Date.now();
    db
      .prepare("INSERT INTO groups (id, name, project_path, isolation, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.name, row.projectPath, row.isolation, now, now);
  }

  function getGroup(id: string): GroupRow | undefined {
    return db.prepare("SELECT * FROM groups WHERE id = ?").get(id) as GroupRow | undefined;
  }

  function listGroups(): (GroupRow & { memberIds: string[] })[] {
    const rows = db.prepare("SELECT * FROM groups ORDER BY created_at ASC").all() as GroupRow[];
    return rows.map((g) => ({ ...g, memberIds: listGroupMembers(g.id) }));
  }

  function renameGroup(id: string, name: string): boolean {
    return db.prepare("UPDATE groups SET name = ?, updated_at = ? WHERE id = ?").run(name, Date.now(), id).changes > 0;
  }

  function updateGroupSoul(id: string, groupSoul: string): boolean {
    return db.prepare("UPDATE groups SET group_soul = ?, updated_at = ? WHERE id = ?").run(groupSoul, Date.now(), id).changes > 0;
  }

  function setGroupCoordinator(groupId: string, botId: string | null) {
    if (botId && !listGroupMembers(groupId).includes(botId)) throw new Error("总控必须是本群成员");
    db.prepare("UPDATE groups SET coordinator_id=?, updated_at=? WHERE id=?").run(botId, Date.now(), groupId);
  }

  function deleteGroup(id: string): boolean {
    return db.transaction(() => {
      db.prepare("DELETE FROM chat_messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE group_id = ?)").run(id);
      db.prepare("DELETE FROM chat_sessions WHERE group_id = ?").run(id);
      db.prepare("DELETE FROM decision_gates WHERE group_id = ?").run(id);
      db.prepare("DELETE FROM group_requests WHERE group_id = ?").run(id);
      db.prepare("DELETE FROM group_handoffs WHERE group_id = ?").run(id);
      db.prepare("DELETE FROM group_messages WHERE group_id = ?").run(id);
      db.prepare("DELETE FROM group_plans WHERE group_id = ?").run(id);
      db.prepare("DELETE FROM group_members WHERE group_id = ?").run(id);
      db.prepare("DELETE FROM group_board_tasks WHERE group_id = ?").run(id);
      return db.prepare("DELETE FROM groups WHERE id = ?").run(id).changes > 0;
    })();
  }

  function addGroupMember(groupId: string, botId: string): boolean {
    return (
      db
        .prepare(`INSERT INTO group_members (group_id, bot_id, added_at, membership_id)
          VALUES (?, ?, ?, lower(hex(randomblob(16)))) ON CONFLICT(group_id, bot_id) DO NOTHING`)
        .run(groupId, botId, Date.now()).changes > 0
    );
  }

  function groupMembership(groupId: string, botId: string) {
    return (db.prepare("SELECT membership_id FROM group_members WHERE group_id=? AND bot_id=?")
      .get(groupId, botId) as { membership_id: string } | undefined)?.membership_id;
  }

  /** A removed member cannot regain access to old work by re-joining under the same bot id. */
  function groupAttemptCurrent(taskId: string, attemptId: string) {
    return !!db.prepare(`SELECT 1 FROM task_attempts a
      JOIN tasks t ON a.task_id=t.id AND t.round=a.round
      JOIN group_members m ON m.group_id=t.group_id AND m.bot_id=t.bot_id AND m.membership_id=a.group_membership
      JOIN groups g ON g.id=m.group_id AND g.project_path=t.workspace_path
      JOIN bots b ON b.id=m.bot_id AND b.enabled=1
      WHERE a.id=? AND a.task_id=?`).get(attemptId, taskId);
  }

  function removeGroupMember(groupId: string, botId: string): boolean {
    return db.prepare("DELETE FROM group_members WHERE group_id = ? AND bot_id = ?").run(groupId, botId).changes > 0;
  }

  function listGroupMembers(groupId: string): string[] {
    return (db.prepare("SELECT bot_id FROM group_members WHERE group_id = ? ORDER BY added_at ASC, rowid ASC").all(groupId) as { bot_id: string }[]).map(
      (r) => r.bot_id
    );
  }

  return {
    createGroup, getGroup, listGroups, renameGroup, updateGroupSoul, deleteGroup, addGroupMember,
    removeGroupMember, listGroupMembers, groupMembership, groupAttemptCurrent, setGroupCoordinator
  };
}
