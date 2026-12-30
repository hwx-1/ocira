import { WebSocket } from "ws";
import {
  captureRemoteScreenFrameAsync, detectComputerPermissions, executeRemoteComputerAction, frontAppBundleId,
  prepareRemoteComputerAction, testComputerScreenshot, type ComputerActionType,
  type RemoteComputerRequest
} from "../../sandbox/computer-use.js";
import { desktopAppIcons, listInstalledApps } from "../../sandbox/desktop-apps.js";
import { RemoteScreenSessionManager } from "../../sandbox/remote-screen-session.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class ComputerRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "tasks">) {}

  private screenSessions = new RemoteScreenSessionManager();

  disconnect(pairingId?: string) {
    this.screenSessions.onClientDisconnect(pairingId ?? "local");
  }

  readonly routes: RpcRoutes = {
    "computer.frontApp": ({ reply }) => {
      // 设置页「电脑操控 → 添加当前应用」用：只读查询前台应用 bundle id
      reply({ bundleId: frontAppBundleId() });
    },
    "computer.listApps": async ({ reply, params, localClient, remote }) => {
      if (!localClient || remote) throw new Error("请在本机桌面端查看应用");
      if (Array.isArray(params.iconIds)) reply({ icons: await desktopAppIcons(params.iconIds) });
      else reply({ apps: await listInstalledApps(), supportsIcons: true });
    },
    "computer.testScreenshot": ({ reply }) => {
      // 设置页「电脑操控 → 测试截屏」：返回缩略预览用于验证屏幕录制权限
      reply(testComputerScreenshot());
    },
    "computer.permissions": ({ reply }) => {
      // 权限检测本身不截屏，画面预览由 computer.testScreenshot 提供。
      reply(detectComputerPermissions());
    },
    "computer.sessionStatus": ({ pairingId, reply }) => {
      const clientKey = pairingId ?? "local";
      reply(this.screenSessions.getStatus(clientKey));
    },
    "computer.sessionStop": ({ pairingId, reply }) => {
      const clientKey = pairingId ?? "local";
      this.screenSessions.revokeSession(clientKey, "revoked");
      reply({ active: false });
    },
    "computer.sessionStart": async ({ params, ws, remote, pairingId, reply, notify }) => {
      const clientKey = pairingId ?? "local";
      const mode = params.mode === "view" ? "view" : "control";
      const durationMinutes = Math.max(1, Math.min(60, Math.round(Number(params.durationMinutes ?? 15) || 15)));
      const { frontApp } = prepareRemoteComputerAction();
      const taskId = `remote_${clientKey.slice(0, 12)}`;
      const modeLabel = mode === "control" ? "实时看屏与触控" : "实时仅看屏";
      const decision = await this.services.tasks.approvals.requestApproval({
        taskId,
        riskLevel: "high",
        actionType: "computer.session",
        summary: `手机请求开启桌面会话授权（${durationMinutes} 分钟 · ${modeLabel} · ${frontApp}）`,
        payload: { mode, durationMinutes, frontApp, source: remote ? "remote" : "agent" }
      });
      if (!decision.approved) {
        throw new Error(decision.feedback ? `用户拒绝了会话授权：${decision.feedback}` : "用户拒绝了会话授权");
      }
      const info = this.screenSessions.grantSession({
        clientKey,
        mode,
        durationMinutes,
        frontApp,
        onEnded: (sessionId, reason) => {
          if (ws.readyState === WebSocket.OPEN) {
            notify({ type: "computer.session_ended", sessionId, reason });
          }
        }
      });
      reply(info);
    },
    "computer.streamStart": ({ params, ws, pairingId, reply, notify }) => {
      const clientKey = pairingId ?? "local";
      const info = this.screenSessions.startStream({
        clientKey,
        options: {
          fps: params.fps === undefined ? undefined : Number(params.fps),
          maxEdge: params.maxEdge === undefined ? undefined : Number(params.maxEdge),
          quality: params.quality === undefined ? undefined : Number(params.quality)
        },
        captureFrame: (opts) => captureRemoteScreenFrameAsync(opts),
        onFrame: (frame) => {
          if (ws.readyState !== WebSocket.OPEN) {
            this.screenSessions.onClientDisconnect(clientKey);
            return;
          }
          notify({ type: "computer.frame", ...frame });
        },
        onError: (message) => {
          if (ws.readyState === WebSocket.OPEN) {
            notify({ type: "computer.stream_error", message });
          }
        }
      });
      reply(info);
    },
    "computer.streamStop": ({ pairingId, reply }) => {
      const clientKey = pairingId ?? "local";
      reply(this.screenSessions.stopStream(clientKey));
    },
    ...routeGroup([
      "computer.remoteScreenshot",
      "computer.remoteClick",
      "computer.remoteType",
      "computer.remoteKeys",
      "computer.remoteScroll"
    ], async ({ method, params, remote, pairingId, reply }) => {
      const action: ComputerActionType =
        method === "computer.remoteScreenshot" ? "computer.screenshot"
        : method === "computer.remoteClick" ? "computer.click"
        : method === "computer.remoteType" ? "computer.type"
        : method === "computer.remoteKeys" ? "computer.keys"
        : "computer.scroll";
      const clientKey = pairingId ?? "local";
      const requiredMode = action === "computer.screenshot" ? "view" : "control";
      const sessionAuthorized = this.screenSessions.hasPermission(clientKey, requiredMode);
      const request: RemoteComputerRequest = {
        reason: typeof params.reason === "string" ? params.reason.slice(0, 300) : undefined,
        x: params.x === undefined ? undefined : Number(params.x),
        y: params.y === undefined ? undefined : Number(params.y),
        button: params.button === "right" ? "right" : "left",
        clicks: Number(params.clicks) === 2 ? 2 : 1,
        text: typeof params.text === "string" ? params.text : undefined,
        keys: typeof params.keys === "string" ? params.keys : undefined,
        direction: params.direction === "up" || params.direction === "down" ? params.direction : undefined,
        amount: params.amount === undefined ? undefined : Number(params.amount)
      };

      let expectedFrontApp: string | undefined;
      if (!sessionAuthorized) {
        // 无有效会话级授权时回落到逐次人工审批（保持向后兼容与最小权限兜底）
        const { frontApp } = prepareRemoteComputerAction();
        expectedFrontApp = frontApp;
        const detail =
          action === "computer.screenshot" ? "请求一张当前屏幕截图"
          : action === "computer.click" ? `点击桌面坐标 (${request.x}, ${request.y})`
          : action === "computer.type" ? `输入文本：${String(request.text ?? "").slice(0, 80)}`
          : action === "computer.keys" ? `发送按键：${request.keys}`
          : `向${request.direction === "up" ? "上" : "下"}滚动 ${request.amount ?? 5} 步`;
        const taskId = `remote_${clientKey.slice(0, 12)}`;
        const decision = await this.services.tasks.approvals.requestApproval({
          taskId,
          riskLevel: "high",
          actionType: action,
          summary: `手机远程${detail}（${frontApp}）`,
          payload: { ...request, frontApp, source: remote ? "remote" : "agent" }
        });
        if (!decision.approved) {
          throw new Error(decision.feedback ? `用户拒绝了电脑操作：${decision.feedback}` : "用户拒绝了电脑操作");
        }
      }
      const result = executeRemoteComputerAction(action, request, expectedFrontApp);
      if (sessionAuthorized && action !== "computer.screenshot") {
        this.screenSessions.triggerImmediateFrame(clientKey);
      }
      reply(result);
    })
  };
}
