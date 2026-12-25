import type { ContextMessage, LedgerEntry } from "./types.js";
import { projectionOf } from "./message-provenance.js";

export function buildDeterministicFallbackSummary(older: ContextMessage[], ledger: LedgerEntry[], maxChars: number): string {
  const highlights: string[] = [];
  for (const message of older) {
    if (message.role === "assistant") {
      const body = typeof message.content === "string"
        ? message.content.trim()
        : Array.isArray(message.content)
          ? (message.content as Array<Record<string, unknown>>)
              .filter((p) => p.type === "text" && typeof p.text === "string")
              .map((p) => String(p.text).trim())
              .filter(Boolean)
              .join("\n")
          : "";
      if (body) highlights.push(`- 助手进展：${body.slice(0, 260)}`);
    } else if (message.role === "user" && typeof message.content === "string" && !projectionOf(message)) {
      const body = message.content.trim();
      if (body) highlights.push(`- 用户补充：${body.slice(0, 200)}`);
    }
  }
  const toolStats = ledger.length > 0
    ? `已执行 ${ledger.length} 次工具调用（详见 ledger），请勿重放已完成的有副作用操作。`
    : "此前步骤无工具调用。";
  const combined = [`[确定性压缩回退] ${toolStats}`, ...highlights.slice(-8)].join("\n");
  return combined.slice(0, Math.max(200, maxChars));
}
