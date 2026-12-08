import { useCallback, useEffect, useRef, useState } from "react";
import {
  AUTH_RPC_ERRORS,
  type AuthSession,
  type AuthStatusResult,
  type AuthVerifyResult
} from "@myagent/protocol-sdk";
import { daemonRpc, RpcError, type ConnectionState } from "../lib/daemon-rpc";
import { clearSession, DEVICE_NAME, loadSession, saveSession, type StoredSession } from "../lib/auth-storage";

/**
 * 登录状态机：
 * connecting（连接引擎中）-> setup（首次设置密码）/ login（输入密码）-> authenticated
 * 引擎长时间未就绪则进入 offline，可手动重试。
 * 已登录状态下断线不丢会话：重连成功后自动用本地 Token 续期验证。
 */
export type AuthPhase = "connecting" | "offline" | "setup" | "login" | "authenticated";

const OFFLINE_AFTER_MS = 10_000;

function friendlyAuthError(err: unknown): string {
  if (err instanceof RpcError) {
    switch (err.code) {
      case AUTH_RPC_ERRORS.INVALID_CREDENTIALS:
        return "访问密码错误，请重试";
      case AUTH_RPC_ERRORS.RATE_LIMITED:
        return err.message;
      case AUTH_RPC_ERRORS.ALREADY_INITIALIZED:
        return "访问密码已被设置，请直接登录";
      case AUTH_RPC_ERRORS.NOT_INITIALIZED:
        return "尚未设置访问密码，请先完成初始化";
      case -32602:
        return "密码格式不符合要求（8~128 位）";
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export function useDaemonAuth() {
  const [phase, setPhase] = useState<AuthPhase>("connecting");
  const [connState, setConnState] = useState<ConnectionState>(daemonRpc.getState());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<StoredSession | null>(loadSession());
  const offlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bootSeq = useRef(0);

  const bootstrap = useCallback(async () => {
    const seq = ++bootSeq.current;
    try {
      const status = await daemonRpc.request<AuthStatusResult>("auth.status");
      if (seq !== bootSeq.current) return;

      if (!status.initialized) {
        setPhase("setup");
        return;
      }
      const saved = loadSession();
      if (saved) {
        const verified = await daemonRpc.request<AuthVerifyResult>("auth.verify", { token: saved.token });
        if (seq !== bootSeq.current) return;
        if (verified.valid) {
          setSession(saved);
          setPhase("authenticated");
          return;
        }
        clearSession();
        setSession(null);
      }
      setPhase("login");
    } catch (err) {
      if (seq !== bootSeq.current) return;
      // 引擎刚就绪时偶发请求失败：回到连接态等待下一轮重连
      setError(friendlyAuthError(err));
      setPhase("connecting");
    }
  }, []);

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
    // 订阅前可能已经连上（StrictMode 二次挂载 / 热更新），补一次引导
    if (daemonRpc.getState() === "open") void bootstrap();
    return () => {
      unsubscribe();
      if (offlineTimer.current) {
        clearTimeout(offlineTimer.current);
        offlineTimer.current = null;
      }
    };
  }, [bootstrap]);

  const setup = useCallback(async (password: string) => {
    setBusy(true);
    setError(null);
    try {
      const result = await daemonRpc.request<AuthSession>("auth.setup", { password, deviceName: DEVICE_NAME });
      saveSession(result);
      setSession(result);
      setPhase("authenticated");
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const login = useCallback(async (password: string) => {
    setBusy(true);
    setError(null);
    try {
      const result = await daemonRpc.request<AuthSession>("auth.login", { password, deviceName: DEVICE_NAME });
      saveSession(result);
      setSession(result);
      setPhase("authenticated");
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const logout = useCallback(async () => {
    setBusy(true);
    try {
      const current = loadSession();
      if (current) {
        await daemonRpc.request("auth.logout", { token: current.token }).catch(() => undefined);
      }
    } finally {
      clearSession();
      setSession(null);
      setError(null);
      setPhase("login");
      setBusy(false);
    }
  }, []);

  const retryConnect = useCallback(() => {
    setPhase("connecting");
    daemonRpc.retryNow();
  }, []);

  return { phase, connState, busy, error, session, setup, login, logout, retryConnect };
}