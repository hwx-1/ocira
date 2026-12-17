import { createHash } from "node:crypto";
import type { CoreTool } from "ai";
import type { RunTaskContract, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { z } from "zod";
import { isValidationCommand } from "./dependency-handoff.js";
import { scopeTools } from "../sandbox/write-scope.js";

export type ProtectedRun = Exclude<RunTaskContract, { kind: "interface" }>;
export const versionOf = (text: string) => createHash("sha256").update(text).digest("hex");

// This list identifies checks to *observe*, not permission to run them.
// The normal command approval, timeout and host-side ledger still apply.
const check = z.string().trim().min(1).max(256).refine(
  s => isValidationCommand(s) && /^[a-zA-Z0-9_./:@\-= +]+$/.test(s) && !/(?:^|\s)(?:--(?:fix|write|updateSnapshot)|-u)(?:$|\s)/.test(s),
  "请输入单条检查命令，例如 npm test 或 pnpm typecheck，不支持多条拼接"
);
const schemas = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("interface") }).strict(),
  z.object({
    kind: z.literal("candidate"),
    writePaths: z.array(z.string().min(1).max(512)).min(1).max(16),
    checks: z.array(check).min(1).max(8)
  }).strict(),
  z.object({ kind: z.literal("integration"), checks: z.array(check).max(16) }).strict()
]);

export function parseContract(raw: unknown): RunTaskContract {
  const result = schemas.safeParse(raw);
  if (!result.success) throw new Error("交付约定无效：" + result.error.issues[0].message);
  if ("checks" in result.data) result.data.checks = [...new Set(result.data.checks)];
  return result.data;
}

export function assertChecks(contract: ProtectedRun, receipts: readonly TaskCheckReceipt[] = []) {
  const required = new Set(contract.checks.map(versionOf));
  if (!required.size || receipts.length !== required.size || !receipts.every(check =>
    check.status === "passed" && check.exitCode === 0 && !!check.digest && required.delete(check.key))) {
    throw new Error("缺少当前候选版本的完整检查回执，未放行");
  }
}

export function runContractTools(catalog: Record<string, CoreTool>, root: string, contract: ProtectedRun) {
  const scope = contract.kind === "candidate" ? contract.writePaths : [];
  const tools = scopeTools(catalog, root, scope);
  for (const name of ["pty.execCommand", "pty_execCommand"]) {
    const entry = catalog[name];
    if (!entry?.execute) continue;
    const invoke = entry.execute;
    tools[name] = {
      ...entry,
      execute: async (args, ctx) => {
        if (typeof args.command !== "string" || !contract.checks.includes(args.command.trim()) || args.background) {
          return { error: "仅允许前台执行本次约定的检查命令" };
        }
        return invoke({ ...args, command: args.command.trim(), background: false }, ctx);
      }
    };
  }
  return tools;
}
