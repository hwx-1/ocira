import { describe, expect, it } from "vitest";
import type { ChatSessionInfo, ProjectInfo, TaskSummary } from "@myagent/protocol-sdk";
import { buildSettingsManifest, parseSettingsPreview } from "./ImportSection";

describe("settings import and manifest export", () => {
  it("rejects invalid JSON and nonobjects before opening an import preview", () => {
    for (const raw of ["broken", "null", "[]", "42"]) expect(() => parseSettingsPreview(raw)).toThrow();
    expect(parseSettingsPreview("{}")).toEqual({});
    expect(parseSettingsPreview('{"worktrees":{"keep":2}}')).toEqual({ worktrees: { keep: 2 } });
  });
  it("exports an explicit index, never prompts, derived conversation titles, or additional fields", () => {
    const projects = [{ name: "project", path: "/repo", privateContents: "not included" }] as unknown as ProjectInfo[];
    const tasks = [{ id: "task", title: "sensitive title", prompt: "a prompt", workspacePath: "/repo", status: "completed" }] as TaskSummary[];
    const chats = [{ id: "chat", title: "message text", projectPath: "/repo", messageCount: 1, messages: ["details"] }] as unknown as ChatSessionInfo[];
    const manifest = buildSettingsManifest(projects, tasks, chats);
    expect(manifest).toMatchObject({ limitPerList: 500, projects: [{ name: "project", path: "/repo" }],
      tasks: [{ id: "task", status: "completed" }], chatSessions: [{ id: "chat", messageCount: 1 }] });
    expect(JSON.stringify(manifest)).not.toMatch(/sensitive title|a prompt|message text|privateContents|details/);
  });
});
