import type { ModelRetryEvent } from "@myagent/protocol-sdk";
import { SELECT_TOOL_PROFILE } from "../tool-profile.js";

export function retryStatus({ phase, reason, attempt, limit, delayMs }: ModelRetryEvent) {
  if (phase === "structure") return `\n计划结构校验未通过（${reason}），正在由原模型重新规划（${attempt}/${limit}），尚未执行任何工具。\n`;
  const cause = phase === "stream" ? "模型响应中断" : "模型请求暂时失败";
  return `\n↻ [自动重试 ${attempt}/${limit}] ${cause}（${reason}），${(delayMs / 1000).toFixed(1)} 秒后重连，保留已完成的步骤。\n`;
}

/** 把工具调用转换成可读的阶段性进展文案，供桌面端实时汇报 */
export function describeToolCall(toolName: string, args: unknown): string {
  const normalized = toolName.replace(/_/g, ".");
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const str = (key: string) => (typeof record[key] === "string" ? record[key].trim() : "");
  const target = str("filePath") || str("path") || str("dirPath") || str("command") || str("query") || str("pattern") || str("url") || str("nodeId") || str("dependencyId") || str("attachmentId");
  const shortTarget = target.length > 72 ? `${target.slice(0, 69)}...` : target;

  if (normalized === "workflow.readHandoff" || normalized === "agent.readHandoff") {
    return shortTarget ? `读取前置交接 ${shortTarget}` : "读取前置交接";
  }
  if (normalized === "attachment.read") {
    return shortTarget ? `读取附件正文 ${shortTarget}` : "读取附件正文";
  }

  if (normalized === "fs.readFiles" && Array.isArray(record.files)) return `读取 ${record.files.length} 个文件`;
  if (normalized.includes("readFile") || normalized.includes("read.file")) {
    return shortTarget ? `读取文件 ${shortTarget}` : "读取文件";
  }
  if (normalized.includes("editFile") || normalized.includes("edit.file")) {
    return shortTarget ? `精准编辑 ${shortTarget}` : "精准编辑文件";
  }
  if (normalized.includes("writeFile") || normalized.includes("write.file")) {
    return shortTarget ? `写入文件 ${shortTarget}` : "写入文件";
  }
  if (normalized.includes("listDir") || normalized.includes("list.dir")) {
    return shortTarget ? `浏览目录 ${shortTarget}` : "浏览目录";
  }
  if (toolName === SELECT_TOOL_PROFILE) return "按需加载工具";
  if (normalized.includes("plan.update")) {
    return "更新执行计划";
  }
  if (normalized.includes("user.ask")) {
    return "向用户确认关键问题";
  }
  if (normalized.includes("search") || normalized.includes("grep") || normalized.includes("find")) {
    return shortTarget ? `检索内容 ${shortTarget}` : "检索代码与文件";
  }
  if (normalized.includes("exec") || normalized.includes("shell") || normalized.includes("terminal") || normalized.includes("pty")) {
    return shortTarget ? `执行命令 ${shortTarget}` : "执行终端命令";
  }
  if (normalized.includes("git")) {
    return shortTarget ? `检查 Git 状态 (${shortTarget})` : `执行 Git 操作 (${toolName})`;
  }
  if (normalized.includes("skill")) {
    return shortTarget ? `加载技能 ${shortTarget}` : "加载技能说明";
  }
  return shortTarget ? `调用工具 ${toolName}（${shortTarget}）` : `调用工具 ${toolName}`;
}
