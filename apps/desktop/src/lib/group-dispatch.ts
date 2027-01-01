/**
 * 群聊统一输入区的纯逻辑：
 * - 不再区分「讨论 / 派活」两个模式：输入区只有一个发送入口，默认走讨论，讨论形成可执行结论后
 *   由 daemon 自动派活（支持多成员并行，每人一个独立 worktree）。
 * - 「立即开工」是一个可选开关：开启后跳过讨论直接派活给所选成员。
 * - 成员多选对两种发送都生效：讨论时只让所选成员回应，开工时并行派给所选成员。
 * 未选任何成员时保持旧行为：按正文里的 @ 路由，否则默认由首位成员处理。
 */

export type GroupComposerMode = "chat" | "task";

/**
 * 隐藏 Bot 回复中的 ```dispatch / ```options 机读块（含流式生成中尚未闭合的块），
 * 只给用户展示自然语言结论；派活与方案选项卡片由系统自动呈现与执行。
 */
export function hideDispatchBlocks(text: string): string {
  const withoutClosed = text
    .replace(/```(?:dispatch|group-dispatch|options|choices|group-options)\s*\n[\s\S]*?```/gi, "");
  const openIdx = withoutClosed.search(/```(?:dispatch|group-dispatch|options|choices|group-options)\b/i);
  const visible = openIdx >= 0 ? withoutClosed.slice(0, openIdx) : withoutClosed;
  return visible.replace(/\n{3,}/g, "\n\n").trimEnd();
}

export interface GroupDispatchCandidate {
  id: string;
  name: string;
  enabled: boolean;
}

/** 只保留仍然启用且在群内的已选成员，顺序跟随群成员顺序（结果稳定，便于幂等 requestId 比较） */
export function pruneDispatchTargets(
  selected: readonly string[],
  members: readonly GroupDispatchCandidate[]
): string[] {
  const picked = new Set(selected);
  return members.filter((member) => member.enabled && picked.has(member.id)).map((member) => member.id);
}

/** 点选 / 取消单个成员；清空后回退到默认路由 */
export function toggleDispatchTarget(
  selected: readonly string[],
  botId: string,
  members: readonly GroupDispatchCandidate[]
): string[] {
  const current = pruneDispatchTargets(selected, members);
  if (!members.some((member) => member.enabled && member.id === botId)) return current;
  return current.includes(botId) ? current.filter((id) => id !== botId) : [...current, botId];
}

/** 一次点击「全部成员」：已全选则清空，否则选中全部启用成员 */
export function toggleAllDispatchTargets(
  selected: readonly string[],
  members: readonly GroupDispatchCandidate[]
): string[] {
  const current = pruneDispatchTargets(selected, members);
  const enabledIds = members.filter((member) => member.enabled).map((member) => member.id);
  const allSelected = enabledIds.length > 0 && current.length === enabledIds.length;
  return allSelected ? [] : enabledIds;
}

/** 成员选择的一句话摘要（随「立即开工」开关与群执行位置切换说明） */
export function describeDispatchTargets(
  selected: readonly string[],
  members: readonly GroupDispatchCandidate[],
  mode: GroupComposerMode = "task",
  isolation: "local" | "worktree" = "local"
): string {
  const current = pruneDispatchTargets(selected, members);
  if (current.length === 0) {
    return mode === "task"
      ? "未选成员：按 @ 指定，或默认派给首位成员"
      : "未选成员：按 @ 指定，或默认由首位成员回应；形成结论后自动派活";
  }
  const names = members.filter((member) => current.includes(member.id)).map((member) => member.name);
  const executionHint = isolation === "worktree" ? "并行派发，每人独立工作树" : "并行派发，直连当前分支";
  return mode === "task"
    ? `已选 ${names.length} 位：${names.join("、")}（${executionHint}）`
    : `已选 ${names.length} 位：${names.join("、")}（先讨论，结论出来后自动并行派活）`;
}

/** 发送时真正提交给 daemon 的目标列表：讨论与开工都尊重成员多选 */
export function resolveDispatchTargetIds(
  _mode: GroupComposerMode,
  selected: readonly string[],
  members: readonly GroupDispatchCandidate[]
): string[] {
  return pruneDispatchTargets(selected, members);
}
