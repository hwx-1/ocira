import { describe, expect, it } from "vitest";
import { engineLockState } from "./engine-lock-state.js";

describe("engine lock evidence", () => {
  it("never treats occupied, unreadable or malformed ownership as stale", () => {
    expect(engineLockState(String(process.pid))).toBe("occupied");
    for (const code of ["EPERM", "EACCES", "EINVAL", "UNKNOWN"]) {
      expect(engineLockState("123", () => { throw Object.assign(new Error(), { code }); })).toBe("unknown");
    }
    for (const raw of ["", "1e3", "0", "-3", "4294967296", "{\"pid\":1}"]) {
      expect(engineLockState(raw, () => { throw new Error("must not probe"); })).toBe("unknown");
    }
  });

  it("recognizes a definite missing process without signaling it", () => {
    expect(engineLockState("123\n", pid => {
      expect(pid).toBe(123);
      throw Object.assign(new Error(), { code: "ESRCH" });
    })).toBe("stale");
  });
});
