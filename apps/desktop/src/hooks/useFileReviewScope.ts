import { useLayoutEffect, type Dispatch, type SetStateAction } from "react";

export type FileReviewScope = { id: string; taskIds: ReadonlySet<string> };
export type SetFileReviewScope = Dispatch<SetStateAction<FileReviewScope | null>>;

/** The Files tab stays mounted across conversations. Publish only the visible thread's tasks. */
export function useFileReviewScope(publish: SetFileReviewScope | undefined, id: string | null, tasks: readonly string[]) {
  useLayoutEffect(() => () => publish?.(null), [publish]);
  useLayoutEffect(() => {
    if (!publish) return;
    if (!id) return publish(null);
    const taskIds = new Set(tasks);
    publish(previous => {
      if (previous?.id === id && previous.taskIds.size === taskIds.size &&
          tasks.every(taskId => previous.taskIds.has(taskId))) return previous;
      return { id, taskIds };
    });
  }, [publish, id, tasks]);
}
