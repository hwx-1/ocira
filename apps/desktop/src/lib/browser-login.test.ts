import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBrowserLogin } from "./browser-login";
import { cancelDesktopOAuth, CloudHttpError, openExternal, pollDesktopOAuth, startDesktopOAuth } from "./cloud-client";

vi.mock("./cloud-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("./cloud-client")>(),
  startDesktopOAuth: vi.fn(),
  openExternal: vi.fn(),
  pollDesktopOAuth: vi.fn(),
  cancelDesktopOAuth: vi.fn()
}));

const base = "https://relay.example";
const flow = { flowId: "private-flow", authUrl: "https://app.example/login" };
const networkError = `error sending request for url (${base}/desktop-poll?flow_id=${flow.flowId})`;
const session = {
  user: { id: "demo", email: "", emailVerified: false, displayName: "demo", createdAt: 1 },
  accessToken: "access", refreshToken: "refresh", accessExpiresAt: 100, refreshExpiresAt: 200
};
const poll = vi.mocked(pollDesktopOAuth);

function login() {
  const controller = new AbortController();
  const state = vi.fn();
  const result = runBrowserLogin(base, "web", controller.signal, state);
  return { controller, state, result };
}

describe("browser login polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(startDesktopOAuth).mockResolvedValue(flow);
    vi.mocked(openExternal).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("keeps the same authorization through Tauri errors and temporary HTTP failures, then resumes normal polling", async () => {
    poll.mockRejectedValueOnce(networkError)
      .mockRejectedValueOnce(new CloudHttpError("gateway", undefined, 502))
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "success", session });
    const { result, state } = login();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(poll).toHaveBeenCalledTimes(3);
    expect(state.mock.calls.flat()).toEqual(["waiting", "retrying", "waiting"]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await result).toEqual(session);
    expect(startDesktopOAuth).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(poll.mock.calls.every(([url, id]) => url === base && id === flow.flowId)).toBe(true);
  });

  it("stops on a permanent HTTP error without exposing the URL", async () => {
    poll.mockRejectedValue(new CloudHttpError(networkError, undefined, 403));
    const check = expect(login().result).rejects.toThrow(/^登录服务请求失败（HTTP 403），请重新登录$/);
    await vi.runAllTimersAsync();
    await check;
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("does not retry an expired flow", async () => {
    poll.mockResolvedValue({ status: "expired" });
    const check = expect(login().result).rejects.toThrow("已失效");
    await vi.runAllTimersAsync();
    await check;
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("stops retrying at five minutes and presents a safe connection error", async () => {
    poll.mockRejectedValue(new Error(networkError));
    const check = expect(login().result).rejects.toThrow(/^暂时无法连接登录服务，请检查网络或系统代理后重新登录$/);
    await vi.advanceTimersByTimeAsync(300_000);
    await check;
    expect(poll.mock.calls.length).toBeLessThan(45);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a successful response that arrived after cancellation", async () => {
    let finish!: () => void;
    poll.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ status: "success", session });
    }));
    const { result, controller } = login();
    await vi.advanceTimersByTimeAsync(1_500);
    controller.abort();
    finish();
    expect(await result).toBeNull();
    expect(cancelDesktopOAuth).toHaveBeenCalledWith(base, flow.flowId);
  });

  it("cancels a late start without opening a browser", async () => {
    const { result, controller } = login();
    controller.abort();
    expect(await result).toBeNull();
    expect(cancelDesktopOAuth).toHaveBeenCalledWith(base, flow.flowId);
    expect(openExternal).not.toHaveBeenCalled();
  });
});
