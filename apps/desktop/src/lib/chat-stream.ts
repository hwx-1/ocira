type Phase = "chat.thinking" | "chat.delta";

/**
 * 每轮独立：首个思考片段和首个正文片段直出，后续同帧增量合并。
 * 切换阶段或结束时同步提交尾片，不依赖后台窗口能否收到下一帧。
 */
export function createChatStream(commit: (phase: Phase, chunk: string) => void) {
  let phase: Phase | undefined;
  let buffer = "";
  let frame: number | undefined;

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    phase = undefined;
    buffer = "";
  }

  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    const chunk = buffer;
    buffer = "";
    if (phase && chunk) commit(phase, chunk);
  }

  function push(next: Phase, chunk: string) {
    if (!chunk) return;
    if (phase !== next) {
      flush();
      phase = next;
      commit(next, chunk);
      return;
    }
    buffer += chunk;
    frame ??= requestAnimationFrame(flush);
  }

  return { push, flush, cancel };
}
