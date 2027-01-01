import type { GroupMessageView } from "./workspace-types";

/**
 * 群聊消息渲染的纯逻辑层（无 React / DOM 依赖，便于单测）。
 *
 * 规范（desktop / web / mobile 共用，见 docs/group-chat-message-spec.md）：
 * - 头像 32px、名称 12px/600、正文 14px/1.78；
 * - 同一发送者 5 分钟内连续发言合并为一组：仅首条展示头像 + 名称，续条正文左对齐同一起始列；
 * - 组内间距 6px，跨组间距 14px；
 * - 距上一条超过 5 分钟插入弱化时间标签；首条消息前同样展示时间。
 */

/** 连续发言合并窗口：超过即视为新的一组（同时用作时间分隔阈值） */
export const GROUP_MESSAGE_GROUP_WINDOW_MS = 5 * 60_000;
/** 时间分隔标签阈值：与合并窗口保持一致，视觉上「换组」与「换时间」同步 */
export const GROUP_MESSAGE_TIME_DIVIDER_MS = GROUP_MESSAGE_GROUP_WINDOW_MS;

/** 超长消息折叠阈值：超过 12 显示行或 900 字符就折叠，可展开 */
export const MESSAGE_COLLAPSE_LINES = 12;
export const MESSAGE_COLLAPSE_CHARS = 900;
/** 折叠时的估算每行字符数：中文为主的 14px 正文在约 620px 栏宽下约 44 字/行，取保守值 */
const CHARS_PER_LINE = 44;

export interface GroupMessageLayout {
  /** 是否为本组首条：跨组间距更大，且展示头像 + 名称 */
  groupStart: boolean;
  /** 是否展示发送者头像与名称（同组续条不重复展示） */
  showIdentity: boolean;
  /** 本条消息前是否插入弱化时间标签 */
  showTimeDivider: boolean;
}

/** 发送者身份 key：同一 Bot 多次发言才合并，用户与系统各自独立 */
export function groupMessageSenderKey(message: Pick<GroupMessageView, "sender" | "botId">): string {
  if (message.sender === "user") return "user";
  if (message.sender === "bot") return `bot:${message.botId ?? ""}`;
  return "system";
}

/** 只有 user / bot 的 text 消息参与「连续消息合并」；进度、结果、任务板、审批、系统通知都是独立块 */
function isMergeable(message: GroupMessageView): boolean {
  return message.kind === "text" && (message.sender === "user" || message.sender === "bot");
}

/**
 * 为可见消息流计算逐条布局信息。
 * 中间插入的非合并类消息（进度 / 结果 / 审批 / 系统）会打断连续发言，其后同一发送者需重新展示身份。
 */
export function layoutGroupMessages(
  messages: readonly GroupMessageView[],
  windowMs: number = GROUP_MESSAGE_GROUP_WINDOW_MS
): Map<number, GroupMessageLayout> {
  const layouts = new Map<number, GroupMessageLayout>();
  let previous: GroupMessageView | undefined;
  let previousKey: string | null = null;

  for (const message of messages) {
    const mergeable = isMergeable(message);
    const key = mergeable ? groupMessageSenderKey(message) : null;
    // 时间戳乱序（本地回填 / 补发）时不产生负间隔，按 0 处理
    const gap = previous ? Math.max(0, message.createdAt - previous.createdAt) : Number.POSITIVE_INFINITY;
    const showTimeDivider = !previous || gap >= windowMs;
    const continues = mergeable && previous !== undefined && previousKey === key && gap < windowMs;
    const groupStart = !continues;

    layouts.set(message.id, {
      groupStart,
      showIdentity: mergeable && groupStart,
      showTimeDivider
    });

    // 非合并类消息把 previousKey 置空：下一条同发送者消息会重新开组
    previousKey = mergeable ? key : null;
    previous = message;
  }

  return layouts;
}

/** 时间分隔标签：今天 / 昨天 HH:mm、本年 M月D日 HH:mm、跨年 YYYY年M月D日 HH:mm */
export function messageTimeLabel(ts: number, now: number = Date.now()): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const current = new Date(now);
  const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(current) - startOfDay(date)) / 86_400_000);
  if (dayDiff === 0) return `今天 ${hhmm}`;
  if (dayDiff === 1) return `昨天 ${hhmm}`;
  if (date.getFullYear() === current.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
}

/** 估算消息正文的显示行数：显式换行 + 按行宽折算的软换行 */
export function estimateMessageLines(text: string): number {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return 0;
  return normalized.split("\n").reduce((sum, line) => {
    const length = line.length;
    if (length === 0) return sum + 1;
    return sum + Math.max(1, Math.ceil(length / CHARS_PER_LINE));
  }, 0);
}

/** 超长消息折叠判定：调用方传入完整正文，返回是否需要在默认态折叠 */
export function shouldCollapseMessage(text: string): boolean {
  if (text.trim().length > MESSAGE_COLLAPSE_CHARS) return true;
  return estimateMessageLines(text) > MESSAGE_COLLAPSE_LINES;
}
