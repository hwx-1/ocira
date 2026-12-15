import { afterEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  isTauri: vi.fn(),
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn()
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: mocked.isTauri }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: mocked.isPermissionGranted,
  requestPermission: mocked.requestPermission,
  sendNotification: mocked.sendNotification
}));
import { deliverDesktopNotification, notificationAccess, requestNotificationPermission, supportsNotifications } from "./desktop-notifications";

function browserAccess(permission: NotificationPermission) {
  const send = vi.fn();
  class BrowserNotification {
    static permission = permission;
    static requestPermission = vi.fn(async () => permission);
    constructor(title: string, options: NotificationOptions) { send(title, options); }
  }
  vi.stubGlobal("Notification", BrowserNotification);
  return send;
}

describe("notification capability and permission", () => {
  afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

  it("distinguishes default, denied and granted browser state; reports submission, not eventual delivery", async () => {
    vi.stubGlobal("Notification", undefined);
    expect(supportsNotifications()).toBe(false);
    expect(await deliverDesktopNotification("test", "body")).toBe(false);
    browserAccess("default");
    expect(await notificationAccess()).toBe("prompt");
    const denied = browserAccess("denied");
    expect(await notificationAccess()).toBe("denied");
    expect(await deliverDesktopNotification("test", "body")).toBe(false);
    expect(denied).not.toHaveBeenCalled();
    const allowed = browserAccess("granted");
    expect(await deliverDesktopNotification("test", "body")).toBe(true);
    expect(allowed).toHaveBeenCalledWith("test", { body: "body" });
  });

  it("uses native permission and submission and does not silently submit with revoked access", async () => {
    const browserSend = browserAccess("default");
    mocked.isTauri.mockReturnValue(true);
    mocked.isPermissionGranted.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mocked.requestPermission.mockResolvedValue("granted");
    expect(await requestNotificationPermission()).toBe(true);
    expect(await deliverDesktopNotification("test", "body")).toBe(true);
    expect(await deliverDesktopNotification("test", "body")).toBe(false);
    expect(mocked.sendNotification).toHaveBeenCalledTimes(1);
    expect(mocked.sendNotification).toHaveBeenCalledWith({ title: "test", body: "body" });
    expect(browserSend).not.toHaveBeenCalled();
  });
});
