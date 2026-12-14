/**
 * 任务结算时如何处置「等待区」里排队中的追问。
 *
 * 产品语义（桌面端、移动端、Bot 对话一致）：停止只打断「本轮运行」，
 * 等待区里的消息不清空，本轮收敛后立刻按 FIFO 继续发送；
 * 只有任务还没真正开跑就被取消（activeTasks 里已摘除、没有 finally 接手续跑）时，
 * 才随任务一起作废，避免留下永远不会被消费的孤立队列。
 */
export interface QueuedFollowUpDecision {
  /** 是否清空等待区 */
  discardQueued: boolean;
  /** 是否在本轮收敛后续跑队首消息 */
  continueNext: boolean;
}

export function decideQueuedFollowUps(state: {
  /** 被打断的这一轮是否已经真正开跑（开跑才会有 finally 接手续跑） */
  roundStarted: boolean;
  /** 当前等待区里的追问条数 */
  queuedCount: number;
}): QueuedFollowUpDecision {
  if (!state.roundStarted) {
    return { discardQueued: state.queuedCount > 0, continueNext: false };
  }
  return { discardQueued: false, continueNext: state.queuedCount > 0 };
}
