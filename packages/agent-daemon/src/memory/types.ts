import type { ProjectMemoryProvenance } from "@myagent/protocol-sdk";

export type Scope = "global" | "project" | "bot";
export interface MemoryContextCandidate {
  id: string;
  scope: Scope;
  projectPath: string | null;
  botId: string | null;
  content: string;
  source: "manual" | "automatic";
  pinned: boolean;
  updatedAt: number;
  /** Query-local cosine similarity. Never serialized into prompts or memory records. */
  similarity?: number;
  provenance?: ProjectMemoryProvenance;
}
export interface MemoryContextVisibility {
  /** Group-visible replies must never ingest private global or Bot memory. */
  projectOnly?: boolean;
}
export interface MemoryContextOptions extends MemoryContextVisibility {
  projectPath?: string;
  botId?: string;
  query?: string;
}

export const SCOPES: readonly Scope[] = ["global", "project", "bot"];
export type RankedMemory = Record<Scope, MemoryContextCandidate[]> & { projectConflict?: true };
export const CONFLICT_NOTICE = JSON.stringify("相关项目记忆存在未解决的冲突，未采用争议结论；需依据当前项目重新核实。");
