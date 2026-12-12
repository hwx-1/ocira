import crypto from "node:crypto";
import type { RemoteComputerSessionInfo, RemoteComputerSessionMode } from "@myagent/protocol-sdk";
import type { RemoteScreenSnapshot } from "./computer-use.js";

export type SessionEndReason = "expired" | "revoked" | "disconnected";

export interface StreamOptions {
  fps?: number;
  maxEdge?: number;
  quality?: number;
}

interface ActiveStream {
  fps: number;
  maxEdge: number;
  quality: number;
  seq: number;
  capturing: boolean;
  pendingImmediate: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  captureFrame: (opts: { maxEdge: number; quality: number }) => Promise<RemoteScreenSnapshot>;
  onFrame: (frame: RemoteScreenSnapshot & { sessionId: string; seq: number }) => void;
  onError?: (message: string) => void;
}

interface ActiveSession {
  sessionId: string;
  clientKey: string;
  mode: RemoteComputerSessionMode;
  createdAt: number;
  expiresAt: number;
  frontApp?: string;
  expiryTimer: ReturnType<typeof setTimeout>;
  onEnded: (sessionId: string, reason: SessionEndReason) => void;
  stream: ActiveStream | null;
}

const MIN_DURATION_MINUTES = 1;
const MAX_DURATION_MINUTES = 60;
const DEFAULT_DURATION_MINUTES = 15;

const MIN_FPS = 0.5;
const MAX_FPS = 3;
const DEFAULT_FPS = 1.5;

/**
 * 远程桌面会话级授权与实时推流管理器：
 * - 单次人工审批后在有效期内允许连续看屏（view）或看屏+操控（control）；
 * - 到期自动失效，且手机端/桌面端均可随时一键切断（revoke）；
 * - 推流采用非重入异步循环，上一帧未完成前绝不叠加下一帧；
 * - 远控连接断开时立即停止推流，避免后台空转截屏。
 */
export class RemoteScreenSessionManager {
  private readonly sessions = new Map<string, ActiveSession>();

  public grantSession(params: {
    clientKey: string;
    mode: RemoteComputerSessionMode;
    durationMinutes?: number;
    frontApp?: string;
    onEnded: (sessionId: string, reason: SessionEndReason) => void;
  }): RemoteComputerSessionInfo {
    const existing = this.sessions.get(params.clientKey);
    if (existing) {
      this.revokeSession(params.clientKey, "revoked");
    }

    const minutes = Math.max(
      MIN_DURATION_MINUTES,
      Math.min(MAX_DURATION_MINUTES, Math.round(params.durationMinutes ?? DEFAULT_DURATION_MINUTES))
    );
    const now = Date.now();
    const expiresAt = now + minutes * 60_000;
    const sessionId = `rcs_${crypto.randomBytes(8).toString("hex")}`;

    const expiryTimer = setTimeout(() => {
      this.revokeSession(params.clientKey, "expired");
    }, Math.max(100, expiresAt - now));
    expiryTimer.unref?.();

    const session: ActiveSession = {
      sessionId,
      clientKey: params.clientKey,
      mode: params.mode,
      createdAt: now,
      expiresAt,
      frontApp: params.frontApp,
      expiryTimer,
      onEnded: params.onEnded,
      stream: null
    };
    this.sessions.set(params.clientKey, session);
    return this.toInfo(session);
  }

  public getStatus(clientKey: string): RemoteComputerSessionInfo {
    const session = this.getValidSession(clientKey);
    if (!session) return { active: false };
    return this.toInfo(session);
  }

  public hasPermission(clientKey: string, requiredMode: RemoteComputerSessionMode): boolean {
    const session = this.getValidSession(clientKey);
    if (!session) return false;
    if (requiredMode === "view") return true;
    return session.mode === "control";
  }

  public revokeSession(clientKey: string, reason: SessionEndReason = "revoked"): boolean {
    const session = this.sessions.get(clientKey);
    if (!session) return false;
    this.stopStreamInternal(session);
    clearTimeout(session.expiryTimer);
    this.sessions.delete(clientKey);
    try {
      session.onEnded(session.sessionId, reason);
    } catch {
      // 回调异常不影响会话清理
    }
    return true;
  }

  public revokeAll(reason: SessionEndReason = "revoked"): void {
    for (const key of [...this.sessions.keys()]) {
      this.revokeSession(key, reason);
    }
  }

  public startStream(params: {
    clientKey: string;
    options?: StreamOptions;
    captureFrame: (opts: { maxEdge: number; quality: number }) => Promise<RemoteScreenSnapshot>;
    onFrame: (frame: RemoteScreenSnapshot & { sessionId: string; seq: number }) => void;
    onError?: (message: string) => void;
  }): RemoteComputerSessionInfo {
    const session = this.getValidSession(params.clientKey);
    if (!session) {
      throw new Error("实时桌面会话未授权或已过期，请先申请会话授权");
    }
    this.stopStreamInternal(session);

    const fps = Math.max(MIN_FPS, Math.min(MAX_FPS, Number(params.options?.fps ?? DEFAULT_FPS) || DEFAULT_FPS));
    const maxEdge = Math.max(640, Math.min(1600, Math.round(params.options?.maxEdge ?? 1024)));
    const quality = Math.max(35, Math.min(80, Math.round(params.options?.quality ?? 55)));

    const stream: ActiveStream = {
      fps,
      maxEdge,
      quality,
      seq: 0,
      capturing: false,
      pendingImmediate: false,
      timer: null,
      captureFrame: params.captureFrame,
      onFrame: params.onFrame,
      onError: params.onError
    };
    session.stream = stream;
    void this.captureTick(session, stream);
    return this.toInfo(session);
  }

  public stopStream(clientKey: string): RemoteComputerSessionInfo {
    const session = this.getValidSession(clientKey);
    if (!session) return { active: false };
    this.stopStreamInternal(session);
    return this.toInfo(session);
  }

  /** 在操控动作执行后立即补抓一帧，降低手机端反馈延迟 */
  public triggerImmediateFrame(clientKey: string): void {
    const session = this.getValidSession(clientKey);
    const stream = session?.stream;
    if (!session || !stream) return;
    if (stream.capturing) {
      stream.pendingImmediate = true;
      return;
    }
    if (stream.timer) {
      clearTimeout(stream.timer);
      stream.timer = null;
    }
    void this.captureTick(session, stream);
  }

  /** 客户端断线时立刻停流，避免后台空转截屏 */
  public onClientDisconnect(clientKey: string): void {
    const session = this.sessions.get(clientKey);
    if (!session) return;
    this.stopStreamInternal(session);
  }

  private getValidSession(clientKey: string): ActiveSession | null {
    const session = this.sessions.get(clientKey);
    if (!session) return null;
    if (Date.now() >= session.expiresAt) {
      this.revokeSession(clientKey, "expired");
      return null;
    }
    return session;
  }

  private stopStreamInternal(session: ActiveSession): void {
    const stream = session.stream;
    if (!stream) return;
    if (stream.timer) {
      clearTimeout(stream.timer);
      stream.timer = null;
    }
    session.stream = null;
  }

  private async captureTick(session: ActiveSession, stream: ActiveStream): Promise<void> {
    if (session.stream !== stream) return;
    if (Date.now() >= session.expiresAt) {
      this.revokeSession(session.clientKey, "expired");
      return;
    }
    if (stream.capturing) return;
    stream.capturing = true;
    stream.pendingImmediate = false;
    const startedAt = Date.now();
    try {
      const snapshot = await stream.captureFrame({ maxEdge: stream.maxEdge, quality: stream.quality });
      if (session.stream !== stream) return;
      session.frontApp = snapshot.frontApp;
      stream.seq += 1;
      stream.onFrame({ ...snapshot, sessionId: session.sessionId, seq: stream.seq });
    } catch (err) {
      if (session.stream === stream) {
        stream.onError?.(err instanceof Error ? err.message : String(err));
      }
    } finally {
      stream.capturing = false;
      if (session.stream === stream && Date.now() < session.expiresAt) {
        const intervalMs = Math.round(1000 / stream.fps);
        const elapsed = Date.now() - startedAt;
        const delay = stream.pendingImmediate ? 60 : Math.max(80, intervalMs - elapsed);
        stream.pendingImmediate = false;
        stream.timer = setTimeout(() => {
          stream.timer = null;
          void this.captureTick(session, stream);
        }, delay);
        stream.timer.unref?.();
      }
    }
  }

  private toInfo(session: ActiveSession): RemoteComputerSessionInfo {
    return {
      active: true,
      sessionId: session.sessionId,
      mode: session.mode,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      streaming: Boolean(session.stream),
      fps: session.stream?.fps,
      frontApp: session.frontApp
    };
  }
}
