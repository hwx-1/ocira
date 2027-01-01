import { expandExpertCapabilities } from "@myagent/protocol-sdk";
import { classifyToolReceipt } from "../dependency-handoff.js";
import { SELECT_TOOL_PROFILE } from "../tool-profile.js";

const READ_ONLY_TOOLS = new Set<string>([
  ...expandExpertCapabilities(["read", "git"]),
  "browser.fetch",
  "browser.search",
  "fs.listDir",
  "plan.update",
  "history.readRound",
  "agent.readHandoff",
  "workflow.readHandoff",
  "attachment.read",
  SELECT_TOOL_PROFILE,
  "user.ask",
  "memory.search",
  "memory_search",
  "skill_host_read",
  "skill_host_readResource"
]);
export const isReadOnlyTool = (name: string) => {
  const normalized = name.replaceAll("_", ".");
  return READ_ONLY_TOOLS.has(name) || READ_ONLY_TOOLS.has(normalized);
};

export function captureObservedReceipt(toolName: string, target: string | undefined, result: unknown, validationJobs: Map<string, string>) {
  const normalizedTool = toolName.replaceAll("_", ".");
  const obj = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
  if (normalizedTool === "pty.execCommand" && obj?.status === "running" &&
    typeof obj.jobId === "string" && target) validationJobs.set(obj.jobId, target);
  return classifyToolReceipt(toolName, target, result,
    target && (normalizedTool === "job.status" || normalizedTool === "job.output") ? validationJobs.get(target) : undefined);
}
