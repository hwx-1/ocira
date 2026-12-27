/** Newline-delimited JSON. Count wire bytes before decoding a complete frame:
 * UTF-8 can straddle reads, and a complete oversized line can arrive in one read. */
export class LineProtocolParser {
  private parts: Buffer[] = [];
  private bytes = 0;
  private discarding = false;
  public onProtocolError?: (message: string) => void;

  constructor(private readonly onMessage: (value: unknown) => void, private readonly maxBytes = 8 * 1024 * 1024) {}

  push(chunk: string | Buffer): void {
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < input.length) {
      const newline = input.indexOf(10, offset);
      const end = newline < 0 ? input.length : newline;
      if (!this.discarding) {
        this.bytes += end - offset;
        if (this.bytes > this.maxBytes) {
          this.parts = [];
          this.bytes = 0;
          this.discarding = true;
          this.fail("IPC 单行超过限制");
        } else if (end > offset) {
          this.parts.push(input.subarray(offset, end));
        }
      }
      if (newline < 0) return;
      offset = newline + 1;
      if (this.discarding) {
        this.discarding = false;
        continue;
      }
      if (this.bytes === 0) continue;
      const line = Buffer.concat(this.parts, this.bytes).toString("utf8").trim();
      this.parts = [];
      this.bytes = 0;
      if (!line) continue;
      let message: unknown;
      try { message = JSON.parse(line); }
      catch { this.fail("插件发送了非法 JSON 帧"); continue; }
      this.onMessage(message);
    }
  }

  private fail(message: string) {
    if (this.onProtocolError) this.onProtocolError(message);
    else this.onMessage({ protocol: 1, id: null, error: { code: "PROTOCOL_MISMATCH", message } });
  }
}
