/** A view of a *completed* tool call, never a request to execute it. The wire
 * shape is different for AI SDK parts (structured) and Provider IPC (string). */
export type ToolReceipt = {
  raw: string;
  encoded: boolean;
  fields?: Record<string, unknown>;
  protected: boolean;
  readFile: boolean;
  pagedAttachment?: boolean;
  delegated?: { id: string; status: string; text: string }[];
};

const controlKeys = ["approved", "approval", "approvalId", "permissions", "permission", "decision", "feedback"];
const evidenceKeys = [
  "ok", "success", "status", "isError", "error", "code", "exitCode", "signal", "cancelled", "timedOut",
  "jobId", "taskId", "boardTaskId", "agentId", "filePath", "path", "startLine", "endLine", "totalLines",
  "attachmentId", "offset", "nextOffset", "totalChars"
];

/** Provider JSON can put the only exit code/error *after* a long output.
 * Extract receipts before clipping; never infer success from an excerpt. */
export function inspectReceipt(name: string, value: unknown, isError = false): ToolReceipt {
  const encoded = typeof value === "string";
  const raw = encoded ? value : JSON.stringify(value) ?? "null";
  let parsed = value;
  if (encoded && /^\s*\{/.test(raw)) {
    try { parsed = JSON.parse(raw); } catch { /* plain tool output */ }
  }
  const data = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : undefined;
  const fields: Record<string, unknown> = {};
  for (const key of evidenceKeys) {
    const v = data?.[key];
    if (typeof v === "boolean" || typeof v === "number" || v === null) fields[key] = v;
    if (typeof v === "string") fields[key] = v.length <= 160 ? v : v.slice(0, 159) + "…";
    if (key === "error" && v && typeof v === "object") fields.isError = true;
  }
  if (isError) fields.isError = true;
  const delegated = /^agent[._]waitTasks$/.test(name) && Array.isArray(data?.tasks) && data.tasks.length <= 64
    ? data.tasks.flatMap((task: unknown) => {
        if (!task || typeof task !== "object") return [];
        const { id, status, output, error } = task as Record<string, unknown>;
        if (typeof id !== "string" || typeof status !== "string") return [];
        return [{ id: id.slice(0, 100), status: status.slice(0, 30),
          text: typeof error === "string" ? error : typeof output === "string" ? output : "" }];
      }) : undefined;
  return {
    raw, encoded, delegated,
    fields: Object.keys(fields).length ? fields : undefined,
    readFile: /^fs[._]readFile$/.test(name),
    pagedAttachment: /^attachment[._]read$/.test(name),
    // Decisions, including rejected edits and user review feedback, and the
    // paged direct-dependency handoff are not disposable stdout.
    protected: /^(?:user[._]ask|agent[._]readHandoff|workflow[._]readHandoff)$/.test(name)
      || !!data && (controlKeys.some(key => Object.hasOwn(data, key))
        || /^(?:waiting_for_user|awaiting_approval|pending|pending_approval|rejected|denied|approved)$/.test(String(data.status)))
  };
}

function excerpt(raw: string, chars: number) {
  let head = Math.floor(chars / 2);
  let tail = raw.length - head;
  if ((raw.charCodeAt(head) & 0xfc00) === 0xdc00) head--;
  if ((raw.charCodeAt(tail) & 0xfc00) === 0xdc00) tail++;
  return raw.slice(0, head) + "\n…\n" + raw.slice(tail);
}

/** Only a projection for the next model input. A marker prevents the excerpt
 * from appearing to be the complete file or a new authorization. */
export function receiptPreview(receipt: ToolReceipt, chars: number, older: boolean): unknown {
  const { raw, encoded, fields, readFile } = receipt;
  if (receipt.delegated?.length) {
    // Cap the complete envelope as well as the excerpts: field names and IDs
    // alone can exhaust a small route when many children report at once.
    const limit = Math.max(360, chars + 220);
    const cap = Math.max(40, Math.floor(chars / receipt.delegated.length));
    const tasks = receipt.delegated.map(t =>
      ({ id: t.id, status: t.status, excerpt: t.text.length <= cap ? t.text : excerpt(t.text, cap) }));
    const result = { ...fields, truncated: true, tasks };
    if (JSON.stringify(result).length <= limit) return encoded ? JSON.stringify(result) : result;
    const counts: Record<string, number> = {};
    for (const t of tasks) {
      const key = ["completed", "failed", "cancelled", "running", "open", "claimed"].includes(t.status) ? t.status : "unknown";
      counts[key] = (counts[key] ?? 0) + 1;
    }
    // waitTasks is a read-only lookup. An omitted worker did not disappear
    // or succeed by implication; callers can fetch individual task receipts.
    const smaller = { truncated: true, counts, omitted: tasks.length, tasks: [] as typeof tasks,
      next: "用已发布的 taskIds 分批调用 agent.waitTasks 查询其余结果" };
    for (const t of [...tasks].sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"))) {
      smaller.tasks.push(t);
      smaller.omitted--;
      if (JSON.stringify(smaller).length > limit) { smaller.tasks.pop(); smaller.omitted++; break; }
    }
    return encoded ? JSON.stringify(smaller) : smaller;
  }
  const marker = older ? "较早工具输出已折叠" : "工具结果过长，工具输出已折叠";
  const note = "[" + marker + " · 原长 " + raw.length + " 字符，仅首尾摘录，不代表成功或授权，勿重放有副作用的操作"
    + (readFile ? "；按需用 startLine/endLine 分段读取" : receipt.pagedAttachment ? "；按需用 offset/limit 分段读取" : "") + "]";
  const preview = note + "\n" + excerpt(raw, chars);
  if (encoded && !fields) return preview;
  const result = { ...fields, truncated: true, originalLength: raw.length, preview };
  return encoded ? JSON.stringify(result) : result;
}
