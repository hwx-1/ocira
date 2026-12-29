import type { groupCommand } from "@/groups/group-chat";
import type { MobileGroupMessageView } from "@/lib/types";

export const states: Record<string, string> = {
  running: "执行中", idle: "空闲", completed: "已完成", queued: "排队中", waiting_input: "等待回复",
  open: "待认领", claimed: "已认领", waiting_dependency: "等待前置任务", submitted: "已提交", pending_approval: "待审批", revising: "修改中", approved: "已批准",
  failed: "失败", cancelled: "已取消", awaiting_approval: "等待审批", paused: "已暂停"
};
export function bodyOf(m: MobileGroupMessageView) {
  if (m.meta?.editState === "recalled") return "";
  return m.kind === "result" && typeof m.meta?.result === "string" ? m.meta.result : m.content;
}
export function timeOf(date: number) {
  const d = new Date(date);
  return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
}
export type Draft = { text: string; mode: "chat" | "task"; retry?: ReturnType<typeof groupCommand> };
export type Panel = "details" | "rules" | "progress" | "members" | "member" | "rename" | "notify" | "find" | "files"
  | "threads" | "new" | "mention" | "mode" | "message" | "stop" | "decision" | "reject" | "resend";
