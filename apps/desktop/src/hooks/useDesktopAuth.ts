import { useCallback, useEffect, useRef, useState } from "react";
import { AUTH_RPC_ERRORS, type AuthSession, type AuthStatusResult, type AuthVerifyResult, type CloudSession } from "@myagent/protocol-sdk";
import { daemonRpc, RpcError, type ConnectionState } from "../lib/daemon-rpc";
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

const OFFLINE_AFTER_MS = 10_000;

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
    const engine = await daemonRpc.request<{ linked: boolean }>("cloud.status");
    if (seq !== bootSeq.current) return;
    if (engine.linked && loadCloudSession()) {
      setSession(loadCloudSession());
      setPhase("authenticated");
      return;
    }
    if (!engine.linked && !loadCloudSession()) {
      setSession(null);
      setPhase("login");
      return;
    }
    // 引擎没有会话 → 用本地会话恢复；引擎有会话但本地无缓存 → 清掉引擎会话重新登录
    await pushCloud(seq);
  }, [pushCloud]);

  const bootstrap = useCallback(async () => {
    const seq = ++bootSeq.current;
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
    } catch (err) {
      if (seq !== bootSeq.current) return;
      // 引擎刚就绪时偶发请求失败：回到连接态等待下一轮重连
      setError(friendlyAuthError(err));
      setPhase("connecting");
    }
  }, [syncCloud]);

  useEffect(() => {
    daemonRpc.start();
    const unsubscribe = daemonRpc.onState((state) => {
      setConnState(state);
      if (state === "open") {
        if (offlineTimer.current) {
          clearTimeout(offlineTimer.current);
          offlineTimer.current = null;
        }
        setError(null);
        void bootstrap();
      } else if (state === "closed") {
        bootSeq.current++;
        setPhase("connecting");
        if (!offlineTimer.current) {
          offlineTimer.current = setTimeout(() => {
            offlineTimer.current = null;
            if (daemonRpc.getState() !== "open") setPhase("offline");
          }, OFFLINE_AFTER_MS);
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

    // 订阅前可能已经连上（StrictMode 二次挂载 / 热更新），补一次引导
    if (daemonRpc.getState() === "open") void bootstrap();
    return () => {
      unsubscribe();
      window.removeEventListener("myagent:cloud-changed", onCloudChanged);
      if (offlineTimer.current) {
        clearTimeout(offlineTimer.current);
        offlineTimer.current = null;
      }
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
    daemonRpc.retryNow();
  }, []);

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

  return {
    phase,
    connState,
    busy,
    error,
    session,
    unlock,
    logout,
    retryConnect,
    browserWaiting,
    browserError,
    startBrowserLogin,
    cancelBrowserLogin
  };
}
