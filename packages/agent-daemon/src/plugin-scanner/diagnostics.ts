import {
  stablePluginHash,
  type PluginDiagnostic,
  type PluginDiagnosticSeverity
} from "@myagent/protocol-sdk/plugin-kernel";

export interface DiagnosticInput {
  code: string;
  message: string;
  severity?: PluginDiagnosticSeverity;
  path?: string;
  hint?: string;
  pluginId?: string;
}

export class ScanDiagnostics {
  private readonly items: PluginDiagnostic[] = [];
  private readonly seen = new Set<string>();

  constructor(
    private readonly at: () => number,
    private readonly onDiagnostic?: (diagnostic: PluginDiagnostic) => void
  ) {}

  report(input: DiagnosticInput): PluginDiagnostic {
    const path = input.path;
    const message = input.message.slice(0, 2000);
    const dedupeKey = `${input.pluginId ?? ""}|${input.code}|${path ?? ""}|${message}`;
    const id = `diag-${stablePluginHash(dedupeKey).slice(0, 16)}`;
    if (this.seen.has(id)) return this.items.find((item) => item.id === id)!;
    this.seen.add(id);

    const diagnostic: PluginDiagnostic = {
      id,
      code: input.code,
      severity: input.severity ?? "error",
      message,
      ...(path ? { path } : {}),
      ...(input.pluginId ? { pluginId: input.pluginId } : {}),
      ...(input.hint ? { hint: input.hint.slice(0, 2000) } : {}),
      at: this.at()
    };
    this.items.push(diagnostic);
    try {
      this.onDiagnostic?.(diagnostic);
    } catch {
      // 进度回调不能改变只读扫描结果。
    }
    return diagnostic;
  }

  all(): PluginDiagnostic[] {
    return [...this.items];
  }
}

export function safeParserSummary(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const candidate = error as { reason?: unknown; message?: unknown; line?: unknown; mark?: unknown };
    const reason = typeof candidate.reason === "string"
      ? candidate.reason
      : typeof candidate.message === "string"
        ? candidate.message.split("\n")[0]
        : "解析失败";
    const line = typeof candidate.line === "number"
      ? candidate.line + 1
      : typeof candidate.mark === "object" && candidate.mark !== null && "line" in candidate.mark
        ? Number((candidate.mark as { line?: unknown }).line) + 1
        : undefined;
    return `${reason.replace(/\s+/g, " ").slice(0, 240)}${line ? `（第 ${line} 行）` : ""}`;
  }
  return "解析失败";
}
