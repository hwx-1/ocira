import { describe, expect, it, vi } from "vitest";
import {
  ARCHIVE_FORMAT, ARCHIVE_MAX_BYTES, ARCHIVE_VERSION, archiveFileName, parseArchiveHeader, readLocalProjectArchive
} from "./project-conversation-archive";
import { chatProjectMismatch, outgoingChatProject } from "./chat-project";

const archive = { format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, projectName: "项目甲", exportedAt: 0, conversations: [] };

describe("project archive input", () => {
  it("decodes Unicode JSON without altering the validated payload", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(archive));
    const file = { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
    expect(await readLocalProjectArchive(file)).toEqual(archive);
    expect(parseArchiveHeader(archive)).toBe(archive);
  });

  it("rejects files beyond the byte cap before reading, and invalid UTF-8", async () => {
    const read = vi.fn();
    await expect(readLocalProjectArchive({ size: ARCHIVE_MAX_BYTES + 1, arrayBuffer: read })).rejects.toThrow("4 MiB");
    expect(read).not.toHaveBeenCalled();
    const bytes = Uint8Array.of(0xff);
    await expect(readLocalProjectArchive({ size: 1, arrayBuffer: async () => bytes.buffer })).rejects.toThrow("JSON");
  });

  it("refuses incompatible schemas and sanitizes every separator in a save name", () => {
    expect(() => parseArchiveHeader({ ...archive, version: 2 })).toThrow("版本");
    expect(() => parseArchiveHeader({ ...archive, format: "editor-settings" })).toThrow("JSON");
    expect(archiveFileName(" /..\\my:project\x00 ", 0)).toBe("ocira-_.._my_project_-conversations-1970-01-01.json");
  });
});

describe("chat project binding", () => {
  it("a different open editor project cannot re-scope an existing conversation", () => {
    expect(outgoingChatProject("existing", "/other")).toBeUndefined();
    expect(outgoingChatProject(null, " /new ")).toBe("/new");
    expect(outgoingChatProject(null, "")).toBeUndefined();
  });
  it("guards destructive edit on a known mismatch without conflating path casing", () => {
    expect(chatProjectMismatch("/project/A", "/project/A/")).toBe(false);
    expect(chatProjectMismatch("/project/A", "/project/a")).toBe(true);
    expect(chatProjectMismatch("/project/A", "/another")).toBe(true);
    expect(chatProjectMismatch(null, "/unbound")).toBe(false);
  });
});
