import { CloudSessionSchema, type CloudSession } from "@myagent/protocol-sdk";
import {
  cancelDesktopOAuth, CloudHttpError, isMockPreview, openExternal, pollDesktopOAuth, startDesktopOAuth
} from "./cloud-client";

export type BrowserLoginState = "starting" | "waiting" | "retrying";

const POLL_MS = 1_500;
const NETWORK_ERROR = "暂时无法连接登录服务，请检查网络或系统代理后重新登录";

function serviceError(err: CloudHttpError) {
  return new Error(`登录服务请求失败（HTTP ${err.status}），请重新登录`);
}

export async function runBrowserLogin(
  base: string,
  provider: string,
  signal: AbortSignal,
  onState: (state: BrowserLoginState) => void
): Promise<CloudSession | null> {
  // 只重试同一授权的查询。重复发起授权会让浏览器和桌面端等待不同的会话。
  const { flowId, authUrl } = await startDesktopOAuth(base, provider).catch((err) => {
    throw err instanceof CloudHttpError ? serviceError(err) : new Error(NETWORK_ERROR);
  });
  const cancel = () => void cancelDesktopOAuth(base, flowId);
  if (signal.aborted) {
    cancel();
    return null;
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const deadline = Date.now() + 5 * 60_000;
    if (!isMockPreview) {
      await openExternal(authUrl).catch(() => {
        cancel();
        throw new Error("无法打开系统浏览器，请检查默认浏览器设置后重试");
      });
    }
    if (signal.aborted) return null;
    onState("waiting");
    let failures = 0;
    while (Date.now() < deadline) {
      const delay = Math.min(POLL_MS * 2 ** failures, 8_000, deadline - Date.now());
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (signal.aborted) return null;
      if (Date.now() >= deadline) break;
      let result;
      try {
        result = await pollDesktopOAuth(base, flowId, deadline - Date.now());
      } catch (err) {
        if (signal.aborted) return null;
        // Tauri 的网络异常可能直接是带 flow_id 的字符串，不能透传给登录页。
        if (err instanceof CloudHttpError && err.status && err.status < 500 && ![408, 429].includes(err.status)) {
          throw serviceError(err);
        }
        if (++failures === 1) onState("retrying");
        continue;
      }
      if (signal.aborted) return null;
      if (result?.status === "expired") throw new Error("浏览器授权已失效，请重新登录");
      if (result?.status === "success") {
        const session = CloudSessionSchema.safeParse(result.session);
        if (session.success) return session.data;
      }
      if (result?.status !== "pending") throw new Error("登录服务返回异常，请重新登录");
      if (failures) onState("waiting");
      failures = 0;
    }
    throw new Error(failures ? NETWORK_ERROR : "浏览器授权超时（5 分钟），请重新发起");
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
