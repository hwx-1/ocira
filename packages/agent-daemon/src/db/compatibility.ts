import type { MemoryStore } from "../memory/storage/store.js";
import type { Repositories } from "./repositories.js";

// The original flat API remains available to callers that have not switched to a named repository.
type Intersection<T> = (T extends unknown ? (value: T) => void : never) extends (value: infer I) => void ? I : never;
type Stores = Omit<Repositories, "memory">;
export type DatabaseMethods = Intersection<Stores[keyof Stores]> & ReturnType<typeof memoryMethods>;

function memoryMethods(memory: MemoryStore) {
  return {
    getMemory: memory.getMemory.bind(memory),
    addMemory: memory.addMemory.bind(memory),
    attachProjectMemoryProvenance: memory.attachProjectMemoryProvenance.bind(memory),
    addAutomaticMemories: memory.addAutomaticMemories.bind(memory),
    updateMemory: memory.updateMemory.bind(memory),
    deleteMemory: memory.deleteMemory.bind(memory),
    deleteMemoriesByBot: memory.deleteMemoriesByBot.bind(memory),
    projectMemoryHasReviewedClaim: memory.projectMemoryHasReviewedClaim.bind(memory),
    projectMemoryConflicts: memory.projectMemoryConflicts.bind(memory),
    memoryEvidenceOwners: memory.memoryEvidenceOwners.bind(memory),
    listMemories: memory.listMemories.bind(memory),
    memoryContextCandidates: memory.memoryContextCandidates.bind(memory),
  };
}

export function attachDatabaseMethods(target: object, repositories: Repositories) {
  const { memory, ...stores } = repositories;
  // Preserve the non-enumerable method surface of the original class. Fail fast on
  // a name collision instead of silently dispatching to the last repository.
  for (const store of [...Object.values(stores), memoryMethods(memory)]) {
    for (const [name, value] of Object.entries(store)) {
      if (name in target) throw new Error(`Duplicate database method: ${name}`);
      Object.defineProperty(target, name, { value, writable: true, configurable: true });
    }
  }
}
