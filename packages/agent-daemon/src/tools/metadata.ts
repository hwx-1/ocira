export const SENSITIVE_KEYS = /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|private[-_]?key|cloud-session)/i;
const SECRET_VALUE = /\b(Bearer\s+[A-Za-z0-9._~+/=-]+|sk-[A-Za-z0-9_-]{8,}|[A-Fa-f0-9]{64})\b/g;

export function redactPluginText(input: string): string {
  return input
    .replace(SECRET_VALUE, "[REDACTED]")
    .replace(/((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*)[^\s,;"']+/gi, "$1[REDACTED]");
}

export function redactPluginMetadata(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[MaxDepth]";
  if (typeof value === "string") return redactPluginText(value).slice(0, 2000);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactPluginMetadata(item, depth + 1));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      result[key] = SENSITIVE_KEYS.test(key) ? "[REDACTED]" : redactPluginMetadata(child, depth + 1);
    }
    return result;
  }
  return value;
}
