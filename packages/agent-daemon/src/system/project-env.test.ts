import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnSync, getSettings } = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  getSettings: vi.fn()
}));
vi.mock("node:child_process", () => ({ spawnSync }));
vi.mock("./settings.js", () => ({ engineSettings: { get: getSettings } }));
vi.mock("../sandbox/pty-runner.js", () => ({ buildChildEnv: () => ({}) }));
import { runProjectEnv } from "./project-env.js";

const root = path.resolve("registered");
const alternate = path.resolve("worktrees", "task-abc");
const nested = path.join(root, "frontend");

beforeEach(() => {
  vi.clearAllMocks();
  spawnSync.mockReturnValue({ stdout: "ready", stderr: "", status: 0 });
  getSettings.mockReturnValue({
    environment: { projects: {
      [root]: { setup: "root setup", timeoutMs: 5000 },
      [nested]: { setup: "frontend setup", timeoutMs: 7000 }
    } }
  });
});

describe("configured project setup", () => {
  it("uses the original project to find the setup and launches in the real external worktree", () => {
    expect(runProjectEnv(alternate, path.join(nested, "src"))).toEqual({ ok: true, output: "ready", projectPath: nested });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(["frontend setup"]),
      expect.objectContaining({ cwd: alternate, timeout: 7000 }));
  });

  it("does not match a different project by raw string prefix", () => {
    expect(runProjectEnv(alternate, root + "-other")).toEqual({ ok: true, output: "", projectPath: null });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("returns a failed task-preparation result on a non-zero exit", () => {
    spawnSync.mockReturnValue({ stdout: "", stderr: "setup failed", status: 2 });
    expect(runProjectEnv(alternate, root)).toEqual({ ok: false, projectPath: root, output: "setup failed", reason: "退出码 2" });
  });
});
