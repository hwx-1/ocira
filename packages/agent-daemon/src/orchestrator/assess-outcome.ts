import { TaskInputSchema, type TaskInput, type TaskCheckReceipt } from "@myagent/protocol-sdk";
import type { TaskOutcome } from "../system/task-outcomes.js";

interface Facts {
  status: TaskOutcome;
  round: number;
  cli?: boolean;
  reviewed?: boolean;
  input?: TaskInput;
  error?: string;
  reportError?: string | null;
  checks?: TaskCheckReceipt[];
  unverifiable?: boolean;
}

export interface AssessedOutcome {
  status: TaskOutcome;
  error?: string;
  input?: TaskInput;
  evidence?: "executor" | "user_review";
  unverifiable?: boolean;
  checks?: TaskCheckReceipt[];
}

/** The agent proposes an outcome. Only a genuine question can pause, only a verified finish can deliver. */
export function assessOutcome(facts: Facts): AssessedOutcome {
  const { status, round, checks, error, unverifiable } = facts;
  if (status === "waiting_input") {
    const input = TaskInputSchema.safeParse(facts.input);
    if (!input.success || input.data.round !== round) {
      return { status: "failed", unverifiable: true, error: "未收到本轮可回答的问题，请核对执行记录。" };
    }
    return { status, input: input.data };
  }
  if (status !== "completed") return { status, error, unverifiable, checks };
  if (facts.reportError) return { status: "failed", error: facts.reportError, checks };
  if (unverifiable || (facts.cli && !facts.reviewed)) {
    return { status: "failed", unverifiable: true, error: error || "缺少本轮验收凭据，草稿已保留。" };
  }
  const problem = checks?.find(check => check.status !== "passed");
  if (problem) {
    const reason = problem.status === "stale" ? "检查时的文件与交付版本不一致，请重新检查" :
      problem.status === "failed" ? "检查失败，请查看执行记录" :
      problem.status === "pending" ? "检查尚未结束" : "无法核对检查结果";
    return { status: "failed", checks, error: reason + "，未自动提交。", unverifiable: true };
  }
  return { status, evidence: facts.reviewed ? "user_review" : "executor", checks };
}
