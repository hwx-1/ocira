/** Observable milestones only. No provider text, prompt, or tool arguments. */
export interface ReplyProgress {
  requestId: string;
  startedAt: number;
  compacting?: boolean;
  didCompact?: boolean;
  retry?: RetryNotice;
  retries?: number;
  reasoningAt?: number;
  firstTextAt?: number;
  finishedAt?: number;
  messageId?: number;
  cancelled?: boolean;
}

export interface RetryNotice { attempt: number; retryAt: number }

export function retryNotice(attempt: unknown, waitMs: unknown, now: number): RetryNotice {
  return {
    attempt: typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1,
    retryAt: now + (typeof waitMs === "number" && Number.isFinite(waitMs) ? Math.max(0, waitMs) : 0)
  };
}

type ReplyEvent =
  | { type: "compact"; active: boolean }
  | { type: "retry"; attempt: unknown; waitMs: unknown }
  | { type: "reasoning" | "text" }
  | { type: "done"; messageId?: number; cancelled: boolean };

export function advanceReply(progress: ReplyProgress, event: ReplyEvent, now: number): ReplyProgress {
  if (progress.finishedAt !== undefined) return progress;
  switch (event.type) {
    case "compact":
      return { ...progress, compacting: event.active, didCompact: progress.didCompact || event.active };
    case "retry":
      return {
        ...progress, compacting: false, retry: retryNotice(event.attempt, event.waitMs, now),
        retries: (progress.retries ?? 0) + 1,
        // Partial plaintext is replay-protected by the daemon. An abandoned attempt
        // without plaintext cannot contribute a reasoning interval to the next one.
        reasoningAt: progress.firstTextAt === undefined ? undefined : progress.reasoningAt
      };
    case "reasoning":
      if (progress.firstTextAt !== undefined && !progress.retry) return progress;
      if (progress.reasoningAt !== undefined && !progress.retry) return progress;
      return { ...progress, retry: undefined, compacting: false, reasoningAt: progress.reasoningAt ?? now };
    case "text":
      if (progress.firstTextAt !== undefined && !progress.retry && !progress.compacting) return progress;
      return { ...progress, retry: undefined, compacting: false, firstTextAt: progress.firstTextAt ?? now };
    case "done":
      return { ...progress, compacting: false, retry: undefined, finishedAt: now,
        cancelled: event.cancelled, messageId: event.messageId };
  }
}

export function progressIndex(
  messages: ReadonlyArray<{ id: number; role: string; task?: unknown }>,
  progress: ReplyProgress
): number {
  const last = messages.at(-1);
  if (last?.role === "assistant" && last.id === -1) return messages.length - 1;
  if (progress.finishedAt === undefined) return messages.length;
  if (progress.messageId !== undefined) {
    return messages.findIndex(m => m.role === "assistant" && !m.task && m.id === progress.messageId);
  }
  // An older daemon doesn't send messageId. Never attach the status to an unrelated reply.
  return -1;
}
