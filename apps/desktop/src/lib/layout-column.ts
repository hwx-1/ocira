/**
 * 全局对话栏宽：对话、任务详情、群聊共用同一栏宽（默认 880），
 * 右侧工具面板 / 变更面板展开时收窄到 700，避免正文被挤成细条。
 *
 * 消息行、系统卡片、活动坞、队列条与输入框都必须用这里的同一套类名，
 * 否则同一页面里会出现两套栏宽、左右边缘对不齐（用户消息看起来“错位”）。
 */
const CHAT_COLUMN_FULL = "max-w-[880px]";
const CHAT_COLUMN_NARROW = "max-w-[700px]";

/** 输入框、横幅等自带左右 20px 留白的容器，用「栏宽 + 40」取盒宽 */
const CHAT_COLUMN_FULL_GUTTERED = "max-w-[920px]";
const CHAT_COLUMN_NARROW_GUTTERED = "max-w-[740px]";

/** 只取最大宽度：需要自己拼 w-[calc(...)] 的地方用（输入框、错误条） */
export function chatColumnMax(narrow?: boolean): string {
  return narrow ? CHAT_COLUMN_NARROW : CHAT_COLUMN_FULL;
}

/** 居中整栏 + 左右各 20px 内边距（滚动区用，内容盒正好等于栏宽） */
export function chatScrollColumn(narrow?: boolean): string {
  return `mx-auto w-full ${narrow ? CHAT_COLUMN_NARROW_GUTTERED : CHAT_COLUMN_FULL_GUTTERED}`;
}
