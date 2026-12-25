import type Database from "better-sqlite3";

export function createProjectsRepository(db: Database.Database) {
  function addProject(path: string, name: string) {
    db
      .prepare("INSERT INTO projects (path, name, created_at) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET name = excluded.name")
      .run(path, name, Date.now());
  }

  function removeProject(path: string): boolean {
    return db.prepare("DELETE FROM projects WHERE path = ?").run(path).changes > 0;
  }

  function listProjects(): { path: string; name: string; createdAt: number }[] {
    return db
      .prepare("SELECT path, name, created_at as createdAt FROM projects ORDER BY created_at ASC")
      .all() as { path: string; name: string; createdAt: number }[];
  }

  function getProject(projectPath: string): { path: string; name: string; createdAt: number } | undefined {
    return db.prepare("SELECT path, name, created_at AS createdAt FROM projects WHERE path = ?").get(projectPath) as
      { path: string; name: string; createdAt: number } | undefined;
  }

  return { addProject, removeProject, listProjects, getProject };
}
