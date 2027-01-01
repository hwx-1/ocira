/**
 * 群聊消息流的展示节奏计算（纯函数，便于单测）：
 * - 相邻消息间隔 ≥ 5 分钟插入弱化时间分隔
 * - 同一 Bot 在 5 分钟内连续发言只首条展示头像 + 名称，后续条目左对齐在同一列
 * - 系统消息 / 进度 / 结果 / 任务板 / 审批都是独立卡片，各自起组，不参与合并
 */

/** 时间分隔与连续消息合并的共同阈值：5 分钟 */
export const GROUP_TIME_DIVIDER_GAP_MS = 5 * 60_000;

export interface GroupFlowMessage {
  id: number;
  sender: string;
  botId?: string | null;
  kind?: string | null;
  createdAt: number;
}

export interface GroupFlowEntry<T extends GroupFlowMessage> {
  message: T;
  /** 该条之前需要插入时间分隔 */
  showTime: boolean;
  /** 该条是发送者消息组的首条（需要头像 + 名称） */
  groupStart: boolean;
}

function isMergeable(m: GroupFlowMessage): boolean {
  return m.sender === "bot" && m.kind === "text";
}

export function isSameGroupSender(a: GroupFlowMessage, b: GroupFlowMessage): boolean {
  return a.sender === b.sender && (a.botId ?? null) === (b.botId ?? null);
}

export function buildGroupMessageFlow<T extends GroupFlowMessage>(
  messages: readonly T[],
  options?: { gapMs?: number }
): GroupFlowEntry<T>[] {
  const gapMs = options?.gapMs ?? GROUP_TIME_DIVIDER_GAP_MS;
  const out: GroupFlowEntry<T>[] = [];
  let prev: T | undefined;
  for (const message of messages) {
    const showTime = !prev || message.createdAt - prev.createdAt >= gapMs;
    const mergeable =
      !!prev && !showTime && isMergeable(prev) && isMergeable(message) && isSameGroupSender(prev, message);
    out.push({ message, showTime, groupStart: !mergeable });
    prev = message;
  }
  return out;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 时间分隔文案：今天 HH:MM / 昨天 HH:MM / M月D日 HH:MM / YYYY年M月D日 HH:MM */
export function formatGroupTimeDivider(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const today = new Date(now);
  const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (ts >= dayStart) return time;
  if (ts >= dayStart - 86_400_000) return `昨天 ${time}`;
  if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${time}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${time}`;
}
