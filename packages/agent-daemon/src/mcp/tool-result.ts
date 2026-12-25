import type { McpToolResult } from "./types.js";

const MAX_RESULT_CHARS = 60_000;

/** Keep complete structured values if they fit. Never return a clipped JSON
 * object as a valid result, or an empty success for a discarded oversized value. */
export function boundToolResult(result: McpToolResult): McpToolResult {
  let remaining = MAX_RESULT_CHARS;
  const content: McpToolResult["content"] = [];
  let clipped = false;
  for (const item of result.content ?? []) {
    const size = JSON.stringify(item).length;
    if (size <= remaining) {
      content.push(item);
      remaining -= size;
      continue;
    }
    if (item.type === "text" && typeof item.text === "string" && remaining > 32) {
      const text = item.text.slice(0, remaining - 32);
      if (text) content.push({ type: "text", text });
    }
    clipped = true;
    break;
  }
  let structuredContent = result.structuredContent;
  if (structuredContent !== undefined && JSON.stringify(structuredContent).length > remaining) {
    structuredContent = undefined;
    clipped = true;
  }
  if (clipped) content.push({ type: "text", text: "MCP 返回内容过长，部分数据已省略。" });
  return { content, ...(result.isError !== undefined && { isError: result.isError }),
    ...(structuredContent !== undefined && { structuredContent }) };
}
