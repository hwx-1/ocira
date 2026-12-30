import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as WebBrowser from "expo-web-browser";
import { AppState, Platform } from "react-native";
import { CloudApi, type OAuthProvider } from "../network/cloud-api";
import { oauthBrowserLifecycle } from "../account/login-flow";
import type { CloudSession } from "../lib/types";

interface SessionContextValue {
  /** 启动时的存储读取是否已完成 */
  ready: boolean;
  retryRestore: (() => void) | null;
  session: CloudSession | null;
  api: CloudApi;
  sendCode: (email: string) => Promise<void>;
  login: (email: string, code: string) => Promise<void>;
  sendPhoneCode: (phone: string) => Promise<void>;
  loginWithPhone: (phone: string, code: string) => Promise<void>;
  /** 唤起系统浏览器完成 GitHub / Google 授权，成功后自动落盘会话 */
  loginWithProvider: (provider: OAuthProvider) => Promise<void>;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const apiRef = useRef<CloudApi>(new CloudApi());
  const api = apiRef.current;
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<CloudSession | null>(null);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const retryRestore = useCallback(() => setRestoreFailed(false), []);

  useEffect(() => {
    if (restoreFailed) {
      const subscription = AppState.addEventListener("change", state => {
        if (state === "active") retryRestore();
      });
      return () => subscription.remove();
    }
    let active = true;
    const off = api.onSessionChange(setSession);
    void api
      .hydrate()
      .then(() => {
        if (!active) return;
        setSession(api.getSession());
        setReady(true);
      })
      .catch(() => {
        if (!active) return;
        if (Platform.OS === "ios") setRestoreFailed(true);
        else setReady(true);
      });
    return () => { active = false; off(); };
  }, [api, restoreFailed, retryRestore]);

  const sendCode = useCallback((email: string) => api.sendLoginCode(email), [api]);
  const login = useCallback(
    async (email: string, code: string) => {
      await api.loginWithEmailCode(email, code);
    },
    [api]
  );
  const sendPhoneCode = useCallback((phone: string) => api.sendPhoneCode(phone), [api]);
  const loginWithPhone = useCallback(
    async (phone: string, code: string) => {
      await api.loginWithPhoneCode(phone, code);
    },
    [api]
  );
  const logout = useCallback(() => api.logout(), [api]);

  const loginWithProvider = useCallback(
    async (provider: OAuthProvider) => {
      const { flowId, authUrl } = await api.startOAuth(provider);
      // Android 返回 opened 不意味着用户关了浏览器；iOS 的 cancel/dismiss 才结束轮询。
      let closed = false;
      let browserError: unknown;
      let wakePoll: (() => void) | undefined;
      let browserState = { leftApp: false, returnDeadline: null as number | null };
      // Custom Tabs reports "opened" immediately on Android, with no close callback.
      // Once the app returns, allow the relay a short grace period to finish exchanging the code.
      const lifecycle = (Platform.OS === "android" || (Platform.OS as string) === "harmony") ? AppState.addEventListener("change", (state) => {
        const previous = browserState;
        browserState = oauthBrowserLifecycle(previous, state);
        if (browserState.returnDeadline !== null && previous !== browserState) wakePoll?.();
      }) : undefined;
      void Promise.resolve().then(() =>
        WebBrowser.openBrowserAsync(authUrl, { enableBarCollapsing: true })
      ).then((result) => {
        closed = result.type === "cancel" || result.type === "dismiss";
        if (closed) wakePoll?.();
      }, (error: unknown) => {
        closed = true;
        browserError = error;
        wakePoll?.();
      });
      const deadline = Date.now() + 5 * 60_000;
      let succeeded = false;
      try {
        while (Date.now() < deadline) {
          if (!closed) {
            await new Promise<void>((resolve) => {
              const finish = () => { clearTimeout(timer); wakePoll = undefined; resolve(); };
              const timer = setTimeout(finish, 1500);
              wakePoll = finish;
            });
          }
          if (browserError) throw browserError;
          const finalPoll = closed || (browserState.returnDeadline !== null && Date.now() >= browserState.returnDeadline);
          const result = await api.pollOAuth(flowId);
          if (result.status === "success" && result.session) {
            succeeded = true;
            return;
          }
          if (result.status === "expired") throw new Error("授权已过期，请重新发起");
          if (finalPoll && (closed || browserState.returnDeadline !== null)) throw new Error("已取消授权");
        }
        throw new Error("授权超时（5 分钟），请重新发起");
      } finally {
        lifecycle?.remove();
        if (!closed && Platform.OS === "ios") void WebBrowser.dismissBrowser().catch(() => undefined);
        if (!succeeded) void api.cancelOAuth(flowId);
      }
    },
    [api]
  );

  const value = useMemo<SessionContextValue>(
    () => ({ ready, retryRestore: restoreFailed ? retryRestore : null, session, api, sendCode, login, sendPhoneCode, loginWithPhone, loginWithProvider, logout }),
    [ready, restoreFailed, retryRestore, session, api, sendCode, login, sendPhoneCode, loginWithPhone, loginWithProvider, logout]
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession 必须在 SessionProvider 内使用");
  return value;
}
