import { LEGACY_APPROVAL_LIMIT, MemoryTextSchema } from "@myagent/protocol-sdk";
import { assertNoSecretInMemory } from "./privacy.js";

export class LegacyApprovalError extends Error {
  constructor(readonly reasonClass: "too_long" | "incomplete" | "stale") {
    super(reasonClass === "stale" ? "候选或来源已变化，请刷新后重新核对"
      : "旧版仅支持完整原文且最多 500 个字符。请使用新版客户端审核，本次没有保存。");
  }
}

/** Called after authorization, inside the same transaction that consumes the
 * candidate. Leave the original and revision untouched on every rejection. */
export function reviewedText(original: string, input: string, legacy: boolean): string {
  if (legacy) {
    if (original.length > LEGACY_APPROVAL_LIMIT || input.length > LEGACY_APPROVAL_LIMIT) throw new LegacyApprovalError("too_long");
    if (original !== input) throw new LegacyApprovalError("incomplete");
  }
  const content = MemoryTextSchema.parse(input);
  assertNoSecretInMemory(content);
  return content;
}
