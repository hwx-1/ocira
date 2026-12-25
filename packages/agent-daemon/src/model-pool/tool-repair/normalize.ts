import { type JsonSchemaLike, resolveSchemaNode, primaryType, valueFitsSchemaType } from "./schema.js";
import { stripJsonTrailingCommas, parseRawToolArgsObject } from "./parse.js";

/** 常见编码工具参数的安全同义词组（归一化后匹配，仍严格受歧义检测与真实 zod 校验约束）。 */
export const FIELD_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["filepath", "path", "file", "filename", "targetfile"],
  ["oldtext", "oldstring", "oldstr", "search", "find", "original", "originaltext"],
  ["newtext", "newstring", "newstr", "replace", "replacement", "replacementtext"],
  ["newcontent", "content", "filecontent", "body"],
  ["command", "cmd", "shellcommand", "script"],
  ["reason", "explanation", "description", "summary", "purpose"],
  ["replaceall", "all", "global"]
];

export const ALIAS_GROUP_BY_KEY = new Map<string, number>();

FIELD_ALIAS_GROUPS.forEach((group, index) => {
  for (const key of group) ALIAS_GROUP_BY_KEY.set(key, index);
});

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 0 = 不匹配；3 = 归一化后同名；2.5 = 明确同义字段组；2 = 名称互为子串（content → newContent 这类漂移）。 */
export function keyMatchScore(providedKey: string, targetKey: string): number {
  const provided = normalizeKey(providedKey);
  const target = normalizeKey(targetKey);
  if (!provided || !target) return 0;
  if (provided === target) return 3;
  const providedGroup = ALIAS_GROUP_BY_KEY.get(provided);
  if (providedGroup !== undefined && providedGroup === ALIAS_GROUP_BY_KEY.get(target)) return 2.5;
  if (provided.length >= 4 && target.length >= 4 && (target.includes(provided) || provided.includes(target))) return 2;
  return 0;
}

export function alignObjectToSchema(
  provided: Record<string, unknown>,
  schema: JsonSchemaLike,
  root: JsonSchemaLike,
  depth = 0
): Record<string, unknown> | undefined {
  if (depth > 4) return provided;
  const resolved = resolveSchemaNode(schema, root);
  const properties = resolved?.properties;
  if (!properties) return provided;
  const propertyKeys = Object.keys(properties);
  if (propertyKeys.length === 0) return provided;
  const required = new Set(resolved.required ?? []);

  const result: Record<string, unknown> = {};
  const used = new Set<string>();
  for (const key of Object.keys(provided)) {
    if (key in properties) {
      result[key] = provided[key];
      used.add(key);
    }
  }

  const missing = propertyKeys
    .filter((key) => !(key in result))
    .sort((a, b) => Number(required.has(b)) - Number(required.has(a)));

  // 一个模型提供的字段能等强匹配多个目标字段（例如 text → aText / bText）时是语义歧义：
  // 宁可整单放弃、把参数结构回灌给模型自己写，也不要把内容塞进猜出来的字段里。
  const unmatchedKeys = Object.keys(provided).filter((key) => !(key in properties));
  for (const key of unmatchedKeys) {
    let best = 0;
    let bestCount = 0;
    for (const target of missing) {
      const score = keyMatchScore(key, target);
      if (score > best) {
        best = score;
        bestCount = 1;
      } else if (score > 0 && score === best) {
        bestCount++;
      }
    }
    if (best > 0 && bestCount > 1) return undefined;
  }

  for (const target of missing) {
    const candidates = unmatchedKeys
      .filter((key) => !used.has(key) && valueFitsSchemaType(provided[key], properties[target], root))
      .map((key) => ({ key, score: keyMatchScore(key, target) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    if (candidates.length === 0) continue;
    // 同样高的匹配有多个 → 存在歧义，宁可交给模型自己改，也不猜
    if (candidates.length > 1 && candidates[0].score === candidates[1].score) continue;
    result[target] = provided[candidates[0].key];
    used.add(candidates[0].key);
  }

  const coerced: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    const next = coerceValue(value, properties[key], root, depth + 1);
    if (next === AMBIGUOUS_REPAIR) return undefined;
    coerced[key] = next;
  }
  return coerced;
}

export const AMBIGUOUS_REPAIR = Symbol("ambiguous-repair");

export function coerceValue(
  value: unknown,
  schema: JsonSchemaLike | undefined,
  root: JsonSchemaLike,
  depth = 0
): unknown {
  const resolved = resolveSchemaNode(schema, root);
  const type = primaryType(resolved, root);
  if (!type) return value;
  if (type === "string" && typeof value !== "string" && (typeof value === "number" || typeof value === "boolean")) {
    return String(value);
  }
  if ((type === "number" || type === "integer") && typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : value;
  }
  if (type === "boolean" && typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (lowered === "true") return true;
    if (lowered === "false") return false;
  }
  if (type === "array") {
    let itemsValue: unknown[] | undefined;
    if (Array.isArray(value)) {
      itemsValue = value;
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
          const parsed = JSON.parse(stripJsonTrailingCommas(trimmed));
          if (Array.isArray(parsed)) itemsValue = parsed;
        } catch {
          // 保持原值，交给外层校验处理
        }
      }
      if (!itemsValue && valueFitsSchemaType(value, resolved?.items, root)) {
        itemsValue = [value];
      }
    } else if (valueFitsSchemaType(value, resolved?.items, root)) {
      itemsValue = [value];
    }
    if (!itemsValue) return value;
    const out: unknown[] = [];
    for (const item of itemsValue) {
      const next = coerceValue(item, resolved?.items, root, depth + 1);
      if (next === AMBIGUOUS_REPAIR) return AMBIGUOUS_REPAIR;
      out.push(next);
    }
    return out;
  }
  if (type === "object") {
    let obj: Record<string, unknown> | undefined;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      obj = value as Record<string, unknown>;
    } else if (typeof value === "string") {
      obj = parseRawToolArgsObject(value);
    }
    if (!obj) return value;
    if (resolved?.properties) {
      const aligned = alignObjectToSchema(obj, resolved, root, depth);
      if (!aligned) return AMBIGUOUS_REPAIR;
      return aligned;
    }
    return obj;
  }
  return value;
}
