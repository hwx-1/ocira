import type Database from "better-sqlite3";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";

export interface GroupRow {
  id: string;
  name: string;
  project_path: string;
  project_paths_json?: string;
  isolation: "local" | "worktree";
  group_soul?: string;
  coordinator_id?: string | null;
  created_at: number;
  updated_at: number;
}

/** 规范化读取群关联项目列表：保证主项目始终位于首位并去重。 */
export function groupProjectPaths(row: Pick<GroupRow, "project_path" | "project_paths_json">): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };
  push(row.project_path);
  if (row.project_paths_json) {
    try {
      const parsed: unknown = JSON.parse(row.project_paths_json);
      if (Array.isArray(parsed)) {
        for (const item of parsed) push(item);
      }
    } catch {
      /* Fallback to primary project_path */
    }
  }
  return ordered;
}

export function createGroupsRepository(db: Database.Database) {
  function createGroup(row: {
    id: string;
    name: string;
    projectPath: string;
    projectPaths?: string[];
    isolation: "local" | "worktree";
  }) {
    const now = Date.now();
    const paths = groupProjectPaths({
      project_path: row.projectPath,
      project_paths_json: JSON.stringify(row.projectPaths ?? [row.projectPath])
    });
    db.transaction(() => {
      db
        .prepare("INSERT INTO groups (id, name, project_path, project_paths_json, isolation, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(row.id, row.name, paths[0] ?? row.projectPath, JSON.stringify(paths), row.isolation, now, now);
      db
        .prepare("INSERT OR IGNORE INTO group_threads (id, group_id, title, is_default, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)")
        .run(defaultGroupThreadId(row.id), row.id, "主对话", now, now);
    })();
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

  function updateGroupProjects(id: string, projectPath: string, projectPaths: string[]): boolean {
    const paths = groupProjectPaths({
      project_path: projectPath,
      project_paths_json: JSON.stringify(projectPaths)
    });
    return db
      .prepare("UPDATE groups SET project_path = ?, project_paths_json = ?, updated_at = ? WHERE id = ?")
      .run(paths[0] ?? projectPath, JSON.stringify(paths), Date.now(), id).changes > 0;
  }

  function updateGroupIsolation(id: string, isolation: "local" | "worktree"): boolean {
    return db
      .prepare("UPDATE groups SET isolation = ?, updated_at = ? WHERE id = ?")
      .run(isolation, Date.now(), id).changes > 0;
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
      db.prepare("DELETE FROM group_threads WHERE group_id = ?").run(id);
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
    createGroup, getGroup, listGroups, renameGroup, updateGroupProjects, updateGroupIsolation, updateGroupSoul, deleteGroup, addGroupMember,
    removeGroupMember, listGroupMembers, groupMembership, groupAttemptCurrent, setGroupCoordinator
  };
}
