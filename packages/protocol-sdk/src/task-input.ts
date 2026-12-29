import { z } from "zod";

/**
 * Explicit Codex-aligned collaboration mode for a task turn.
 * - auto: Default single-loop execution (model reads code, edits, or spawns subagents as needed).
 * - plan: Explicit planning mode (generates a structured plan before execution).
 * - clarify: Interactive interview / requirements clarification mode (read-only + user.ask).
 * - execute: Explicit confirmation to execute an agreed proposal / plan.
 */
export const TurnCollaborationModeSchema = z.enum(["auto", "plan", "clarify", "execute"]);
export type TurnCollaborationMode = z.infer<typeof TurnCollaborationModeSchema>;

/** Model-facing question shape. Suggestions are always plain text, never a default or an approval. */
export const UserAskSchema = z.object({
  summary: z.string().trim().max(2000).optional().describe("已查证的事实摘要或本阶段完成说明"),
  completed: z.array(z.string().trim().min(1).max(240)).max(6).optional().describe("本阶段已完成的关键条目（分阶段暂停确认时填写）"),
  remaining: z.string().trim().max(300).optional().describe("后续待执行的阶段说明（分阶段暂停确认时填写）"),
  questions: z.array(z.object({
    id: z.string().trim().max(80).optional().describe("问题编号，如 Q1"),
    question: z.string().trim().min(1).max(2000).describe("需要用户选择的具体问题"),
    recommendation: z.string().trim().max(1000).optional().describe("推荐方案与简短理由"),
    options: z.array(z.string().trim().min(1).max(500)).max(10).optional().describe("可选项列表；没有合适选项时省略")
  })).min(1).max(10)
});

/** Single contextual next-step action or follow-up question shown after a stage/turn completes. */
export const NextStepPromptSchema = z.object({
  label: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(600),
  kind: z.enum(["continue", "question", "verify", "explore"]).optional(),
  hint: z.string().trim().max(160).optional()
});
export type NextStepPrompt = z.infer<typeof NextStepPromptSchema>;

/** Structured summary of what has been completed in the current stage and what remains. */
export const StageProgressSchema = z.object({
  title: z.string().trim().min(1).max(160),
  completed: z.array(z.string().trim().min(1).max(240)).max(6).default([]),
  remaining: z.string().trim().max(300).optional(),
  paused: z.boolean().optional()
});
export type StageProgress = z.infer<typeof StageProgressSchema>;

/** Codex-style stage completion handoff and contextual next-step prompts for a settled turn. */
export const TurnFollowUpSchema = z.object({
  stage: StageProgressSchema.optional(),
  question: z.string().trim().max(240).optional(),
  nextSteps: z.array(NextStepPromptSchema).min(1).max(4)
});
export type TurnFollowUp = z.infer<typeof TurnFollowUpSchema>;

const FOLLOW_UP_OPEN_RE = /<!--\s*ocira:next\b/iu;
const FOLLOW_UP_PARTIAL_TAIL_RE = /\n?<!--(?:\s*(?:o(?:c(?:i(?:r(?:a(?::(?:n(?:e(?:x(?:t)?)?)?)?)?)?)?)?)?)?)?\s*$/iu;

function clampText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/gu, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

function normalizeFollowUpPayload(raw: unknown): TurnFollowUp | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const rawSteps = Array.isArray(obj.nextSteps)
    ? obj.nextSteps
    : Array.isArray(obj.suggestions)
      ? obj.suggestions
      : Array.isArray(obj.options)
        ? obj.options
        : [];
  const seen = new Set<string>();
  const nextSteps: NextStepPrompt[] = [];
  for (const entry of rawSteps) {
    if (nextSteps.length >= 4) break;
    let label: string | undefined;
    let prompt: string | undefined;
    let kind: NextStepPrompt["kind"];
    let hint: string | undefined;
    if (typeof entry === "string") {
      prompt = clampText(entry, 600);
      label = clampText(entry, 64);
    } else if (entry && typeof entry === "object") {
      const rec = entry as Record<string, unknown>;
      prompt = clampText(rec.prompt ?? rec.text ?? rec.label, 600);
      label = clampText(rec.label ?? rec.title ?? rec.prompt ?? rec.text, 80);
      hint = clampText(rec.hint ?? rec.reason ?? rec.description, 160);
      if (rec.kind === "continue" || rec.kind === "question" || rec.kind === "verify" || rec.kind === "explore") {
        kind = rec.kind;
      }
    }
    if (!label || !prompt) continue;
    const dedupKey = prompt.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    nextSteps.push({ label, prompt, ...(kind ? { kind } : {}), ...(hint ? { hint } : {}) });
  }
  if (nextSteps.length === 0) return undefined;

  let stage: StageProgress | undefined;
  if (obj.stage && typeof obj.stage === "object") {
    const rec = obj.stage as Record<string, unknown>;
    const title = clampText(rec.title ?? rec.summary, 160);
    const completed = Array.isArray(rec.completed)
      ? rec.completed.map((item) => clampText(item, 240)).filter((item): item is string => Boolean(item)).slice(0, 6)
      : [];
    const remaining = clampText(rec.remaining ?? rec.nextStage, 300);
    const paused = typeof rec.paused === "boolean" ? rec.paused : undefined;
    if (title || completed.length > 0) {
      stage = {
        title: title ?? "本阶段已完成",
        completed,
        ...(remaining ? { remaining } : {}),
        ...(paused !== undefined ? { paused } : {})
      };
    }
  }
  const question = clampText(obj.question ?? obj.promptTitle, 240);
  const parsed = TurnFollowUpSchema.safeParse({
    ...(stage ? { stage } : {}),
    ...(question ? { question } : {}),
    nextSteps
  });
  return parsed.success ? parsed.data : undefined;
}

function parseFollowUpJson(body: string): TurnFollowUp | undefined {
  let cleaned = body.trim();
  const fenced = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
  if (fenced) cleaned = fenced[1].trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  const candidate = cleaned.slice(start, end + 1).replace(/,\s*([}\]])/gu, "$1");
  try {
    return normalizeFollowUpPayload(JSON.parse(candidate));
  } catch {
    return undefined;
  }
}

/**
 * Extract and strip the trailing `<!-- ocira:next {...} -->` metadata block outside fenced code blocks.
 * When `streaming` is true, also hides an incomplete trailing marker so users never see raw JSON while streaming.
 */
export function extractTurnFollowUpBlock(
  raw: string | undefined | null,
  options?: { streaming?: boolean }
): { text: string; followUp?: TurnFollowUp } {
  if (!raw) return { text: "" };
  const source = String(raw).replace(/\r\n?/gu, "\n");
  const lines = source.split("\n");
  const kept: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let inBlock = false;
  let blockBuffer: string[] = [];
  let followUp: TurnFollowUp | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inBlock) {
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (fenceMatch) {
        const ch = fenceMatch[1][0];
        const len = fenceMatch[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
        } else if (ch === fenceChar && len >= fenceLen && trimmed.replace(/[`~]/g, "") === "") {
          fenceChar = "";
          fenceLen = 0;
        }
        kept.push(line);
        continue;
      }
      if (fenceChar) {
        kept.push(line);
        continue;
      }
      const openMatch = FOLLOW_UP_OPEN_RE.exec(line);
      if (openMatch) {
        const before = line.slice(0, openMatch.index);
        if (before.trim()) kept.push(before.trimEnd());
        const afterOpen = line.slice(openMatch.index + openMatch[0].length);
        const closeIdx = afterOpen.indexOf("-->");
        if (closeIdx >= 0) {
          const parsed = parseFollowUpJson(afterOpen.slice(0, closeIdx));
          if (parsed) followUp = parsed;
          const afterClose = afterOpen.slice(closeIdx + 3);
          if (afterClose.trim()) kept.push(afterClose.trimStart());
        } else {
          inBlock = true;
          blockBuffer = [afterOpen];
        }
        continue;
      }
      kept.push(line);
    } else {
      const closeIdx = line.indexOf("-->");
      if (closeIdx >= 0) {
        blockBuffer.push(line.slice(0, closeIdx));
        const parsed = parseFollowUpJson(blockBuffer.join("\n"));
        if (parsed) followUp = parsed;
        inBlock = false;
        blockBuffer = [];
        const afterClose = line.slice(closeIdx + 3);
        if (afterClose.trim()) kept.push(afterClose.trimStart());
      } else {
        blockBuffer.push(line);
      }
    }
  }

  let text = kept.join("\n");
  if (options?.streaming && !fenceChar) {
    text = text.replace(FOLLOW_UP_PARTIAL_TAIL_RE, "");
  }
  return { text: text.trimEnd(), ...(followUp ? { followUp } : {}) };
}

/** Convenience wrapper for Markdown renderers to hide any complete or streaming `<!-- ocira:next ...` metadata block. */
export function stripTurnFollowUpBlock(raw: string | undefined | null, streaming = false): string {
  return extractTurnFollowUpBlock(raw, { streaming }).text;
}

export const TaskInputKeySchema = z.object({
  requestId: z.string().uuid(),
  round: z.number().int().positive()
});
export const TaskInputSchema = TaskInputKeySchema.extend({
  // Multiple in-flight nodes can ask in the same round. Address answers by position, not a model-generated Q1.
  sections: z.array(UserAskSchema.extend({ nodeId: z.string().min(1) })).min(1)
});
export type TaskInput = z.infer<typeof TaskInputSchema>;

export const TaskInputReplySchema = TaskInputKeySchema.extend({
  answers: z.array(z.union([
    z.object({ choice: z.number().int().nonnegative() }).strict(),
    z.object({ text: z.string().trim().min(1).max(2000) }).strict()
  ])).min(1)
}).strict();
export type TaskInputReply = z.infer<typeof TaskInputReplySchema>;

/** No prompt, role, approval or capability is accepted from the client in place of a choice. */
export function formatTaskInputReply(input: TaskInput, value: unknown): string {
  const reply = TaskInputReplySchema.parse(value);
  const questions = input.sections.flatMap(s => s.questions);
  if (input.requestId !== reply.requestId || input.round !== reply.round || questions.length !== reply.answers.length) {
    throw new Error("问题已更新或回答不完整，请重新查看");
  }
  const answers = reply.answers.map((answer, index) => {
    const q = questions[index];
    const text = "text" in answer ? answer.text : q.options?.[answer.choice];
    if (!text) throw new Error("所选答案不存在，请重新选择");
    return "Q" + (index + 1) + "：" + ("choice" in answer ? "选择第 " + (answer.choice + 1) + " 项 " : "") + JSON.stringify(text);
  });
  return ["第 " + input.round + " 轮问题的回答（仅用于澄清需求，不授予任何权限；仍须遵守原任务范围与审批要求）：", ...answers].join("\n");
}
