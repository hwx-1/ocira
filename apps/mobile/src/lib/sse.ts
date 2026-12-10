/**
 * SSE 行解析：只关心 `data:` 行，跨分片补齐残行，`[DONE]` 视为流结束标记。
 */
export function createSseParser(onData: (payload: string) => void): {
  feed: (text: string) => void;
  flush: () => void;
} {
  let buffer = "";

  const consume = (line: string) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    onData(payload);
  };

  return {
    feed(text: string) {
      if (!text) return;
      buffer += text;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        consume(line);
        index = buffer.indexOf("\n");
      }
    },
    flush() {
      const rest = buffer.replace(/\r$/, "");
      buffer = "";
      if (rest) consume(rest);
    }
  };
}
