import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { runConfiguredCommand, getSettings } = vi.hoisted(() => ({
  runConfiguredCommand: vi.fn(),
  getSettings: vi.fn()
}));
vi.mock("../sandbox/configured-command.js", () => ({ runConfiguredCommand }));
vi.mock("./settings.js", () => ({ engineSettings: { get: getSettings } }));
import { runProjectEnv } from "./project-env.js";

const root = path.resolve("registered");
const alternate = path.resolve("worktrees", "task-abc");
const nested = path.join(root, "frontend");

beforeEach(() => {
  vi.clearAllMocks();
  runConfiguredCommand.mockResolvedValue({ ok: true, output: "ready" });
  getSettings.mockReturnValue({
    sandbox: { mode: "full-access", allowNetwork: true },
    environment: { projects: {
      [root]: { setup: "root setup", timeoutMs: 5000 },
      [nested]: { setup: "frontend setup", timeoutMs: 7000 }
    } }
  });
});

describe("configured project setup", () => {
  it("uses the original project to find the setup and launches in the real external worktree", async () => {
    expect(await runProjectEnv(alternate, path.join(nested, "src"))).toEqual({ ok: true, output: "ready", projectPath: nested });
    expect(runConfiguredCommand).toHaveBeenCalledTimes(1);
    expect(runConfiguredCommand).toHaveBeenCalledWith(getSettings().sandbox, alternate, "frontend setup", 7000, undefined);
  });

  it("does not match a different project by raw string prefix", async () => {
    expect(await runProjectEnv(alternate, root + "-other")).toEqual({ ok: true, output: "", projectPath: null });
    expect(runConfiguredCommand).not.toHaveBeenCalled();
  });

  it("returns a failed task-preparation result on a non-zero exit", async () => {
    runConfiguredCommand.mockResolvedValue({ ok: false, output: "setup failed", reason: "退出码 2" });
    expect(await runProjectEnv(alternate, root)).toEqual({ ok: false, projectPath: root, output: "setup failed", reason: "退出码 2" });
  });
});
