import type { PluginIpcRequest, PluginIpcResponse } from "@myagent/protocol-sdk/plugin-kernel";

export interface PluginHostAdapter {
  /** 插件 → Daemon：能力请求；必须由 CapabilityBroker 授权后执行。 */
  onCapability(request: PluginIpcRequest): Promise<unknown>;
  /** 插件 → Daemon：注册工具/模型/服务等运行时描述。 */
  onRegister?(request: PluginIpcRequest): Promise<unknown>;
  onEvent?(event: string, payload: unknown): void;
  onExit?(code: number | null, signal: NodeJS.Signals | null): void;
}

/** 子进程入口只需实现这个 handler；MyAgent 与 DSH 适配器共用传输层。 */
export type PluginChildHandler = (params: {
  method: string;
  params: unknown;
  request: PluginIpcRequest;
  callHost: (method: string, params?: unknown) => Promise<unknown>;
  signal: AbortSignal;
}) => Promise<unknown>;

export function encodeIpcMessage(message: PluginIpcRequest | PluginIpcResponse): string {
  return `${JSON.stringify(message)}\n`;
}

export class LineProtocolParser {
  private buffer = "";
  /** 非法 JSON/超长行属于协议违规；宿主可选择隔离该插件，而不是当作普通消息处理。 */
  public onProtocolError?: (message: string) => void;

  constructor(private readonly onMessage: (value: unknown) => void) {}

  push(chunk: string | Buffer): void {
    this.buffer += String(chunk);
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) {
        try {
          this.onMessage(JSON.parse(line));
        } catch {
          // 非法帧不能终止宿主；由上层决定拒绝该插件并保留其他插件。
          if (this.onProtocolError) this.onProtocolError("插件发送了非法 JSON 帧");
          else this.onMessage({ protocol: 1, id: null, error: { code: "PROTOCOL_MISMATCH", message: "插件发送了非法 JSON 帧" } });
        }
      }
      index = this.buffer.indexOf("\n");
    }
    // 防止恶意插件无限发送无换行数据。
    if (this.buffer.length > 8 * 1024 * 1024) {
      this.buffer = "";
      if (this.onProtocolError) this.onProtocolError("IPC 单行超过 8MB");
      else this.onMessage({ protocol: 1, id: null, error: { code: "PROTOCOL_MISMATCH", message: "IPC 单行超过 8MB" } });
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
