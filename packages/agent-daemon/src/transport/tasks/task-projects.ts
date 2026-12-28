import path from "node:path";

/** 只依赖项目仓储的两个方法，便于在不打开数据库的情况下测试登记逻辑。 */
export interface TaskProjectStore {
  listProjects(): { path: string }[];
  addProject(path: string, name: string): void;
}

/**
 * task.start / task.enqueue 共用的项目登记：把任务使用的主项目与附加目录登记为用户项目，
 * 仅在首次登记时广播 project.added（幂等，已存在的项目不重复登记、不重复广播）。
 */
export function registerTaskProjects(
  roots: string[],
  broadcast: (event: Record<string, unknown>) => void,
  store: TaskProjectStore
) {
  for (const root of roots) {
    if (store.listProjects().some((p) => p.path === root)) continue;
    const name = path.basename(root);
    store.addProject(root, name);
    broadcast({ type: "project.added", path: root, name });
  }
}
