/** Agent 写盘 / 文件改动事件（fs.changed）中与右侧栏相关的字段 */
export interface AgentFileChangeEvent {
  type?: unknown;
  source?: unknown;
  taskId?: unknown;
  path?: unknown;
  kind?: unknown;
}

/**
 * Agent 写盘触发的 fs.changed 事件在右侧栏上的处理策略。
 *
 * 约定：文件 / 工作区改动（变更监听、diff 计数刷新、会话内容更新）**不得**自动展开右侧栏。
 * 历史上这里会调用 openDockTab("changes")，导致「一有改动就自动弹出侧边栏」，并把
 * dockOpen=true 持久化。右侧栏的展开与收起只能由用户显式操作触发（工具栏按钮、快捷键、
 * openDockTab 等）；既有 dockOpen 的状态与持久化语义保持不变，本函数不修改任何 store 状态。
 *
 * 返回值仅表示事件是否属于当前任务的 Agent 写盘，供调用方保留事件识别与后续静默提示扩展。
 */
export function handleAgentFileChange(ev: AgentFileChangeEvent, selectedId: string | null): boolean {
  if (ev.type !== "fs.changed" || ev.source !== "agent") return false;
  return Boolean(ev.taskId) && ev.taskId === selectedId;
}
