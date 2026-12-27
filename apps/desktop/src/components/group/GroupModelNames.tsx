import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { TaskModelOption } from "@myagent/protocol-sdk";
import { taskModelName } from "../../lib/task-models";

const Names = createContext<ReadonlyMap<string, string>>(new Map());

/** Bot settings use logical IDs, while a reply may identify an endpoint. */
export function GroupModelNames({ models, children }: { models: TaskModelOption[] | null; children: ReactNode }) {
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const model of models ?? []) {
      map.set(model.id, taskModelName(model));
      if (model.logicalModelId) map.set(model.logicalModelId, model.displayName);
    }
    return map;
  }, [models]);
  return <Names.Provider value={names}>{children}</Names.Provider>;
}

export function useGroupModelName() {
  const names = useContext(Names);
  return (id: string) => names.get(id) ?? (/^(ep-)?(evose|platform)-[\da-f]{16,}$/i.test(id) ? "平台模型" : id);
}
