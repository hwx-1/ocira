import type { ContextSource } from "../context/sources.js";

export interface TaskRecall {
  taskId: string;
  projectPath: string;
  query?: string;
  untrusted: boolean;
  audience: "private" | "project";
  botId?: string;
}

type ReadSources = (
  projectPath: string, botId: string | undefined, query: string | undefined, visibility: { projectOnly: boolean }
) => readonly ContextSource[];

/** Recheck consent for every claim. Public work is restricted before querying storage. */
export function createTaskRecall(canRead: (taskId: string) => boolean, read: ReadSources) {
  return (input: TaskRecall): readonly ContextSource[] => {
    if (input.untrusted || !canRead(input.taskId)) return [];
    const projectOnly = input.audience === "project";
    return read(input.projectPath, projectOnly ? undefined : input.botId, input.query, { projectOnly });
  };
}
