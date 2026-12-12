import { describe, expect, it } from "vitest";
import { RemoteScreenSessionManager } from "./remote-screen-session.js";

describe("RemoteScreenSessionManager", () => {
  it("区分 view 与 control 权限，撤销后立即失效", () => {
    const mgr = new RemoteScreenSessionManager();
    let endedReason = "";
    const info = mgr.grantSession({
      clientKey: "pair_1",
      mode: "view",
      durationMinutes: 15,
      frontApp: "com.apple.Safari",
      onEnded: (_, reason) => {
        endedReason = reason;
      }
    });

    expect(info.active).toBe(true);
    expect(info.mode).toBe("view");
    expect(mgr.hasPermission("pair_1", "view")).toBe(true);
    expect(mgr.hasPermission("pair_1", "control")).toBe(false);
    expect(mgr.hasPermission("pair_other", "view")).toBe(false);

    mgr.revokeSession("pair_1", "revoked");
    expect(endedReason).toBe("revoked");
    expect(mgr.getStatus("pair_1").active).toBe(false);
    expect(mgr.hasPermission("pair_1", "view")).toBe(false);
  });

  it("未授权拒绝启动推流；已授权按序推帧且断线后自动停流", async () => {
    const mgr = new RemoteScreenSessionManager();
    expect(() => {
      mgr.startStream({
        clientKey: "pair_2",
        captureFrame: async () => {
          throw new Error("should not run");
        },
        onFrame: () => {}
      });
    }).toThrow(/未授权/);

    mgr.grantSession({
      clientKey: "pair_2",
      mode: "control",
      durationMinutes: 5,
      onEnded: () => {}
    });
    expect(mgr.hasPermission("pair_2", "control")).toBe(true);

    const frames: number[] = [];
    mgr.startStream({
      clientKey: "pair_2",
      options: { fps: 3 },
      captureFrame: async () => ({
        dataUrl: "data:image/jpeg;base64,AA==",
        width: 800,
        height: 500,
        logicalWidth: 1600,
        logicalHeight: 1000,
        frontApp: "com.apple.Terminal",
        capturedAt: Date.now()
      }),
      onFrame: (frame) => frames.push(frame.seq)
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(frames.length).toBeGreaterThanOrEqual(1);
    expect(mgr.getStatus("pair_2").streaming).toBe(true);

    mgr.onClientDisconnect("pair_2");
    expect(mgr.getStatus("pair_2").streaming).toBe(false);
    expect(mgr.getStatus("pair_2").active).toBe(true);

    mgr.revokeAll();
  });
});
