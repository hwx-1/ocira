import type Database from "better-sqlite3";

export function createAttachmentsRepository(db: Database.Database) {
  function createAttachment(row: {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    filePath: string;
    kind?: "image" | "document" | "artifact";
    workspacePath?: string | null;
    relativePath?: string | null;
  }) {
    db
      .prepare(
        "INSERT INTO attachments (id, name, mime_type, size, file_path, created_at, kind, workspace_path, relative_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        row.id,
        row.name,
        row.mimeType,
        row.size,
        row.filePath,
        Date.now(),
        row.kind ?? null,
        row.workspacePath ?? null,
        row.relativePath ?? null
      );
  }

  function getAttachment(id: string): {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    filePath: string;
    createdAt: number;
    kind?: "image" | "document" | "artifact" | null;
    workspacePath?: string | null;
    relativePath?: string | null;
  } | undefined {
    return db
      .prepare(
        "SELECT id, name, mime_type as mimeType, size, file_path as filePath, created_at as createdAt, kind, workspace_path as workspacePath, relative_path as relativePath FROM attachments WHERE id = ?"
      )
      .get(id) as
      | {
          id: string;
          name: string;
          mimeType: string;
          size: number;
          filePath: string;
          createdAt: number;
          kind?: "image" | "document" | "artifact" | null;
          workspacePath?: string | null;
          relativePath?: string | null;
        }
      | undefined;
  }

  function linkTaskArtifact(taskId: string, round: number, attachmentId: string) {
    db.prepare("INSERT INTO task_artifacts (task_id, round, attachment_id, created_at) VALUES (?, ?, ?, ?)")
      .run(taskId, round, attachmentId, Date.now());
  }

  function listTaskArtifacts(taskId: string): Array<{ id: string; round: number }> {
    return db.prepare("SELECT attachment_id AS id, round FROM task_artifacts WHERE task_id = ? ORDER BY created_at, rowid")
      .all(taskId) as Array<{ id: string; round: number }>;
  }

  function listTaskArtifactIds(taskId: string): string[] {
    return listTaskArtifacts(taskId).map(({ id }) => id);
  }

  return {
    createAttachment, getAttachment, linkTaskArtifact, listTaskArtifacts, listTaskArtifactIds
  };
}
