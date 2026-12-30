import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { requestDesktopRelaunch } from "./UpdateBanner";
import { zh } from "../locales/zh";
import { en } from "../locales/en";

describe("desktop update relaunch", () => {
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

  it("no longer depends on @tauri-apps/plugin-process anywhere in UpdateBanner", () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "UpdateBanner.tsx"), "utf8");
    expect(source).not.toContain("@tauri-apps/plugin-process");
    expect(source).toContain("relaunch_desktop_app");
    expect(zh["update.restarting"]).toBeTruthy();
    expect(en["update.restarting"]).toBeTruthy();
  });
});
