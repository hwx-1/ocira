import { useCallback, useEffect, useRef, useState } from "react";
import { AUTH_RPC_ERRORS, type AuthSession, type AuthStatusResult, type AuthVerifyResult, type CloudSession, type CloudSessionStatus, type DesktopCloudAccount } from "@myagent/protocol-sdk";
import { daemonRpc, RpcError, type ConnectionDetail, type ConnectionState } from "../lib/daemon-rpc";
import { clearSession, DEVICE_NAME, loadSession, saveSession } from "../lib/auth-storage";
import { forgetLegacyCloudCache, notifyCloudChanged } from "../lib/cloud-client";
import { runBrowserLogin, type BrowserLoginState } from "../lib/browser-login";
import { loadPrefs } from "../lib/prefs";

/**
 * 桌面端登录状态机（Codex 式：一个云账号通三端）：
 * connecting（连接本机引擎）-> unlock（引擎已设访问密码，需本机解锁）-> login（浏览器授权登录云账号）-> authenticated
 * 本机引擎长时间未就绪则进入 offline，可手动重试。
 * 仅显式登录向引擎提交新凭证。启动和重连只读引擎中的账号投影。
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
  const [session, setSession] = useState<DesktopCloudAccount | null>(null);
  const [browserWaiting, setBrowserWaiting] = useState<BrowserLoginState | null>(null);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const offlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bootSeq = useRef(0);

  const loginId = useRef<string | undefined>(undefined);
  const applyCloud = useCallback((seq: number, status: CloudSessionStatus) => {
    if (seq !== bootSeq.current) return;
    if (!status.sessionId || (status.linked && (!status.cloudUrl || !status.user || status.userId !== status.user.id))) {
      throw new Error("本机引擎未返回有效的云账号身份，请更新桌面端后重试");
    }
    forgetLegacyCloudCache();
    const changed = loginId.current !== status.sessionId;
    loginId.current = status.sessionId;
    const account = status.linked && status.user
      ? { user: status.user, cloudUrl: status.cloudUrl, sessionId: status.sessionId } : null;
    setSession(account);
    setPhase(account ? "authenticated" : "login");
    setError(status.state === "expired" ? "云账号已失效，请重新登录" : null);
    if (changed) notifyCloudChanged();
  }, []);

  const syncCloud = useCallback(async (seq: number) => {
    const status = await daemonRpc.request<CloudSessionStatus>("cloud.status");
    applyCloud(seq, status);
  }, [applyCloud]);

  const replaceCloud = useCallback(async (cloudUrl: string, next: CloudSession | null) => {
    const seq = ++bootSeq.current;
    if (!loginId.current) throw new Error("请等待本机引擎连接完成");
    const status = await daemonRpc.request<CloudSessionStatus>("cloud.session", {
      cloudUrl, session: next, expectedSessionId: loginId.current
    });
    applyCloud(seq, status);
  }, [applyCloud]);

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

    // This event carries no user data. Always re-read the current identity.
    const unsubscribeCloud = daemonRpc.onEvent(event => {
      if (event.type !== "cloud.changed" || daemonRpc.getState() !== "open") return;
      const seq = ++bootSeq.current;
      void syncCloud(seq).catch(err => {
        if (seq !== bootSeq.current) return;
        setSession(null);
        setError(friendlyAuthError(err));
        setPhase("offline");
      });
    });

    // 订阅前可能已经连上或已失败（StrictMode 二次挂载 / 热更新）
    const current = daemonRpc.getDetail();
    setConnDetail(current);
    if (current.state === "open") void bootstrap();
    else if (current.state === "failed") setPhase("offline");

    return () => {
      unsubscribe();
      unsubscribeCloud();
      bootSeq.current++;
      clearOfflineTimer();
    };
  }, [bootstrap, syncCloud]);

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
      await replaceCloud("", null);
    } catch (err) {
      setError(friendlyAuthError(err));
      await bootstrap();
    } finally {
      setBusy(false);
    }
  }, [replaceCloud, bootstrap]);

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
  const browserFlowRef = useRef<AbortController | null>(null);
  useEffect(() => () => browserFlowRef.current?.abort(), []);

  const startBrowserLogin = useCallback(async (provider: string) => {
    if (browserFlowRef.current) return;
    const flow = new AbortController();
    browserFlowRef.current = flow;
    setError(null);
    setBrowserError(null);
    setBrowserWaiting("starting");
    const base = loadPrefs().cloudRelayUrl;
    const expected = loginId.current;
    try {
      const session = await runBrowserLogin(base, provider, flow.signal, setBrowserWaiting);
      if (flow.signal.aborted || !session || expected !== loginId.current) return;
      await replaceCloud(base, session);
    } catch (err) {
      if (!flow.signal.aborted) setBrowserError(err instanceof Error ? err.message : "登录失败，请重试");
    } finally {
      if (browserFlowRef.current === flow) {
        browserFlowRef.current = null;
        setBrowserWaiting(null);
      }
    }
  }, [replaceCloud]);

  const cancelBrowserLogin = useCallback(() => {
    browserFlowRef.current?.abort();
    browserFlowRef.current = null;
    setBrowserWaiting(null);
  }, []);

  /** 桌面端内邮箱 / 手机号验证码登录成功：取消未完成浏览器轮询并同步给本机引擎 */
  const completeCodeLogin = useCallback(async (nextSession: CloudSession, base: string) => {
    cancelBrowserLogin();
    setBrowserError(null);
    setError(null);
    await replaceCloud(base, nextSession);
  }, [cancelBrowserLogin, replaceCloud]);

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
