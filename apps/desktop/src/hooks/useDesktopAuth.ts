import { useCallback, useEffect, useRef, useState } from "react";
import { AUTH_RPC_ERRORS, type AuthSession, type AuthStatusResult, type AuthVerifyResult, type CloudSession } from "@myagent/protocol-sdk";
import { daemonRpc, RpcError, type ConnectionDetail, type ConnectionState } from "../lib/daemon-rpc";
import { clearSession, DEVICE_NAME, loadSession, saveSession } from "../lib/auth-storage";
import {
  cancelDesktopOAuth,
  clearCloudSession,
  cloudLogout,
  isMockPreview,
  loadCloudSession,
  notifyCloudChanged,
  openExternal,
  pollDesktopOAuth,
  saveCloudSession,
  startDesktopOAuth
} from "../lib/cloud-client";
import { loadPrefs } from "../lib/prefs";

/**
 * 桌面端登录状态机（Codex 式：一个云账号通三端）：
 * connecting（连接本机引擎）-> unlock（引擎已设访问密码，需本机解锁）-> login（浏览器授权登录云账号）-> authenticated
 * 本机引擎长时间未就绪则进入 offline，可手动重试。
 * 云账号会话在登录 / 重连后交给本机引擎（cloud.session），引擎据此直连云网关使用官方模型。
 */
export type AuthPhase = "connecting" | "offline" | "unlock" | "login" | "authenticated";

/** 仅浏览器预览模式（非 Tauri）兜底超时；Tauri 模式由宿主真实握手与熔断事件驱动 */
const BROWSER_FALLBACK_OFFLINE_MS = 30_000;
const isTauriEnv = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function friendlyAuthError(err: unknown): string {
  if (err instanceof RpcError) {
    switch (err.code) {
      case AUTH_RPC_ERRORS.INVALID_CREDENTIALS:
        return "访问密码错误，请重试";
      case AUTH_RPC_ERRORS.RATE_LIMITED:
        return err.message;
      case AUTH_RPC_ERRORS.NOT_INITIALIZED:
        return "本机引擎尚未设置访问密码";
      case -32602:
        return "密码格式不符合要求（8~128 位）";
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export function useDesktopAuth() {
  const [phase, setPhase] = useState<AuthPhase>("connecting");
  const [connState, setConnState] = useState<ConnectionState>(daemonRpc.getState());
  const [connDetail, setConnDetail] = useState<ConnectionDetail>(daemonRpc.getDetail());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<CloudSession | null>(loadCloudSession());
  const [browserWaiting, setBrowserWaiting] = useState<string | null>(null);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const offlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bootSeq = useRef(0);

  /** 把本地云账号会话交给本机引擎（null 表示退出云账号） */
  const pushCloud = useCallback(async (seq: number) => {
    const current = loadCloudSession();
    const status = await daemonRpc.request<{ linked: boolean }>("cloud.session", {
      cloudUrl: loadPrefs().cloudRelayUrl,
      session: current
    });
    if (seq !== bootSeq.current) return;
    if (!status.linked) clearCloudSession();
    setSession(status.linked ? current : null);
    setPhase(status.linked ? "authenticated" : "login");
  }, []);

  /**
   * 启动引导：以本机引擎的会话为准。
   * 引擎负责 refreshToken 旋转续期，桌面端本地缓存可能是旧 token，
   * 若无条件回灌会把引擎已旋转的会话覆盖成失效凭证（云端判定重放后全端下线）。
   */
  const syncCloud = useCallback(async (seq: number) => {
    const engine = await daemonRpc.request<{ linked: boolean; userId?: string; cloudUrl?: string }>("cloud.status");
    if (seq !== bootSeq.current) return;
    const saved = loadCloudSession();
    const expectedBase = loadPrefs().cloudRelayUrl.trim().replace(/\/+$/, "");
    const engineBase = (engine.cloudUrl ?? "").trim().replace(/\/+$/, "");
    if (engine.linked && saved && engine.userId === saved.user.id && engineBase === expectedBase) {
      setSession(saved);
      setPhase("authenticated");
      return;
    }
    if (!engine.linked && !saved) {
      setSession(null);
      setPhase("login");
      return;
    }
    // 引擎没有会话或与当前桌面账号/中继不一致 → 同步本地会话；本地无缓存 → 清掉引擎会话重新登录
    await pushCloud(seq);
  }, [pushCloud]);

  const bootstrap = useCallback(async () => {
    const seq = ++bootSeq.current;
    const retryDelays = [0, 400, 1000];
    let lastErr: unknown = null;

    for (let attempt = 0; attempt < retryDelays.length; attempt++) {
      if (retryDelays[attempt] > 0) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      }
      if (seq !== bootSeq.current) return;
      try {
        const status = await daemonRpc.request<AuthStatusResult>("auth.status");
        if (seq !== bootSeq.current) return;
        if (status.initialized && !status.authenticated) {
          const saved = loadSession();
          if (!saved) {
            setPhase("unlock");
            return;
          }
          const verified = await daemonRpc.request<AuthVerifyResult>("auth.verify", { token: saved.token });
          if (seq !== bootSeq.current) return;
          if (!verified.valid) {
            clearSession();
            setPhase("unlock");
            return;
          }
        }
        await syncCloud(seq);
        return;
      } catch (err) {
        if (seq !== bootSeq.current) return;
        lastErr = err;
        // 如果引擎已经断开，直接交由 onDetail 状态机处理，不再本地空重试
        if (daemonRpc.getState() !== "open") return;
      }
    }

    if (seq !== bootSeq.current) return;
    const msg = friendlyAuthError(lastErr);
    setError(msg);
    setConnDetail((prev) => ({ ...prev, state: "failed", reason: msg }));
    setPhase("offline");
  }, [syncCloud]);

  useEffect(() => {
    daemonRpc.start();
    const clearOfflineTimer = () => {
      if (offlineTimer.current) {
        clearTimeout(offlineTimer.current);
        offlineTimer.current = null;
      }
    };
    const unsubscribe = daemonRpc.onDetail((detail) => {
      setConnDetail(detail);
      setConnState(detail.state);
      if (detail.state === "open") {
        clearOfflineTimer();
        setError(null);
        void bootstrap();
      } else if (detail.state === "failed") {
        clearOfflineTimer();
        bootSeq.current++;
        setPhase("offline");
      } else if (detail.state === "connecting" || detail.state === "restarting") {
        clearOfflineTimer();
        bootSeq.current++;
        setPhase("connecting");
      } else if (detail.state === "closed") {
        bootSeq.current++;
        setPhase("connecting");
        // 浏览器预览模式没有宿主熔断事件，保留兜底超时
        if (!isTauriEnv && !offlineTimer.current) {
          offlineTimer.current = setTimeout(() => {
            offlineTimer.current = null;
            if (daemonRpc.getState() !== "open") setPhase("offline");
          }, BROWSER_FALLBACK_OFFLINE_MS);
        }
      }
    });

    // 登录 / 登出 / 会话失效（设置页、浏览器授权完成）统一广播：据此同步给本机引擎
    const onCloudChanged = () => {
      setSession(loadCloudSession());
      if (daemonRpc.getState() !== "open") return;
      const seq = ++bootSeq.current;
      void pushCloud(seq).catch((err) => {
        if (seq !== bootSeq.current) return;
        setError(friendlyAuthError(err));
      });
    };
    window.addEventListener("myagent:cloud-changed", onCloudChanged);

    // 订阅前可能已经连上或已失败（StrictMode 二次挂载 / 热更新）
    const current = daemonRpc.getDetail();
    setConnDetail(current);
    if (current.state === "open") void bootstrap();
    else if (current.state === "failed") setPhase("offline");

    return () => {
      unsubscribe();
      window.removeEventListener("myagent:cloud-changed", onCloudChanged);
      clearOfflineTimer();
    };
  }, [bootstrap, syncCloud, pushCloud]);

  /** 本机引擎已设访问密码时的解锁（auth.login 签发本机会话 Token） */
  const unlock = useCallback(async (password: string) => {
    setBusy(true);
    setError(null);
    try {
      const result = await daemonRpc.request<AuthSession>("auth.login", { password, deviceName: DEVICE_NAME });
      saveSession(result);
      const seq = ++bootSeq.current;
      await syncCloud(seq);
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      setBusy(false);
    }
  }, [syncCloud]);

  const logout = useCallback(async () => {
    setBusy(true);
    try {
      const current = loadCloudSession();
      if (current) {
        await cloudLogout(loadPrefs().cloudRelayUrl, current).catch(() => undefined);
      }
      await daemonRpc.request("cloud.session", { cloudUrl: loadPrefs().cloudRelayUrl, session: null }).catch(() => undefined);
    } finally {
      setSession(null);
      setError(null);
      setPhase("login");
      notifyCloudChanged();
      setBusy(false);
    }
  }, []);

  const retryConnect = useCallback(() => {
    setPhase("connecting");
    setError(null);
    if (daemonRpc.getState() === "open") {
      // A failed auth handshake is not a dead sidecar. Recheck auth without
      // killing a healthy engine or losing its still-running tasks.
      void bootstrap();
      return;
    }
    daemonRpc.retryNow();
  }, [bootstrap]);

  const loadEngineLogs = useCallback(() => daemonRpc.getLogs(), []);

  /** Codex 式：唤起系统浏览器授权 → relay 暂存会话 → 桌面轮询一次性取走解锁 */
  const browserFlowRef = useRef<string | null>(null);
  const startBrowserLogin = useCallback(async (provider: string) => {
    setBrowserError(null);
    const base = loadPrefs().cloudRelayUrl;
    try {
      const { flowId, authUrl } = await startDesktopOAuth(base, provider);
      browserFlowRef.current = flowId;
      setBrowserWaiting(flowId);
      if (!isMockPreview) await openExternal(authUrl);
      const deadline = Date.now() + 5 * 60_000;
      while (browserFlowRef.current === flowId && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        if (browserFlowRef.current !== flowId) return;
        const res = await pollDesktopOAuth(base, flowId);
        if (res.status === "success" && res.session) {
          browserFlowRef.current = null;
          saveCloudSession(res.session);
          setBrowserWaiting(null);
          setBrowserError(null);
          notifyCloudChanged();
          return;
        }
        if (res.status === "expired") break;
      }
      if (browserFlowRef.current === flowId) {
        browserFlowRef.current = null;
        setBrowserWaiting(null);
        setBrowserError("浏览器授权超时（5 分钟），请重新发起");
      }
    } catch (err) {
      browserFlowRef.current = null;
      setBrowserWaiting(null);
      setBrowserError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const cancelBrowserLogin = useCallback(() => {
    const flowId = browserFlowRef.current;
    browserFlowRef.current = null;
    setBrowserWaiting(null);
    if (flowId) void cancelDesktopOAuth(loadPrefs().cloudRelayUrl, flowId);
  }, []);

  /** 桌面端内邮箱 / 手机号验证码登录成功：取消未完成浏览器轮询并同步给本机引擎 */
  const completeCodeLogin = useCallback((nextSession: CloudSession) => {
    const flowId = browserFlowRef.current;
    browserFlowRef.current = null;
    setBrowserWaiting(null);
    setBrowserError(null);
    setError(null);
    if (flowId) void cancelDesktopOAuth(loadPrefs().cloudRelayUrl, flowId);
    saveCloudSession(nextSession);
    notifyCloudChanged();
  }, []);

  return {
    phase,
    connState,
    connDetail,
    busy,
    error,
    session,
    unlock,
    logout,
    retryConnect,
    loadEngineLogs,
    browserWaiting,
    browserError,
    startBrowserLogin,
    cancelBrowserLogin,
    completeCodeLogin
  };
}
