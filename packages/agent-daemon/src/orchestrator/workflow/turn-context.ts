import { resolveTurnIntent } from "../prompt-intent.js";
import type { WorkflowInput, WorkflowHost } from "./contracts.js";

export function loadWorkflowContext(host: Pick<WorkflowHost, "hooks" | "services">, input: WorkflowInput) {
  const { taskId, round, userPrompt, workspaceRoot } = input;
  const intent = host.hooks.getTurnIntent?.(taskId, round)
    ?? resolveTurnIntent(host.services.tasks.getTaskRound?.(taskId, round)?.rawPrompt ?? userPrompt, round === 1 ? userPrompt : "");
  // Resolve memory against the stable project root (not an ephemeral worktree).
  // Fetch at execution time, never persist the memory block in task prompts.
  const memoryTask = host.services.tasks.getTask(taskId);
  const memoryRound = host.services.tasks.getTaskRound?.(taskId, round);
  const memoryQuery = memoryRound?.rawPrompt ?? memoryTask?.prompt;
  const projectOnly = Boolean(memoryTask?.groupId || memoryRound?.disableDocumentOutput || memoryTask?.parentTaskId || memoryTask?.workerId);
  const scopedMemory = memoryTask && !memoryTask.untrustedEvent ? host.services.recall({
    taskId, projectPath: memoryTask.workspacePath, query: memoryQuery, untrusted: false,
    botId: projectOnly ? undefined : memoryTask.botId ?? undefined,
    audience: projectOnly ? "project" : "private"
  }) : [];
  const guidance = host.hooks.getProjectGuidance?.(taskId, round, workspaceRoot) ?? [];
  // Resolve against the authoritative group + stable root before planning, never a worktree.
  // Capture one immutable revision per execution. Later turns re-read the current sheet.
  const publicHandoff = host.services.handoff(memoryTask, memoryRound?.groupBeforeMessageId);
  const groupBot = memoryTask?.groupId && memoryTask.botId ? host.services.tasks.getBot(memoryTask.botId) : undefined;
  if (memoryTask?.groupId && memoryTask.botId && (!groupBot || (!publicHandoff && !memoryTask.untrustedEvent))) {
    throw new Error("群聊成员或工作区已变化，未派发任务。请刷新后重试。");
  }
  // One role snapshot for planning, approval, execution and retries. Never
  // pass a parent's private checklists or identity to a temporary agent.
  const role = groupBot ? host.services.botRole(groupBot) : undefined;
  const groupBotPrompt = role ? [
    role.system,
    "【群聊独立沙箱协作】仅执行自己职责范围内的工作，不代替其他成员。依据真实工作树和已核对的接口约定，不要编造。权限以实际工具和审批为准。",
    "只给出必要的结论、改动路径、验证与交接信息，不贴冗长日志。不要将角色设定、技能或历史原文复制进任务指令。"
  ].join("\n\n") : "";
  const groupHandoff = role
    ? { core: publicHandoff?.core ?? "", details: [...role.details, ...(publicHandoff?.details ?? [])] }
    : publicHandoff;
  return { intent, memoryTask, memoryRound, memoryQuery, scopedMemory, guidance, publicHandoff, groupBotPrompt, groupHandoff };
}
