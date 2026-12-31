/** Aggregate only. Task IDs, prompts, paths, commands and model output stay out of diagnostics. */
export type TaskIssueCode =
  | "verification" | "background" | "delivery" | "check" | "authorization"
  | "permission" | "environment" | "connection" | "model" | "restart" | "context" | "other";

export interface TaskReliabilityReport {
  limit: number;
  total: number;
  completed: number;
  failed: number;
  waiting: number;
  interrupted: number;
  cancelled: number;
  retried: number;
  recovered: number;
  issues: {
    code: TaskIssueCode;
    affected: number;
    retried: number;
    recovered: number;
    failed: number;
    waiting: number;
  }[];
}
