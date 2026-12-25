/** 字符串感知的 JSON 尾逗号移除器：只移除 `}` / `]` 之前多余的逗号，绝不触碰字符串字面量内部。 */
export function stripJsonTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** 尽量安全解析工具参数 JSON（兼容 markdown 围栏、尾逗号、双重 JSON 字符串编码）。 */
export function parseRawToolArgsObject(rawArgs: unknown): Record<string, unknown> | undefined {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs !== "string") return undefined;
  const trimmed = rawArgs.trim();
  if (trimmed === "") return {};

  const tryParse = (input: string): unknown => {
    try {
      return JSON.parse(input);
    } catch {
      return undefined;
    }
  };

  let parsed = tryParse(trimmed);
  if (parsed === undefined) {
    const unfenced = trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    parsed = tryParse(unfenced) ?? tryParse(stripJsonTrailingCommas(unfenced));
  }
  // 某些模型会把参数对象双重序列化成 JSON 字符串："{\"filePath\":\"a.ts\"}"
  if (typeof parsed === "string") {
    const inner = parsed.trim();
    if (inner.startsWith("{") && inner.endsWith("}")) {
      parsed = tryParse(inner) ?? tryParse(stripJsonTrailingCommas(inner));
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}
