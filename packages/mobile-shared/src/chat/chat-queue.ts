import type { PickedImage } from "../media/attachments";
import type { PickedFile } from "../media/voice";

/**
 * 一条「等待发送」的 Bot 聊天消息。
 *
 * 移动端 Bot 聊天一次只能有一条回复在生成（云端 SSE 或桌面端本机流），
 * 所以对话进行中按回车/发送的新消息先在本机排队，本轮结束后按 FIFO 自动发送；
 * 停止按钮只由用户手动点击触发，按回车永远不会打断当前回复。
 */
export interface QueuedChatSend {
  id: string;
  text: string;
  images: PickedImage[];
  files: PickedFile[];
  destination?: string;
}

let queuedSeq = 0;

/** 构造队列条目；空文本且无附件时返回 null，避免把空消息排进队列。 */
export function createQueuedChatSend(input: {
  text: string;
  images?: PickedImage[];
  files?: PickedFile[];
  destination?: string;
}): QueuedChatSend | null {
  const text = input.text.trim();
  const images = input.images ?? [];
  const files = input.files ?? [];
  if (!text && images.length === 0 && files.length === 0) return null;
  queuedSeq += 1;
  return {
    id: `queued-${Date.now()}-${queuedSeq}`,
    text,
    images: [...images],
    files: [...files],
    ...(input.destination ? { destination: input.destination } : {})
  };
}

/** FIFO 追加等待发送的消息。 */
export function enqueueChatSend(queue: QueuedChatSend[], item: QueuedChatSend): QueuedChatSend[] {
  return [...queue, item];
}

/** 取出队首消息用于自动发送；队列为空时 next 为 null。 */
export function takeNextChatSend(queue: QueuedChatSend[]): {
  next: QueuedChatSend | null;
  rest: QueuedChatSend[];
} {
  if (queue.length === 0) return { next: null, rest: queue };
  const [next, ...rest] = queue;
  return { next, rest };
}

/**
 * 本轮收敛后是否可以立刻发送等待队列里的消息。
 *
 * 正常结束与用户手动点停止一视同仁：只要不在生成中、没在加载历史、通道就绪就立刻发，
 * 不再为「停止」额外等待（排队消息不会因为点过停止而被丢弃或延迟）。
 */
export function canFlushChatQueue(state: {
  streaming: boolean;
  loadingHistory: boolean;
  ready: boolean;
}): boolean {
  return !state.streaming && !state.loadingHistory && state.ready;
}

/** 从队列中移除指定条目（用户手动撤回等待中的消息）。 */
export function removeChatSend(queue: QueuedChatSend[], id: string): QueuedChatSend[] {
  return queue.filter((item) => item.id !== id);
}

/** 队列条目的展示文案：文本为空时回退到附件描述。 */
export function queuedChatSendLabel(item: QueuedChatSend): string {
  const attachmentCount = item.images.length + item.files.length;
  if (!item.text) {
    return item.images.length > 0 ? "图片" : item.files[0]?.name ?? "附件";
  }
  return attachmentCount > 0 ? `${item.text} · ${attachmentCount} 个附件` : item.text;
}
