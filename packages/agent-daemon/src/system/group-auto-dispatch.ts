/**
 * 群聊「对话完成 → 自动派活」判定（纯函数）。
 * 输入是一次讨论回合的用户消息、机器人回复与群成员/占用情况，输出是否要把结论派给一位或多位成员并行开工。
 * 只做判定，不读写数据库、不启动 worker；幂等与限流状态由调用方从群消息和内存窗口回填。
 */
import {
  extractGroupDispatchPlans,
  groupPlanInstruction,
  isUserExecutionGoAhead, isGroupDiscussionOnly, isGroupProgressQuery,
  type GroupBoardPlan
} from "@myagent/protocol-sdk";

/** 同一群两次自动派活的最小间隔（防抖：连续讨论回合不会连环派活） */
export const GROUP_AUTO_DISPATCH_COOLDOWN_MS = 5_000;
/** 自动派活的滑动窗口与窗口内上限（防无限自触发） */
export const GROUP_AUTO_DISPATCH_WINDOW_MS = 10 * 60_000;
export const GROUP_AUTO_DISPATCH_MAX_PER_WINDOW = 5;

export interface GroupAutoDispatchMember {
  id: string;
  name: string;
  enabled: boolean | number;
  persona?: string;
}

export interface GroupDiscussionReply {
  messageId: number;
  botId: string;
  botName: string;
  content: string;
}

export interface GroupAutoDispatchWindow {
  lastDispatchedAt?: number;
  dispatchedAt: readonly number[];
}

export type GroupAutoDispatchSkipReason =
  | "duplicate-source"
  | "no-conclusion"
  | "duplicate-goal"
  | "cooldown"
  | "window-cap"
  | "no-target";

export interface GroupAutoDispatchItem {
  botId: string;
  botName: string;
  plan: GroupBoardPlan;
  instruction: string;
  goalKey: string;
}

export type GroupAutoDispatchDecision =
  | {
      kind: "dispatch";
      /** 主派发目标（与 items[0] 一致，兼容单目标调用方） */
      botId: string;
      botName: string;
      plan: GroupBoardPlan;
      instruction: string;
      goalKey: string;
      /** 本轮要并行派发的全部成员任务（1 到多位成员，各自独立指令与独立 worktree） */
      items: GroupAutoDispatchItem[];
    }
  | { kind: "skip"; reason: GroupAutoDispatchSkipReason };

/** 同一结论的幂等键：忽略大小写与空白差异 */
export function groupGoalKey(goal: string): string {
  return goal.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * 判定一轮群聊讨论结束后是否自动派活（支持单人或多人并行派活）。
 * 触发顺序：同一用户消息只派一次 → 提取可执行结论/结构化派活块 → 去重 → 冷却 → 窗口上限 → 匹配空闲目标成员。
 */
export function planDiscussionAutoDispatch(input: {
  /** 触发本轮讨论的用户消息 id，用作幂等键 */
  sourceMessageId: number;
  /** 触发本轮讨论的用户原始发言（用于识别“开始做吧/按方案执行”等明确拍板意图） */
  userContent?: string;
  replies: readonly GroupDiscussionReply[];
  members: readonly GroupAutoDispatchMember[];
  busyBotIds: ReadonlySet<string>;
  boardTasks?: readonly { id: string; title: string }[];
  dispatchedSourceIds: ReadonlySet<number>;
  dispatchedGoals: ReadonlySet<string>;
  now: number;
  window?: GroupAutoDispatchWindow;
  cooldownMs?: number;
  windowMs?: number;
  maxPerWindow?: number;
}): GroupAutoDispatchDecision {
  if (input.userContent && (isGroupDiscussionOnly(input.userContent) || isGroupProgressQuery(input.userContent))) {
    return { kind: "skip", reason: "no-conclusion" };
  }
  if (input.dispatchedSourceIds.has(input.sourceMessageId)) {
    return { kind: "skip", reason: "duplicate-source" };
  }

  // 同一轮并发回复里以最新一条给出可执行结论/派活块的回复为准（按消息 id 从新到旧）。
  const replies = [...input.replies].sort((a, b) => b.messageId - a.messageId);
  const userConfirmedExecution = input.userContent ? isUserExecutionGoAhead(input.userContent) : false;
  const context = {
    members: input.members.map((member) => ({ ...member })),
    tasks: (input.boardTasks ?? []).map((task) => ({ ...task }))
  };
  let hit: { reply: GroupDiscussionReply; plans: GroupBoardPlan[] } | undefined;
  for (const reply of replies) {
    const plans = extractGroupDispatchPlans(reply.content, context, true, { userConfirmedExecution });
    if (plans.length > 0) {
      hit = { reply, plans };
      break;
    }
  }
  if (!hit) return { kind: "skip", reason: "no-conclusion" };

  // 过滤掉本群已经自动派发过的同目标任务；若全部重复则跳过。
  const freshPlans = hit.plans.filter((plan) => !input.dispatchedGoals.has(groupGoalKey(plan.goal)));
  if (freshPlans.length === 0) return { kind: "skip", reason: "duplicate-goal" };

  const dispatchedAt = input.window?.dispatchedAt ?? [];
  const lastDispatchedAt = input.window?.lastDispatchedAt
    ?? (dispatchedAt.length > 0 ? Math.max(...dispatchedAt) : undefined);
  const cooldownMs = input.cooldownMs ?? GROUP_AUTO_DISPATCH_COOLDOWN_MS;
  if (lastDispatchedAt !== undefined && input.now - lastDispatchedAt < cooldownMs) {
    return { kind: "skip", reason: "cooldown" };
  }
  const windowMs = input.windowMs ?? GROUP_AUTO_DISPATCH_WINDOW_MS;
  const recent = dispatchedAt.filter((at) => input.now - at < windowMs).length;
  if (recent >= (input.maxPerWindow ?? GROUP_AUTO_DISPATCH_MAX_PER_WINDOW)) {
    return { kind: "skip", reason: "window-cap" };
  }

  const enabledById = new Map(
    input.members.filter((member) => member.enabled).map((member) => [member.id, member])
  );
  const assignedBotIds = new Set<string>();
  const available = (id: string | null | undefined) => {
    if (!id || input.busyBotIds.has(id) || assignedBotIds.has(id)) return undefined;
    return enabledById.get(id);
  };

  const items: GroupAutoDispatchItem[] = [];
  for (const plan of freshPlans) {
    // 优先派给结论指定的成员；未指定或不可用时：
    // - 单任务计划回落到给出结论的回复者；
    // - 多任务计划若指定成员不可用，避免把多份不同角色任务硬塞给同一个人。
    const target = available(plan.suggestedBotId)
      ?? (freshPlans.length === 1 ? available(hit.reply.botId) : undefined);
    if (!target) continue;
    assignedBotIds.add(target.id);
    items.push({
      botId: target.id,
      botName: target.name,
      plan,
      instruction: groupPlanInstruction(plan),
      goalKey: groupGoalKey(plan.goal)
    });
  }
  // 多任务计划里所有点名成员都忙/停用时，如果回复者空闲且第一条任务没有冲突，仍不强行替换不同角色成员，保持返回 no-target
  if (items.length === 0) return { kind: "skip", reason: "no-target" };

  const primary = items[0];
  return {
    kind: "dispatch",
    botId: primary.botId,
    botName: primary.botName,
    plan: primary.plan,
    instruction: primary.instruction,
    goalKey: primary.goalKey,
    items
  };
}
