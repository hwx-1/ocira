import type { RuntimeDagNode } from "./contracts.js";

export function resolveDependency(nodeMap: ReadonlyMap<string, RuntimeDagNode>, id: string): RuntimeDagNode | undefined {
  const original = nodeMap.get(id);
  return original?.recoveredBy ? nodeMap.get(original.recoveredBy) ?? original : original;
}
