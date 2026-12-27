import { randomBytes } from "node:crypto";
import {
  PLUGIN_IPC_PROTOCOL_VERSION,
  PluginPanelMessageSchema,
  type PluginRecordView
} from "@myagent/protocol-sdk/plugin-kernel";

export interface PanelSession {
  pluginId: string;
  nonce: string;
  fingerprint: string;
  /** iframe contentWindow 对应的 MessageEvent.source；单元测试可用对象占位。 */
  source: unknown;
  origin: string;
  lastRequestId: number;
  createdAt: number;
}

export interface PanelBridgeHost {
  getPlugin(pluginId: string): PluginRecordView | undefined;
  auditPanelRpc?(pluginId: string, method: string, allowed: boolean): void;
}

/**
 * 面板不能直接访问 Daemon。会话必须先由宿主为特定 iframe 建立，
 * 每条消息同时校验 source、origin、nonce、pluginId 和严格递增 requestId。
 */
export class PluginPanelBridge {
  private sessions = new Map<string, PanelSession>();

  constructor(private readonly host: PanelBridgeHost, private readonly now: () => number = Date.now) {}

  public createSession(pluginId: string, source: unknown, origin = "null"): PanelSession {
    const plugin = this.host.getPlugin(pluginId);
    if (!plugin?.enabled || !plugin.manifest.panel) throw new Error("插件未启用或没有面板");
    if (!plugin.manifest.permissions.some((p) => p.permission === "ui.panel")) {
      throw new Error("面板未声明 ui.panel 权限");
    }
    const session: PanelSession = {
      pluginId,
      fingerprint: plugin.fingerprint,
      nonce: randomBytes(24).toString("base64url"),
      source,
      origin,
      lastRequestId: -1,
      createdAt: this.now()
    };
    this.sessions.set(pluginId, session);
    return session;
  }

  public closeSession(pluginId: string): void {
    this.sessions.delete(pluginId);
  }

  /** 返回需要回发给面板的消息；非法消息只审计/忽略，不向父页面抛异常。 */
  public async handleEvent(event: { source: unknown; origin: string; data: unknown }): Promise<Record<string, unknown> | undefined> {
    const parsed = PluginPanelMessageSchema.safeParse(event.data);
    if (!parsed.success) return undefined;
    const message = parsed.data;
    const session = this.sessions.get(message.pluginId);
    if (!session || this.host.getPlugin(message.pluginId)?.fingerprint !== session.fingerprint || session.source !== event.source || session.origin !== event.origin || session.nonce !== message.nonce) {
      this.host.auditPanelRpc?.(message.pluginId, "authentication", false);
      return undefined;
    }
    if (message.type !== "request") return undefined;
    if (!Number.isInteger(message.requestId) || message.requestId <= session.lastRequestId) {
      this.host.auditPanelRpc?.(message.pluginId, message.method, false);
      return {
        type: "response",
        protocol: PLUGIN_IPC_PROTOCOL_VERSION,
        nonce: session.nonce,
        pluginId: session.pluginId,
        requestId: message.requestId,
        error: "requestId 必须严格递增，不能重放"
      };
    }
    session.lastRequestId = message.requestId;

    try {
      const result = await this.invoke(session.pluginId, message.method, message.params);
      this.host.auditPanelRpc?.(session.pluginId, message.method, true);
      return {
        type: "response",
        protocol: PLUGIN_IPC_PROTOCOL_VERSION,
        nonce: session.nonce,
        pluginId: session.pluginId,
        requestId: message.requestId,
        result
      };
    } catch (error) {
      this.host.auditPanelRpc?.(session.pluginId, message.method, false);
      return {
        type: "response",
        protocol: PLUGIN_IPC_PROTOCOL_VERSION,
        nonce: session.nonce,
        pluginId: session.pluginId,
        requestId: message.requestId,
        error: error instanceof Error ? error.message.slice(0, 1000) : String(error)
      };
    }
  }

  public async invoke(pluginId: string, method: string, params?: unknown): Promise<unknown> {
    const plugin = this.host.getPlugin(pluginId);
    if (!plugin?.enabled || !plugin.manifest.panel) throw new Error("插件已停用或没有面板");
    switch (method) {
      case "plugin.getInfo":
        return {
          id: plugin.id,
          name: plugin.name,
          version: plugin.version,
          description: plugin.description,
          status: plugin.status
        };
      case "plugin.getSettings":
        // 只返回面板所需的非敏感声明；不返回 source 中的本机环境/命令或授权 token。
        return {
          permissions: plugin.manifest.permissions.map((p) => ({ permission: p.permission, reason: p.reason })),
          panel: plugin.manifest.panel ?? null
        };
      case "plugin.ping":
        return { pong: true, at: this.now() };
      default:
        throw new Error(`面板未开放方法: ${method}`);
    }
  }
}

export const PANEL_CSP = [
  "default-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "navigate-to 'none'"
].join("; ");
