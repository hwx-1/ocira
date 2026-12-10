import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as WebBrowser from "expo-web-browser";
import { CloudApi, type OAuthProvider } from "../lib/cloud-api";
import type { CloudSession } from "../lib/types";

interface SessionContextValue {
  /** 启动时的存储读取是否已完成 */
  ready: boolean;
  session: CloudSession | null;
  api: CloudApi;
  sendCode: (email: string) => Promise<void>;
  login: (email: string, code: string) => Promise<void>;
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

  useEffect(() => {
    const off = api.onSessionChange(setSession);
    void api
      .hydrate()
      .then(() => {
        setSession(api.getSession());
      })
      .finally(() => setReady(true));
    return off;
  }, [api]);

  const sendCode = useCallback((email: string) => api.sendLoginCode(email), [api]);
  const login = useCallback(
    async (email: string, code: string) => {
      await api.loginWithEmailCode(email, code);
    },
    [api]
  );
  const logout = useCallback(() => api.logout(), [api]);

  const loginWithProvider = useCallback(
    async (provider: OAuthProvider) => {
      const { flowId, authUrl } = await api.startOAuth(provider);
      // 浏览器要等用户手动关闭才 resolve，这里不 await，靠轮询拿结果
      const browser = WebBrowser.openBrowserAsync(authUrl, { enableBarCollapsing: true });
      const deadline = Date.now() + 5 * 60_000;
      try {
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const result = await api.pollOAuth(flowId);
          if (result.status === "success" && result.session) return;
          if (result.status === "expired") throw new Error("授权已过期，请重新发起");
        }
        throw new Error("授权超时（5 分钟），请重新发起");
      } finally {
        void browser.catch(() => undefined);
        await WebBrowser.dismissBrowser().catch(() => undefined);
        await api.cancelOAuth(flowId);
      }
    },
    [api]
  );

  const value = useMemo<SessionContextValue>(
    () => ({ ready, session, api, sendCode, login, loginWithProvider, logout }),
    [ready, session, api, sendCode, login, loginWithProvider, logout]
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession 必须在 SessionProvider 内使用");
  return value;
}
