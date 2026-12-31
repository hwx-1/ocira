import fs from "node:fs";
import type { CoreMessage } from "ai";
import type { ChatMessageView } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { isImageAttachment } from "../../system/attachments.js";
import { buildAttachmentContext, type AttachmentContextOptions } from "../../documents/document-tools.js";
/** 从对话消息 content（字符串或多模态 parts）提取纯文本 */
export function chatTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  return "";
}

/** 从对话消息 content 提取图片 dataURL 列表 */
export function chatImagesOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((p): p is { type: "image"; image: string } => p?.type === "image" && typeof p.image === "string")
    .map((p) => p.image);
}

export function chatTaskView(taskId: string, waiting?: Set<string>): NonNullable<ChatMessageView["task"]> {
  const task = daemonDb.getTask(taskId);
  const status = waiting?.has(taskId) ? "waiting_approval" : task?.status ?? "unknown";
  return { id: taskId, status, result: status === "completed" ? daemonDb.getLatestTaskOutput(taskId)?.slice(-6_000) : undefined };
}

/** Keep the database history intact. Only the latest user message receives document excerpts. */
export async function buildChatMessages(
  history: ReturnType<typeof daemonDb.getChatMessages>,
  remote: boolean,
  options?: Pick<AttachmentContextOptions, "contextWindow" | "readToolName">
) {
  const recentAttachmentIds = [...new Set(history.slice(-12).flatMap((m) => m.attachmentIds ?? []))].slice(-4);
  const currentRows = (remote ? [] : recentAttachmentIds).flatMap((id) => {
    const row = daemonDb.getAttachment(id);
    return row && fs.existsSync(row.filePath) ? [row] : [];
  });
  const documentRows = currentRows.filter((row) => !isImageAttachment(row));
  const documentContext = await buildAttachmentContext(documentRows, options);
  let lastUserIndex = history.length - 1;
  while (lastUserIndex >= 0 && history[lastUserIndex].role !== "user") lastUserIndex--;
  const messages: CoreMessage[] = history.map((m, index) => {
    const documentText = index === lastUserIndex ? documentContext : "";
    const text = [m.content, documentText].filter(Boolean).join("\n\n");
    if (m.role === "user" && m.images?.length) {
      return {
        role: "user",
        content: [
          ...(text ? [{ type: "text" as const, text }] : []),
          ...m.images.map((img) => ({ type: "image" as const, image: img }))
        ]
      };
    }
    if (m.taskId) {
      const task = chatTaskView(m.taskId);
      return { role: "assistant", content: `【历史任务 ${task.id} · ${task.status}】${task.result ? `\n${task.result}` : ""}` };
    }
    return { role: m.role, content: text };
  });
  const hasImages = history.some((m) => m.images && m.images.length > 0);
  return { messages, hasImages, documentRows };
}
