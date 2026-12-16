import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { scanEditorSources, type EditorSourceRequest } from "./editor-migration-sources.js";

let temp: string, project: string, root: string;
const file = async (name: string, contents: string | object) => {
  const location = path.join(root, name);
  await fs.mkdir(path.dirname(location), { recursive: true });
  await fs.writeFile(location, typeof contents === "string" ? contents : JSON.stringify(contents));
  return location;
};
const scan = async (params: Partial<EditorSourceRequest> = {}) =>
  (await scanEditorSources([{ source: "vscode", root, ...params }]))[0];

beforeEach(async () => {
  temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ocira-editor-source-")));
  project = path.join(temp, "项目 A");
  root = path.join(temp, "source");
  await fs.mkdir(project);
  await fs.mkdir(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(temp, { recursive: true, force: true });
});

test("VS Code JSONC preferences and profiles: maps only allowlisted desktop values, no arbitrary settings", async () => {
  const source = '{/*comment*/"editor.fontSize":16, "editor.fontFamily":"Fira Code, monospace", "workbench.colorTheme":"Default Dark+",' +
    '"workbench.panel.defaultLocation":"right","provider.apiKey":"NEVER_COPY","url":"https://example.com/a/*b*/", // comment\n}';
  const settings = await file("User/settings.json", source);
  await file("User/profiles/design/settings.json", { "editor.fontSize": 19, "editor.fontFamily": "url(NEVER_COPY)" });
  const before = await scan();
  expect(before.status).toBe("ok");
  expect(before.items.map(x => [x.profile, x.key, x.value])).toEqual([
    ["Default", "codeFontSize", 16], ["Default", "codeFontFamily", "Fira Code, monospace"],
    ["Default", "terminalPosition", "right"], ["Default", "theme", "dark"],
    ["design", "codeFontSize", 19], ["design", "codeFontFamily", undefined]
  ]);
  expect(before.items.at(-1)?.unsupported).toBeTruthy();
  expect(JSON.stringify(before)).not.toContain("NEVER_COPY");
  expect((await scan()).fingerprint).toBe(before.fingerprint);
  expect(await fs.readFile(settings, "utf8")).toBe(source);
  await fs.writeFile(settings, source.replace("16", "17"));
  expect((await scan()).fingerprint).not.toBe(before.fingerprint);
  expect((await scan({ root: path.join(root, "User/profiles/design") })).items).toHaveLength(2);
  expect((await scan({ preferences: false })).items).toEqual([]);
});

test("portable profile and mapped keybindings exclude commands, contextual chords and arbitrary args", async () => {
  await file("keybindings.json", [
    { command: "workbench.action.quickOpen", key: "cmd+shift+o" },
    { command: "workbench.action.terminal.new", key: "ctrl+alt+t", when: "editorFocus" },
    { command: "workbench.action.openSettings", key: "ctrl+k ctrl+t" },
    { command: "workbench.action.toggleSidebarVisibility", key: "F7" },
    { command: "workbench.action.terminal.sendSequence", args: "NEVER_COPY" }
  ]);
  const { items, warnings } = await scan({ source: "cursor" });
  expect(items.map(i => [i.key, i.value])).toEqual([
    ["shortcut:editor.quickOpen", "Mod+Shift+O"], ["shortcut:workspace.newTerminal", undefined],
    ["shortcut:app.settings", undefined], ["shortcut:editor.toggleTree", "F7"]
  ]);
  expect(items.filter(i => i.unsupported)).toHaveLength(2);
  expect(warnings).not.toHaveLength(0);
  expect(JSON.stringify({ items, warnings })).not.toContain("NEVER_COPY");
});

test("deduplicates local file: URIs and multi-root workspaces, omits remote, missing and hidden folders", async () => {
  const workspace = await file("demo.code-workspace", { folders: [{ path: "../项目 A" }, { path: "../missing" }] });
  for (const [id, data] of Object.entries({
    a: { folder: pathToFileURL(project).href }, b: { folder: project }, c: { workspace: pathToFileURL(workspace).href },
    d: { folder: "vscode-remote://ssh-remote/somewhere" }, e: { folder: "file://remote/share" }, f: { folder: "relative" }
  })) await file("User/workspaceStorage/" + id + "/workspace.json", data);
  const prefs = await scan({ projects: false });
  expect(prefs.items).toEqual([]);
  expect(prefs.warnings).toEqual([]);
  const { items, warnings } = await scan({ source: "cursor", preferences: false });
  expect(items).toEqual([{ kind: "project", title: "项目 A", projectPath: project }]);
  expect(warnings.length).toBeGreaterThan(0);
});

test("Codex configs expose only top-level model/effort and quoted local project paths, no tools, tokens or approvals", async () => {
  await file("config.toml", 'model = "demo-fast" # comment\nmodel_reasoning_effort = "high"\n' +
    'approval_policy = "never"\n[mcp_servers.test]\ncommand = "NEVER_COPY"\nmodel = "ignore-this"\n' +
    "[projects." + JSON.stringify(project) + ']\ntrust_level = "trusted"\n');
  await file("auth.json", { token: "NEVER_COPY" });
  await file("AGENTS.md", "DO_NOT_READ");
  await file("skills/demo/SKILL.md", "DO_NOT_READ");
  await file("sessions/rollout-1.jsonl", "DO_NOT_READ");
  const calls = vi.spyOn(fs, "open");
  const { items } = await scan({ source: "codex" });
  expect(items.map(i => [i.kind, i.value ?? i.projectPath])).toEqual([
    ["preference", "demo-fast"], ["preference", "high"], ["project", project]
  ]);
  expect(calls.mock.calls.map(c => path.basename(String(c[0])))).toEqual(["config.toml"]);
  expect((await scan({ source: "codex", projects: false })).items).toHaveLength(2);
  expect((await scan({ source: "codex", preferences: false })).items).toHaveLength(1);
});

test("Codex opt-in only: preserve explicit project, avoid duplicate events and ignore tool/system/hidden content", async () => {
  const fallback = path.join(temp, "manual");
  await fs.mkdir(fallback);
  await file("sessions/2026/01/02/rollout-example.jsonl", [
    { type: "session_meta", payload: { cwd: project } },
    { type: "response_item", payload: { type: "message", role: "user", content: "<environment_context>NEVER_COPY" } },
    { type: "response_item", payload: { type: "message", role: "developer", content: "NEVER_COPY" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }, timestamp: 1 },
    { type: "event_msg", payload: { type: "user_message", message: "hello" } },
    { type: "response_item", payload: { type: "function_call_output", output: "NEVER_COPY" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }, timestamp: 2 },
    { type: "event_msg", payload: { type: "agent_message", message: "answer" } }
  ].map(row => JSON.stringify(row)).join("\n"));
  const result = await scan({ source: "codex", history: true, historyProjectPath: fallback });
  expect(result.items.find(i => i.kind === "history")).toMatchObject({
    projectPath: project,
    conversation: { kind: "chat", messages: [{ role: "user", text: "hello", createdAt: 1 }, { role: "assistant", text: "answer", createdAt: 2 }] }
  });
  expect(JSON.stringify(result)).not.toContain("NEVER_COPY");
});

test("allowlisted markdown only, preserves project scope, rejects credential-like source text", async () => {
  await file("User/workspaceStorage/a/workspace.json", { folder: project });
  await fs.mkdir(path.join(project, ".cursor/rules"), {recursive: true});
  await fs.writeFile(path.join(project, ".cursor/rules/test.mdc"), "Review this only");
  await fs.writeFile(path.join(project, ".cursor/rules/unsafe.md"), "API_KEY=NEVER_COPY");
  await fs.writeFile(path.join(project, ".cursor/rules/hook.sh"), "NEVER_COPY");
  const calls = vi.spyOn(fs, "open");
  const result = await scan({ source: "cursor", rules: true, projects: false });
  expect(result.items).toEqual([{ kind: "rule", title: "test.mdc", text: "Review this only", projectPath: project }]);
  expect(JSON.stringify(result)).not.toContain("NEVER_COPY");
  expect(calls.mock.calls.some(row => String(row[0]).endsWith("hook.sh"))).toBe(false);
  await file("skills/test/SKILL.md", "Review this skill");
  await file("skills/test/run.sh", "NEVER_COPY");
  await file("AGENTS.md", "Review this rule");
  const codex = await scan({ source: "codex", rules: true });
  expect(codex.items.map(i => i.kind)).toEqual(["skill", "rule"]);
  expect(JSON.stringify(codex)).not.toContain("NEVER_COPY");
});

test("Cursor only reads a closed compatible SQLite snapshot with opted-in history and an explicit project", async () => {
  const storage = path.join(root, "User/globalStorage");
  await fs.mkdir(storage, { recursive: true });
  const dbPath = path.join(storage, "state.vscdb");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY, lastUpdatedAt INTEGER, isArchived INTEGER, value TEXT);" +
    "CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value BLOB); CREATE TABLE secrets(value TEXT); INSERT INTO secrets VALUES('NEVER_COPY')");
  db.prepare("INSERT INTO composerHeaders VALUES (?,?,?,?)").run("item", 5, 0, "{}");
  const insert = db.prepare("INSERT INTO cursorDiskKV VALUES (?,?)");
  for (const [key, value] of Object.entries({
    a: { type: 2, createdAt: 2, text: "second" }, b: { type: 1, createdAt: 1, text: "first" },
    c: { type: 1, createdAt: 3, text: "NEVER_COPY", isHidden: true }, d: { type: 3, text: "NEVER_COPY" }
  })) insert.run("bubbleId:item:" + key, Buffer.from(JSON.stringify(value)));
  db.close();
  const bytes = await fs.readFile(dbPath);
  const calls = vi.spyOn(fs, "open");
  const source = { source: "cursor" as const, preferences: false };
  expect((await scan(source)).items).toHaveLength(0);
  expect(calls).not.toHaveBeenCalled();
  expect((await scan({ ...source, history: true })).warnings.join(" ")).toContain("未归属");
  const result = await scan({ ...source, history: true, historyProjectPath: project });
  expect(result.items.map(i => i.kind)).toEqual(["project", "history"]);
  expect(result.items[1].conversation?.messages.map(m => m.text)).toEqual(["first", "second"]);
  expect(JSON.stringify(result)).not.toContain("NEVER_COPY");
  expect(await fs.readFile(dbPath)).toEqual(bytes);
  expect(await fs.readdir(storage)).toEqual(["state.vscdb"]);
  await fs.writeFile(dbPath + "-wal", "busy");
  expect((await scan({ ...source, history: true, historyProjectPath: project })).items).toEqual([]);
});

test("missing, empty, unsupported, oversized and permission-denied differ; raw errors never escape", async () => {
  expect((await scan()).status).toBe("empty");
  expect((await scan({ root: path.join(root, "missing") })).status).toBe("missing");
  await file("User/settings.json", "{ /* broken");
  expect((await scan()).status).toBe("unsupported");
  await file("User/settings.json", " ".repeat(1024 * 1024 + 1));
  expect((await scan()).warnings.join(" ")).toContain("上限");
  const stat = vi.spyOn(fs, "lstat").mockRejectedValueOnce(Object.assign(new Error("NEVER_COPY"), { code: "EACCES" }));
  const denied = await scan();
  expect(denied.status).toBe("denied");
  expect(JSON.stringify(denied)).not.toContain("NEVER_COPY");
  stat.mockRestore();
});

test("rejects symlinks at root, parent and leaf plus hard-linked documents", async () => {
  const other = path.join(temp, "other");
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, "settings.json"), '{"editor.fontSize":18}');
  await fs.symlink(other, path.join(root, "User"), process.platform === "win32" ? "junction" : "dir");
  const opened = vi.spyOn(fs, "open");
  expect((await scan()).items).toHaveLength(0);
  expect((await scan({ root: path.join(root, "User") })).items).toHaveLength(0);
  await fs.unlink(path.join(root, "User"));
  await fs.mkdir(path.join(root, "User"));
  const leaf = path.join(root, "User/settings.json");
  if (process.platform === "win32") await fs.symlink(other, leaf, "junction");
  else await fs.symlink(path.join(other, "settings.json"), leaf, "file");
  await fs.link(path.join(other, "settings.json"), path.join(root, "User/keybindings.json"));
  expect((await scan()).items).toHaveLength(0);
  expect(opened).not.toHaveBeenCalled();
});
