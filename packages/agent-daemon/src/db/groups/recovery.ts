import type Database from "better-sqlite3";
import type { createDagRepository } from "../tasks/dag.js";
import type { createBoardRepository } from "./board.js";

export function createBoardRecoveryRepository(
  db: Database.Database,
  dag: Pick<ReturnType<typeof createDagRepository>, "getLatestTaskOutput">,
  board: Pick<ReturnType<typeof createBoardRepository>, "finishGroupBoardTask" | "resolveGroupBoardDependencies">
) {
  /** Reconcile durable claims after startup recovery; never relaunch orphaned work. */
  function recoverGroupBoardClaims(groupId: string) {
    return db.transaction(() => {
      const rows = db.prepare(`SELECT b.id, t.status, b.task_id AS taskId, b.output, b.error
        FROM group_board_tasks b LEFT JOIN tasks t ON t.id=b.task_id AND t.group_id=b.group_id AND t.bot_id=b.claimed_by_bot_id
        WHERE b.group_id=? AND b.status IN ('claimed','submitted')
          AND (t.id IS NULL OR t.status IN ('interrupted','failed','cancelled','completed'))`).all(groupId) as
          { id: string; status: string | null; taskId: string; output: string | null; error: string | null }[];
      const changed = rows.flatMap(row => {
        const output = row.status === "completed" && !row.error ? row.output || dag.getLatestTaskOutput(row.taskId)?.slice(-6000) : null;
        const ok = Boolean(output?.trim());
        const item = board.finishGroupBoardTask(row.id, ok ? "completed" : "failed",
          ok ? output : null,
          ok ? null : "执行中断或未成功，未启动后续任务。");
        return item ? [item] : [];
      });
      return [...changed, ...board.resolveGroupBoardDependencies(groupId)];
    })();
  }

  return { recoverGroupBoardClaims };
}
