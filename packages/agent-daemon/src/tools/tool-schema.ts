import { z } from "zod";

const isSchema = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Convert the supported JSON Schema subset without dropping nested fields or
 * converting integer parameters to unrestricted numbers. Unsupported constructs
 * such as references remain opaque and are validated by the tool server. */
export function jsonSchemaToZod(schema: Record<string, unknown> | undefined): z.ZodTypeAny {
  if (!schema || schema.type !== "object") return z.record(z.string(), z.unknown()).default({});
  let fields = 0;
  function convert(raw: unknown, depth: number): z.ZodTypeAny {
    if (!isSchema(raw)) return z.unknown();
    if (depth > 24 || ++fields > 2048) throw new Error("工具参数定义超出嵌套或字段上限");
    let result: z.ZodTypeAny;
    switch (raw.type) {
      case "object": {
        const shape: Record<string, z.ZodTypeAny> = Object.create(null);
        const required = new Set(Array.isArray(raw.required) ? raw.required : []);
        for (const [key, child] of Object.entries(isSchema(raw.properties) ? raw.properties : {})) {
          const field = convert(child, depth + 1);
          shape[key] = required.has(key) ? field : field.optional();
        }
        const object = z.object(shape);
        result = raw.additionalProperties === false ? object.strict()
          : isSchema(raw.additionalProperties) ? object.catchall(convert(raw.additionalProperties, depth + 1))
          : object.passthrough();
        break;
      }
      case "array": {
        let array = z.array(convert(raw.items, depth + 1));
        if (typeof raw.minItems === "number") array = array.min(raw.minItems);
        if (typeof raw.maxItems === "number") array = array.max(raw.maxItems);
        result = array;
        break;
      }
      case "string": {
        let string = z.string();
        if (typeof raw.minLength === "number") string = string.min(raw.minLength);
        if (typeof raw.maxLength === "number") string = string.max(raw.maxLength);
        result = Array.isArray(raw.enum) && raw.enum.length && raw.enum.every(v => typeof v === "string")
          ? z.enum(raw.enum as [string, ...string[]]) : string;
        break;
      }
      case "integer":
      case "number": {
        let number = raw.type === "integer" ? z.number().int() : z.number();
        if (typeof raw.minimum === "number") number = number.min(raw.minimum);
        if (typeof raw.maximum === "number") number = number.max(raw.maximum);
        result = number;
        break;
      }
      case "boolean": result = z.boolean(); break;
      case "null": result = z.null(); break;
      default: result = z.unknown();
    }
    return typeof raw.description === "string" ? result.describe(raw.description) : result;
  }
  return convert(schema, 0);
}
