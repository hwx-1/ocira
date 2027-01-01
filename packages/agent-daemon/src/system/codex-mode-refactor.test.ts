import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_SETTINGS, effectiveApprovalPolicy } from "@myagent/protocol-sdk";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-codex-refactor-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "daemon.db");

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Codex-mode refactor defaults, workspace artifact delivery, and real-time fs sync", () => {
  it("defaults engine settings to Codex-like workspace-auto and workspace artifact delivery", () => {
    expect(DEFAULT_ENGINE_SETTINGS.sandbox.mode).toBe("workspace-write");
    expect(DEFAULT_ENGINE_SETTINGS.approval.policy).toBe("workspace-auto");
    expect(DEFAULT_ENGINE_SETTINGS.artifacts).toEqual({
      deliveryMode: "workspace",
      workspaceDir: "artifacts",
      autoReveal: true
    });
    expect(effectiveApprovalPolicy("read-only", "workspace-auto")).toBe("by-risk");
    expect(effectiveApprovalPolicy("full-access", "workspace-auto")).toBe("local-auto");
  });

  it("writes generated artifacts directly into workspace with path safety and persists workspace metadata", async () => {
    const { saveDocumentArtifact, attachmentInfo } = await import("./attachments.js");
    const { daemonDb } = await import("../db/sqlite.js");
    const workspace = fs.mkdtempSync(path.join(home, "proj-"));
    const writtenEvents: Array<{ fullPath: string; relativePath: string; created: boolean }> = [];

    const first = saveDocumentArtifact(Buffer.from("# 架构设计\n正文"), "架构设计", "md", {
      workspaceRoot: workspace,
      workspaceDir: "artifacts",
      onWritten: (info) => writtenEvents.push(info)
    });
    expect(first.savedToWorkspace).toBe(true);
    expect(first.relativePath).toBe("artifacts/架构设计.md");
    expect(first.workspacePath).toBe(path.join(fs.realpathSync.native(workspace), "artifacts", "架构设计.md"));
    expect(fs.readFileSync(first.workspacePath!, "utf8")).toBe("# 架构设计\n正文");
    expect(writtenEvents).toHaveLength(1);
    expect(writtenEvents[0]).toMatchObject({ relativePath: "artifacts/架构设计.md", created: true });

    // 持久化的附件记录保留 workspacePath / relativePath
    const reloaded = attachmentInfo(daemonDb.getAttachment(first.id)!);
    expect(reloaded.savedToWorkspace).toBe(true);
    expect(reloaded.relativePath).toBe("artifacts/架构设计.md");
    expect(reloaded.workspacePath).toBe(first.workspacePath);

    // 同名未指定 outputPath 时自动去重，避免静默覆盖已有产物
    const second = saveDocumentArtifact(Buffer.from("# 第二版\n"), "架构设计", "md", {
      workspaceRoot: workspace,
      workspaceDir: "artifacts"
    });
    expect(second.relativePath).toBe("artifacts/架构设计-2.md");
    expect(fs.readFileSync(second.workspacePath!, "utf8")).toBe("# 第二版\n");

    // 显式指定 outputPath 写入项目内任意安全相对路径
    const explicit = saveDocumentArtifact(Buffer.from("# Spec"), "ignored", "md", {
      workspaceRoot: workspace,
      outputPath: "docs/api-spec.md"
    });
    expect(explicit.relativePath).toBe("docs/api-spec.md");
    expect(fs.readFileSync(path.join(workspace, "docs", "api-spec.md"), "utf8")).toBe("# Spec");

    // 拦截路径穿越和受保护目录（.git）
    expect(() =>
      saveDocumentArtifact(Buffer.from("bad"), "x", "md", {
        workspaceRoot: workspace,
        outputPath: "../escape.md"
      })
    ).toThrow(/越出/);
    expect(() =>
      saveDocumentArtifact(Buffer.from("bad"), "x", "md", {
        workspaceRoot: workspace,
        outputPath: ".git/hook.md"
      })
    ).toThrow(/受保护目录/);
  });

  it("emits onWritten callback immediately when workspaceWriter applies an Agent edit", async () => {
    const { workspaceWriter } = await import("../sandbox/workspace-writer.js");
    const workspace = fs.mkdtempSync(path.join(home, "writer-"));
    const rootReal = fs.realpathSync.native(workspace);
    const fullPath = path.join(rootReal, "src", "hello.ts");
    const onWritten = vi.fn();

    const writer = workspaceWriter(
      "task_live_sync",
      {
        approve: async () => ({ approved: true, humanReviewed: true }),
        access: () => "allowed",
        preflightFailure: () => undefined,
        onWritten
      },
      false
    );

    const created = await writer.write(
      { root: { name: "proj", path: rootReal, role: "primary" }, fullPath },
      "src/hello.ts",
      "create file",
      { kind: "file", content: "export const v = 1;\n" }
    );
    expect(created).toMatchObject({ status: "applied" });
    expect(onWritten).toHaveBeenCalledWith({
      fullPath,
      rootPath: rootReal,
      relativePath: "src/hello.ts",
      created: true
    });

    const updated = await writer.write(
      { root: { name: "proj", path: rootReal, role: "primary" }, fullPath },
      "src/hello.ts",
      "update file",
      { kind: "file", content: "export const v = 2;\n" }
    );
    expect(updated).toMatchObject({ status: "applied" });
    expect(onWritten).toHaveBeenLastCalledWith({
      fullPath,
      rootPath: rootReal,
      relativePath: "src/hello.ts",
      created: false
    });
  });

  it("lists external openers cleanly without throwing", async () => {
    const { listExternalOpeners } = await import("./fs-ops.js");
    const openers = listExternalOpeners();
    expect(Array.isArray(openers)).toBe(true);
    expect(openers.length).toBeGreaterThan(0);
    for (const item of openers) {
      expect(typeof item.id).toBe("string");
      expect(typeof item.name).toBe("string");
      expect(["editor", "file-manager", "terminal"]).toContain(item.kind);
    }
  });
});
