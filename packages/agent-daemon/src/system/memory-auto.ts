import { randomUUID } from "node:crypto";
import path from "node:path";
import { daemonDb } from "../db/sqlite.js";
import { modelPool } from "../model-pool/gateway.js";
import { engineSettings } from "./settings.js";

/**
 * 设置页「个性化 → 记忆自动生成」：
 * 任务完成后在后台用一次便宜模型调用，从任务指令与产出里提炼 0~3 条可长期复用的记忆。
 * - 只在开关打开时执行，失败一律降级（仅记日志），不影响任务终态；
 * - 提炼结果与同作用域已有记忆去重后落库，作用域跟随任务：有登记项目 → 项目级，否则全局。
 */

const MAX_TRANSCRIPT_CHARS = 6000;
const MAX_NEW_MEMORIES = 3;

/** 任务产出文本：拼接节点输出流，只保留末尾一段（结论通常在最后） */
function transcriptOf(taskId: string): string {
  const chunks: string[] = [];
  for (const { event } of daemonDb.getTaskEvents({ taskId, limit: 2000 })) {
    if (event.type === "dag.node_update" && typeof event.outputChunk === "string") chunks.push(event.outputChunk);
    else if (event.type === "pty.stdout" && typeof event.chunk === "string") chunks.push(event.chunk);
  }
  const text = chunks.join("");
  return text.length > MAX_TRANSCRIPT_CHARS ? text.slice(-MAX_TRANSCRIPT_CHARS) : text;
}

/** 容忍模型在 JSON 前后加解释或代码块：只取最外层数组 */
function parseFacts(text: string): string[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length >= 4)
      .map((item) => item.slice(0, 500))
      .slice(0, MAX_NEW_MEMORIES);
  } catch {
    return [];
  }
}

/** 返回新增记忆条数（0 = 未开启 / 无产出 / 提炼失败） */
export async function maybeGenerateMemories(taskId: string): Promise<number> {
  const { memoryEnabled, memoryAutoGenerate } = engineSettings.get().personalization;
  if (!memoryEnabled || !memoryAutoGenerate) return 0;
  const task = daemonDb.getTask(taskId);
  if (!task) return 0;
  const transcript = transcriptOf(taskId);
  if (!transcript.trim()) return 0;

  const projectPath = path.resolve(task.workspacePath);
  const isProject = daemonDb.listProjects().some((p) => p.path === projectPath);
  const scope = isProject ? "project" : "global";

  try {
    await modelPool.syncOfficialModels();
    const res = await modelPool.generateWithFallback({
      traceId: `memory-${randomUUID().slice(0, 8)}`,
      expertId: "memory-auto",
      tier: "fast",
      temperature: 0.2,
      system: "你是记忆提炼器。只输出 JSON 字符串数组，不要解释、不要代码块。",
      prompt: [
        "从下面的任务里提炼值得长期记住的事实（用户偏好、项目约定、技术栈与坑）。",
        `最多 ${MAX_NEW_MEMORIES} 条，每条一句话；没有值得记的就输出 []。`,
        "只记稳定、可复用的事实，不要记一次性细节、进度或客套话。",
        "",
        `【任务指令】${task.prompt.slice(0, 1000)}`,
        "",
        `【任务产出】${transcript}`
      ].join("\n")
    });

    const facts = parseFacts(res.text);
    if (facts.length === 0) return 0;
    const settings = engineSettings.get().personalization;
    if (!settings.memoryEnabled || !settings.memoryAutoGenerate) return 0;

    const existing = new Set(
      daemonDb.listMemories(isProject ? projectPath : undefined).map((m) => m.content.trim())
    );
    let added = 0;
    for (const fact of facts) {
      if (existing.has(fact)) continue;
      daemonDb.addMemory({
        id: `mem_${randomUUID().slice(0, 8)}`,
        scope,
        projectPath: scope === "project" ? projectPath : null,
        content: fact
      });
      existing.add(fact);
      added++;
    }
    return added;
  } catch (err) {
    console.error(`[Memory] 任务 ${taskId} 记忆自动生成失败（已降级，不影响任务）: ${String(err)}`);
    return 0;
  }
}
