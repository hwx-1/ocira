import type { z } from "zod";

/** Only side-effect-free, schema-bound SDK generation opts in. The contract
 * controls what may be reported. No user/model text is sent as feedback. */
export interface StructuredContract {
  name: string;
  description: string;
  label: string;
  fields: readonly string[];
  correction: string;
}

type InvalidResponse = {
  name: "AI_NoObjectGeneratedError";
  text?: string;
  finishReason?: string;
  usage?: { promptTokens: number; completionTokens: number };
};

export function invalidResponse(error: unknown): error is InvalidResponse {
  return !!error && typeof error === "object" && "name" in error && error.name === "AI_NoObjectGeneratedError";
}

export class InvalidStructure extends Error {
  constructor(readonly detail: string, contract: StructuredContract) {
    super(`${contract.label}未通过结构校验（${detail}）。尚未执行任何步骤。`);
    this.name = "InvalidStructure";
  }
}

/** Build diagnostics from local schema paths, never an upstream error message
 * (which may contain the entire model response or provider credentials). */
export function structureIssue<T>(contract: StructuredContract, schema: z.ZodType<T>, raw?: string): InvalidStructure {
  let value: unknown;
  try { value = JSON.parse(raw ?? ""); }
  catch { return new InvalidStructure(raw ? "JSON 不完整" : "缺少结构化输出", contract); }
  const parsed = schema.safeParse(value);
  if (parsed.success) return new InvalidStructure("未按指定格式提交", contract);
  const reasons = parsed.error.issues.slice(0, 5).map(issue => {
    const path = issue.path.slice(0, 5).map(k =>
      typeof k === "number" ? `[${k}]` : contract.fields.includes(k) ? k : "?").join(".").replace(/\.\[/g, "[");
    return (path || "根对象") + " " + issue.code;
  });
  return new InvalidStructure(Array.from(new Set(reasons)).join("、") || "字段无效", contract);
}
