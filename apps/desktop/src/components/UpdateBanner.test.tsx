import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkUpdateActivity, requestDesktopRelaunch } from "./UpdateBanner";
import { zh } from "../locales/zh";
import { en } from "../locales/en";

describe("desktop update relaunch", () => {
  it("checks again after download and warns only while the engine is working", async () => {
    const read = vi.fn().mockResolvedValueOnce({ updateBusy: false }).mockResolvedValueOnce({ updateBusy: true });
    expect(await checkUpdateActivity(read)).toBeNull();
    expect(await checkUpdateActivity(read)).toBe("update.workActive");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not mistake a disconnected, older or unresponsive engine for an idle one", async () => {
    expect(await checkUpdateActivity(async () => ({}))).toBe("update.stateUnknown");
    expect(await checkUpdateActivity(async () => { throw new Error("offline"); })).toBe("update.stateUnknown");
    vi.useFakeTimers();
    try {
      const stalled = checkUpdateActivity(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(3000);
      expect(await stalled).toBe("update.stateUnknown");
    } finally { vi.useRealTimers(); }
  });

  it("delegates restart to the native relaunch_desktop_app command", async () => {
    const invoker = vi.fn(async (_cmd: string) => {});
    await requestDesktopRelaunch(invoker);
    expect(invoker).toHaveBeenCalledTimes(1);
    expect(invoker).toHaveBeenCalledWith("relaunch_desktop_app");
  });

  it("propagates native relaunch errors so the banner can surface them", async () => {
    const invoker = vi.fn(async (_cmd: string): Promise<void> => {
      throw new Error("helper handshake failed");
    });
    await expect(requestDesktopRelaunch(invoker)).rejects.toThrow("helper handshake failed");
  });

  it("no longer depends on @tauri-apps/plugin-process anywhere in the update path", () => {
    const lib = fs.readFileSync(path.join(import.meta.dirname, "../lib/desktop-update.ts"), "utf8");
    const banner = fs.readFileSync(path.join(import.meta.dirname, "UpdateBanner.tsx"), "utf8");
    expect(lib).not.toContain("@tauri-apps/plugin-process");
    expect(banner).not.toContain("@tauri-apps/plugin-process");
    expect(lib).toContain("relaunch_desktop_app");
    expect(zh["update.restarting"]).toBeTruthy();
    expect(en["update.restarting"]).toBeTruthy();
  });
});
