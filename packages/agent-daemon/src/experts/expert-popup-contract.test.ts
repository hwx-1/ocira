import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpertRegistry } from "./registry-store.js";

let home = "";
let registry: ExpertRegistry;
const plugin = "sample-plugin-expert";
const reserved = new Set([plugin, "other-copy", "other-copy-2", "other-imported-2", "plugin-owned-unloaded"]);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-expert-popup-"));
  registry = new ExpertRegistry({
    expertsDir: path.join(home, "experts"),
    stateFile: path.join(home, "state.json"),
    pluginStatus: (id) => reserved.has(id) ? { pluginId: "demo-plugin", enabledForRouting: false } : undefined,
    watch: false
  });
});
afterEach(() => {
  registry.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function legacy(id: string, tools: string[]) {
  fs.writeFileSync(path.join(home, "experts", `${id}.md`), [
    "---", `id: ${id}`, "name: Original expert", `allowedTools: ${JSON.stringify(tools)}`,
    "invocationMode: auto", "modelPreference:", '  tier: "structured_output"', "  temperature: 0.4",
    '  preferredModelId: "fixture-model"', "---", "", "Specialist instructions."
  ].join("\n"));
  registry.reload();
  return registry.getAnyExpert(id)!;
}

describe("Expert library disk/RPC contracts", () => {
  it("copies read-only plugin experts without overwriting a prior copy or expanding exact permissions", () => {
    const expert = legacy(plugin, ["fs.readFile", "git.diff"]);
    expect(expert).toMatchObject({ source: "plugin", readOnly: true, enabled: false, disabledBy: ["plugin"] });
    expect(() => registry.saveExpert({
      id: expert.id, name: "Changed", systemPrompt: "Cannot overwrite plugin"
    })).toThrow(/只读/);
    expect(() => registry.deleteExpert(expert.id)).toThrow(/插件/);
    const occupied = registry.saveExpert({ id: `${plugin}-copy`, name: "Existing copy", systemPrompt: "Must stay." });
    const copy = registry.duplicateExpert(expert.id);
    expect(copy.id).toBe(`${plugin}-copy-2`);
    expect(copy).toMatchObject({ source: "custom", enabled: true, invocationMode: "manual", readOnly: false });
    expect(registry.getAnyExpert(occupied.id)?.systemPrompt).toBe("Must stay.");
    expect(registry.getExactAllowedTools(copy)).toEqual(["fs.readFile", "git.diff"]);
    expect(copy.modelPreference).toEqual(expert.modelPreference);
  });

  it("retains intentionally empty legacy permissions and all advanced model fields across basic edits", () => {
    const original = legacy("local-minimal", []);
    expect(original.capabilities).toEqual([]);
    const saved = registry.saveExpert({
      id: original.id, name: "Renamed", systemPrompt: original.systemPrompt, invocationMode: original.invocationMode,
      modelPreference: original.modelPreference
    });
    expect(registry.getExactAllowedTools(saved)).toEqual([]);
    expect(saved.capabilities).toEqual([]);
    expect(saved.modelPreference).toEqual({ tier: "structured_output", preferredModelId: "fixture-model", temperature: 0.4 });
    expect(saved.invocationMode).toBe("auto");
    registry.reload();
    expect(registry.listAutoRoutableExperts().map(({ id }) => id)).toContain(original.id);
  });

  it("renames conflicting imports, keeps exact source permissions and doesn't make imports auto-routable", () => {
    const original = legacy("local-narrow", ["git.diff"]);
    const files = registry.exportExperts([original.id]);
    expect(files.map(({ fileName }) => fileName)).toEqual(["local-narrow.md"]);
    const { imported, skipped } = registry.importExperts([...files, {fileName: "bad.md", content: "No ID."}], { rename: true });
    expect(imported).toEqual([`${original.id}-imported`]);
    expect(skipped).toMatchObject([{ fileName: "bad.md" }]);
    const replacement = registry.getAnyExpert(imported[0])!;
    expect(registry.getExactAllowedTools(replacement)).toEqual(["git.diff"]);
    expect(replacement.invocationMode).toBe("manual");
    expect(replacement.modelPreference).toEqual(original.modelPreference);
    expect(registry.getAnyExpert(original.id)?.invocationMode).toBe("auto");
  });


  it("allocates collision-free IDs even when plugin reservations have no loaded record", () => {
    const original = legacy("other", ["git.diff"]);
    expect(registry.getAnyExpert("other-copy")).toBeUndefined();
    expect(registry.getAnyExpert("other-imported-2")).toBeUndefined();
    expect(registry.duplicateExpert(original.id).id).toBe("other-copy-3");
    registry.saveExpert({ id: "other-imported", name: "Existing", systemPrompt: "Must not overwrite." });
    const result = registry.importExperts(registry.exportExperts([original.id]), { rename: true });
    expect(result.imported).toEqual(["other-imported-3"]);
    expect(result.skipped).toEqual([]);
    expect(registry.getAnyExpert("other-imported")?.systemPrompt).toBe("Must not overwrite.");
    expect(registry.getAnyExpert("plugin-owned-unloaded")).toBeUndefined();
    expect(() => registry.saveExpert({
      id: "plugin-owned-unloaded", name: "Unloaded reservation", systemPrompt: "must not take over"
    })).toThrow(/插件/);
  });

  it("persists an explicit empty capability selection as no tools for new and existing experts", () => {
    const created = registry.saveExpert({ id: "no-tools", name: "No tools", systemPrompt: "No side effects.", capabilities: [] });
    expect(created.capabilities).toEqual([]);
    expect(registry.getExactAllowedTools(created)).toEqual([]);
    const previous = legacy("explicit-edit", ["fs.readFile"]);
    const cleared = registry.saveExpert({ id: previous.id, name: previous.name, systemPrompt: previous.systemPrompt, capabilities: [] });
    expect(cleared.capabilities).toEqual([]);
    expect(registry.getExactAllowedTools(cleared)).toEqual([]);
    registry.reload();
    expect(registry.getExactAllowedTools(registry.getAnyExpert(cleared.id)!)).toEqual([]);
  });


  it("refuses a file that appears immediately before atomic publication", () => {
    const originalLink = fs.linkSync;
    const race = vi.spyOn(fs, "linkSync").mockImplementationOnce((source, end) => {
      fs.writeFileSync(end, "external writer", "utf8");
      return originalLink(source, end);
    });
    try {
      expect(() => registry.saveExpert({
        id: "race-expert", name: "Should not replace", systemPrompt: "Local draft", createOnly: true
      })).toThrow(/文件已存在/);
      expect(fs.readFileSync(path.join(home, "experts", "race-expert.md"), "utf8")).toBe("external writer");
      expect(fs.readdirSync(path.join(home, "experts")).some(name => name.startsWith("race-expert.md.") && name.endsWith(".tmp"))).toBe(false);
    } finally { race.mockRestore(); }
  });

  it("enforces create-only on disk without replacing an existing expert", () => {
    const created = registry.saveExpert({
      id: "new-expert", name: "Original", systemPrompt: "Original content.", capabilities: ["read"], createOnly: true
    });
    expect(created.name).toBe("Original");
    const bytes = registry.exportExperts([created.id])[0].content;
    expect(() => registry.saveExpert({
      id: created.id, name: "Overwrite", systemPrompt: "Unexpected mutation.", capabilities: ["all"], createOnly: true
    })).toThrow(/存在|占用/);
    expect(registry.exportExperts([created.id])[0].content).toBe(bytes);
    expect(registry.getExactAllowedTools(registry.getAnyExpert(created.id)!)).not.toContain("pty.execCommand");
    expect(() => registry.saveExpert({
      id: "plugin-owned-unloaded", name: "Unloaded reservation", systemPrompt: "must not take over", createOnly: true
    })).toThrow(/插件|占用/);
    expect(registry.getAnyExpert("plugin-owned-unloaded")).toBeUndefined();
  });
});
