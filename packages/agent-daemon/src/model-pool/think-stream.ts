/**
 * 流式 `<think>...</think>` 标签拆分器：
 * 兼容把推理过程内联在 `text-delta` 中的模型（如 DeepSeek R1 / Qwen / 部分 OpenAI 兼容网关），
 * 支持标签跨 chunk 切分，不吞字、不漏字。
 */
export class ThinkStreamSplitter {
  private buffer = "";
  private inThink = false;

  public push(chunk?: string): { thinking: string; text: string } {
    if (!chunk) return { thinking: "", text: "" };
    this.buffer += chunk;
    let thinking = "";
    let text = "";

    while (this.buffer.length > 0) {
      if (this.inThink) {
        const closeIdx = this.buffer.indexOf("</think>");
        if (closeIdx !== -1) {
          thinking += this.buffer.slice(0, closeIdx);
          this.buffer = this.buffer.slice(closeIdx + "</think>".length);
          this.inThink = false;
          continue;
        }
        // 保留末尾可能是不完整 `</think>` 的前缀
        const keep = this.trailingPartialTagLength(this.buffer, "</think>");
        thinking += this.buffer.slice(0, this.buffer.length - keep);
        this.buffer = this.buffer.slice(this.buffer.length - keep);
        break;
      } else {
        const openIdx = this.buffer.indexOf("<think>");
        if (openIdx !== -1) {
          text += this.buffer.slice(0, openIdx);
          this.buffer = this.buffer.slice(openIdx + "<think>".length);
          this.inThink = true;
          continue;
        }
        const keep = this.trailingPartialTagLength(this.buffer, "<think>");
        text += this.buffer.slice(0, this.buffer.length - keep);
        this.buffer = this.buffer.slice(this.buffer.length - keep);
        break;
      }
    }

    return { thinking, text };
  }

  public flush(): { thinking: string; text: string } {
    const rest = this.buffer;
    this.buffer = "";
    if (!rest) return { thinking: "", text: "" };
    return this.inThink ? { thinking: rest, text: "" } : { thinking: "", text: rest };
  }

  private trailingPartialTagLength(text: string, tag: string): number {
    const maxCheck = Math.min(text.length, tag.length - 1);
    for (let len = maxCheck; len > 0; len--) {
      if (text.endsWith(tag.slice(0, len))) return len;
    }
    return 0;
  }
}
