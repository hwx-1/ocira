import { createHash } from "node:crypto";
import type { ThreadMemoryTarget } from "@myagent/protocol-sdk";
import type { DaemonDatabase } from "../../db/sqlite.js";

export const MIN_IDLE = 15 * 60_000;
export const MAX_AGE = 90 * 24 * 60 * 60_000;
export const MAX_THREADS = 24;
export const MAX_TURNS = 6;
export const PERIOD = 5 * 60_000;
export const CHECK = 30_000;
export const unavailable = () => new Error("来源或权限已变化，请刷新后再试");
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export type Scope = { owner: string; projectPath: string; born: number };
export type Project = Scope & { token: string; lastScan: number | null };
export type Turn = { turn: number; proof: string; completedAt: number };
export type Source = Scope & ThreadMemoryTarget & { turns: string; enabled: number; touched: number; nonce: string };
export type Review = { id: string; projectPath: string; content: string; sources: string; createdAt: number };
export type Host = {
  owner: () => string;
  enabled: () => boolean;
  canRead: (target: ThreadMemoryTarget, createdAt: number) => boolean;
  busy: () => boolean;
  notify: () => void;
  now?: () => number;
};
export const projectSelect = "SELECT owner, path AS projectPath, born, token, last_scan AS lastScan FROM memory_summary_projects";
export const sourceSelect = "SELECT owner, path AS projectPath, born, kind, id, turns, enabled, touched, nonce FROM memory_summary_sources";
export const reviewSelect = "SELECT id, path AS projectPath, content, sources, created_at AS createdAt FROM memory_summary_reviews";
export const args = (p: Scope) => [p.owner, p.projectPath, p.born] as const;
export const scope = "owner=? AND path=? AND born=?";

export type SummaryStore = Pick<DaemonDatabase, "db" | "memory" | "getTask" | "getChatSession" | "getProject" |
  "countQueuedFollowUps" | "addMemory" | "attachProjectMemoryProvenance" | "projectMemoryConflicts" |
  "projectMemoryHasReviewedClaim">;

export interface SummaryContext {
  storage: SummaryStore;
  host: Host;
  now: () => number;
  epoch: number;
}
