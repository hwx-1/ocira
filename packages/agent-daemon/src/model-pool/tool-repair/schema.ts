import { zodToJsonSchema } from "zod-to-json-schema";

export type ZodLikeSchema = {
  safeParse?: (value: unknown) => { success: boolean; data?: unknown };
};

export type JsonSchemaLike = {
  properties?: Record<string, JsonSchemaLike>;
  required?: string[];
  type?: string | string[];
  items?: JsonSchemaLike;
  enum?: unknown[];
  $ref?: string;
  definitions?: Record<string, JsonSchemaLike>;
  anyOf?: JsonSchemaLike[];
  oneOf?: JsonSchemaLike[];
};

export function resolveSchemaNode(schema: JsonSchemaLike | undefined, root?: JsonSchemaLike): JsonSchemaLike | undefined {
  if (!schema) return undefined;
  if (schema.$ref && root?.definitions) {
    const refName = schema.$ref.replace(/^#\/definitions\//, "");
    const target = root.definitions[refName];
    if (target) return resolveSchemaNode(target, root);
  }
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants && variants.length > 0 && !schema.type && !schema.properties && !schema.items) {
    const nonNull = variants.find((entry) => entry.type !== "null");
    if (nonNull) return resolveSchemaNode(nonNull, root);
  }
  return schema;
}

export function primaryType(schema: JsonSchemaLike | undefined, root?: JsonSchemaLike): string | undefined {
  const resolved = resolveSchemaNode(schema, root);
  if (!resolved) return undefined;
  const type = resolved.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return type.find((entry) => entry !== "null");
  if (resolved.properties) return "object";
  if (resolved.items) return "array";
  return undefined;
}

/** 值是否可能是该字段的合法取值（只做粗粒度类型判断，用来避免把 filePath 误填进 newContent）。 */
export function valueFitsSchemaType(value: unknown, schema: JsonSchemaLike | undefined, root?: JsonSchemaLike): boolean {
  const resolved = resolveSchemaNode(schema, root);
  const type = primaryType(resolved, root);
  if (!type) return true;
  if (value === null) return true;
  if (type === "string") return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
  if (type === "number" || type === "integer") return typeof value === "number" || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));
  if (type === "boolean") return typeof value === "boolean" || value === "true" || value === "false";
  if (type === "array") {
    if (Array.isArray(value)) return true;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) return true;
    }
    return valueFitsSchemaType(value, resolved?.items, root);
  }
  if (type === "object") return (typeof value === "object" && value !== null && !Array.isArray(value)) || typeof value === "string";
  return true;
}

export function readJsonSchema(parameters: unknown): JsonSchemaLike | undefined {
  const schema = parameters as ZodLikeSchema & JsonSchemaLike;
  if (!schema || typeof schema !== "object") return undefined;
  // 已直接传 JSON Schema 的情况
  if (schema.properties && typeof schema.properties === "object") return schema;
  try {
    // zod → JSON Schema，只用来拿字段名 / 必填项 / 粗粒度类型
    return zodToJsonSchema(parameters as never) as JsonSchemaLike;
  } catch {
    return undefined;
  }
}

export function formatSchemaType(schema: JsonSchemaLike | undefined, root: JsonSchemaLike, depth = 0): string {
  const resolved = resolveSchemaNode(schema, root);
  const type = primaryType(resolved, root) ?? "any";
  if (type === "array" && resolved?.items && depth < 1) {
    const itemType = formatSchemaType(resolved.items, root, depth + 1);
    return `array<${itemType}>`;
  }
  if (type === "object" && resolved?.properties && depth < 2) {
    const req = new Set(resolved.required ?? []);
    const entries = Object.entries(resolved.properties).slice(0, 8).map(([key, prop]) => {
      const propType = primaryType(prop, root) ?? "any";
      return `${key}${req.has(key) ? "" : "?"}: ${propType}`;
    });
    if (entries.length > 0) return `{ ${entries.join(", ")} }`;
  }
  return type;
}

/** 工具参数结构的可读描述，作为纠错指令回灌给模型（包含嵌套数组/对象字段）。 */
export function describeToolArgsSchema(parameters: unknown): string {
  const jsonSchema = readJsonSchema(parameters);
  const properties = jsonSchema?.properties ?? {};
  const required = new Set(jsonSchema?.required ?? []);
  const lines = Object.entries(properties).map(([key, value]) => {
    const type = formatSchemaType(value, jsonSchema ?? {}, 0);
    return `- ${key}: ${type}（${required.has(key) ? "必填" : "可选"}）`;
  });
  return lines.length > 0 ? lines.join("\n") : "（该工具无参数）";
}
