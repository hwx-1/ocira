import type { ContextSource } from "../context/sources.js";
import type { MemoryRecallTracking } from "../memory/pipeline/recall.js";
import { compileRetrieval, type RetrievalQuery } from "./hybrid.js";

type Sources = readonly ContextSource[];
export type ReadMemory = (
  project: string | undefined,
  bot: string | undefined,
  query: string,
  options: { projectOnly: boolean },
  tracking?: MemoryRecallTracking
) => Sources;

interface TurnRequest {
  audience: "private" | "project" | "external";
  projectPath?: string;
  botId?: string;
  query: string;
  tracking?: MemoryRecallTracking;
}
interface Readers {
  canReadMemory(): boolean;
  memory: ReadMemory;
  skills?(project: string, query: RetrievalQuery): Sources;
}

/** One authorized retrieval per turn. The database owns indexed lookup. File and
 * catalog readers share a compiled query. No cache survives a turn or a claim. */
export function createTurnRetrieval(request: TurnRequest, readers: Readers) {
  const { audience, projectPath, query, tracking } = request;
  const privateTurn = audience === "private";
  const trusted = audience !== "external";
  const canRead = () => trusted && readers.canReadMemory();
  const assertActive = () => {
    if (!canRead()) throw new Error("记忆读取权限已变更，本次请求已停止。请重新发起任务。");
  };
  function protect(sources: Sources) {
    return sources.map(source => {
      if (source.kind !== "memory" && !(source.kind === "project-policy" && !source.origin)) return source;
      const check = source.assertActive;
      if (source.refresh) {
        const refresh = source.refresh;
        return { ...source, assertActive, refresh: () => canRead() ? refresh() : undefined };
      }
      return { ...source, assertActive: check ? () => { assertActive(); check(); } : assertActive };
    });
  }
  const memory = (privateTurn || projectPath) && canRead()
    ? protect(
      tracking
        ? readers.memory(projectPath, privateTurn ? request.botId : undefined, query, { projectOnly: !privateTurn }, tracking)
        : readers.memory(projectPath, privateTurn ? request.botId : undefined, query, { projectOnly: !privateTurn })
    )
    : [];
  let catalog: Sources | undefined;
  let search: RetrievalQuery | undefined;
  const compiled = () => search ??= compileRetrieval(query);

  return {
    projectPath, query, privateTurn, compiled,
    /** Plugin catalogs are optional. Planning and public tasks never enumerate them. */
    skills(): Sources {
      if (!privateTurn || !projectPath || !readers.skills) return [];
      return catalog ??= readers.skills(projectPath, compiled());
    },
    botOptions() {
      return {
        includeStructuredMemory: false, includeMemory: privateTurn && canRead(),
        projectMemoryOnly: !privateTurn, projectPath, search: compiled()
      };
    },
    /** Guidance is validated independently by the workspace. Role data must
     * travel with memory consent even if the structured lookup returned no rows. */
    assemble(guidance: Sources = [], role: Sources = []): ContextSource[] {
      const visible = privateTurn ? role : role.filter(source => source.kind === "bot-skill");
      return [...memory, ...guidance, ...protect(visible)];
    },
    /** Only pass this function to the worker. No Bot ID, catalog or parent history. */
    claim(instruction: string): Sources {
      if (!trusted || !projectPath) return [];
      return createTurnRetrieval({ audience: "project", projectPath, query: instruction },
        { canReadMemory: readers.canReadMemory, memory: readers.memory }).assemble();
    }
  };
}
