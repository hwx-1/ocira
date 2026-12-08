import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudSession } from "@myagent/protocol-sdk";
import { daemonRpc, type ConnectionState } from "../lib/daemon-rpc";
import { cloudLogin, cloudLogout, DEVICE_NAME, loadCloudSession, notifyCloudChanged } from "../lib/cloud-client";
import { loadPrefs } from "../lib/prefs";

/**
 * 云账户登录状态机：
 * login（邮箱密码登录云端账号）-> connecting（连接云端引擎中）-> authenticated
 * 云端长时间连不上则进入 offline，可手动重试。
 * 已登录状态下断线不丢会话：重连成功后自动用云账户 Token 续期恢复。
 */
export type AuthPhase = "connecting" | "offline" | "login" | "authenticated";

const OFFLINE_AFTER_MS = 10_000;

export function useCloudAuth() {
  const [phase, setPhase] = useState<AuthPhase>(() => (loadCloudSession() ? "connecting" : "login"));
  const [connState, setConnState] = useState<ConnectionState>(daemonRpc.getState());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<CloudSession | null>(loadCloudSession());
  const offlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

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
        const current = loadCloudSession();
        if (current) {
          setSession(current);
          setPhase("authenticated");
        }
      } else if (state === "closed") {
        if (!loadCloudSession()) {
          setSession(null);
          setPhase("login");
          return;
        }
        setPhase((prev) => (prev === "authenticated" ? "connecting" : prev));
        if (!offlineTimer.current) {
          offlineTimer.current = setTimeout(() => {
            offlineTimer.current = null;
            if (daemonRpc.getState() !== "open" && loadCloudSession()) setPhase("offline");
          }, OFFLINE_AFTER_MS);
        }
      }
    });

    // 登录 / 登出 / 会话失效（设置页、传输层续期失败）统一广播：据此切换状态机
    const onCloudChanged = () => {
      const current = loadCloudSession();
      setSession(current);
      if (!current) {
        if (offlineTimer.current) {
          clearTimeout(offlineTimer.current);
          offlineTimer.current = null;
        }
        setError(null);
        setPhase("login");
      } else {
        setPhase((prev) => (prev === "login" ? "connecting" : prev));
        daemonRpc.retryNow();
      }
    };
    window.addEventListener("myagent:cloud-changed", onCloudChanged);

    // 订阅前可能已经连上（StrictMode 二次挂载 / 热更新），补一次状态同步
    if (daemonRpc.getState() === "open" && loadCloudSession()) setPhase("authenticated");
    return () => {
      unsubscribe();
      window.removeEventListener("myagent:cloud-changed", onCloudChanged);
      if (offlineTimer.current) {
        clearTimeout(offlineTimer.current);
        offlineTimer.current = null;
      }
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await cloudLogin(loadPrefs().cloudRelayUrl, email.trim(), password, DEVICE_NAME);
      setSession(next);
      setPhase("connecting");
      notifyCloudChanged();
      daemonRpc.retryNow();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const logout = useCallback(async () => {
    setBusy(true);
    try {
      const current = loadCloudSession();
      if (current) {
        await cloudLogout(loadPrefs().cloudRelayUrl, current).catch(() => undefined);
      }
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

  return { phase, connState, busy, error, session, login, logout, retryConnect };
}