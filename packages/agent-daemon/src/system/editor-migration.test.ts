import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type {
  EditorMigrationDeviceState, EditorMigrationPreview as Preview, EditorMigrationReceipt as Receipt,
  EditorMigrationReviewItem as Review, EditorMigrationSourceRequest as Source,
} from "@myagent/protocol-sdk";
import type { EditorSourceItem, EditorSourceScan } from "./editor-migration-sources.js";
import type { DaemonDatabase } from "../db/sqlite.js";
import type { EditorMigrationService } from "./editor-migration.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-migrate-test-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "daemon.db");
const folder = path.join(home, "sample-project");
fs.mkdirSync(folder);

let singleton: DaemonDatabase;
let db: DaemonDatabase;
let service: EditorMigrationService;
let Service: typeof import("./editor-migration.js").EditorMigrationService;
let Database: typeof import("../db/sqlite.js").DaemonDatabase;

const prefs: EditorMigrationDeviceState = {
  values: { theme: "system", codeFontSize: 12, codeFontFamily: "", "shortcut:editor.quickOpen": "Mod+P", "shortcut:editor.save": "Mod+S" },
  explicit: ["codeFontSize"]
};
const project: EditorSourceItem = { kind: "project", title: "sample-project", projectPath: folder };
const history: EditorSourceItem = { kind: "history", title: "Private user title", projectPath: folder, conversation: {
  title: "Demo", kind: "chat", createdAt: 1, updatedAt: 2, messages: [
    { role: "user", text: "DO_NOT_LEAK_HISTORY", createdAt: 1 },
    { role: "assistant", text: "Report", createdAt: 2 },
  ],
} };
const rule: EditorSourceItem = { kind: "rule", title: "Review", text: "DO_NOT_ACTIVATE", projectPath: folder };
const skill: EditorSourceItem = { kind: "skill", title: "Demo Skill", text: "DO_NOT_RUN" };
const theme: EditorSourceItem = { kind: "preference", title: "Theme", key: "theme", value: "dark" };
const size: EditorSourceItem = { kind: "preference", title: "Font", key: "codeFontSize", value: 16 };
let scans: EditorSourceScan[];
const sources: Source[] = [{ source: "codex", history: true, rules: true }];
const scan = vi.fn(async (requested: Source[]) => scans.filter(s => requested.some(r => s.source === r.source)));
const preview = (input = sources) => service.request("migration.preview", { sources: input, device: prefs }) as Promise<Preview>;
const apply = (view: Preview, ids = view.items.map(item => item.id), device = prefs) =>
  service.request("migration.apply", { token: view.token, ids, device }) as Promise<Receipt>;
const undo = (batch: Receipt, device = prefs) =>
  service.request("migration.undo", { batchId: batch.batchId, device }) as Promise<Receipt>;
const ack = (batch: Receipt, failedKeys: string[] = [], operation = "apply") =>
  service.request("migration.deviceResult", { batchId: batch.batchId, operation, failedKeys }) as Promise<Receipt>;

beforeAll(async () => {
  ({ DaemonDatabase: Database, daemonDb: singleton } = await import("../db/sqlite.js"));
  ({ EditorMigrationService: Service } = await import("./editor-migration.js"));
});
beforeEach(() => {
  db = new Database(":memory:");
  scans = [{ source: "codex", status: "ok", warnings: [], fingerprint: "1", items: [project, history, rule, skill, theme, size] }];
  scan.mockClear();
  service = new Service(db, scan);
});
afterEach(() => {
  vi.restoreAllMocks();
  db?.db.close();
});
afterAll(() => {
  singleton?.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("desktop editor migration service", () => {
  it("blocks legacy live writes and malformed/cross-source requests before touching source files", async () => {
    for (const method of ["history.scan", "history.import", "migration.scan", "migration.import"]) {
      await expect(service.request(method, {})).rejects.toThrow(/停用/);
    }
    for (const input of [[], [{source:"unknown"}], [{source:"vscode", root:"relative"}],
      [{source:"codex", secret:"x"}], [...sources, ...sources], [{source:"cursor", historyProjectPath:folder}]]) {
      await expect(service.request("migration.preview", {sources:input})).rejects.toThrow();
    }
    expect(scan).not.toHaveBeenCalled();
    const basic = await preview([{ source:"codex" }]);
    expect(basic.items.map(item => item.kind)).toEqual(["project", "preference", "preference"]);
    const off = await preview([{ source:"codex", preferences:false, projects:false }]);
    expect(off.items).toEqual([]);
    expect(db.listProjects()).toHaveLength(0);
  });

  it("defaults to compatible project and preference only, never exposes raw contents or accepts unoffered ids", async () => {
    const view = await preview();
    expect(JSON.stringify(view)).not.toMatch(/DO_NOT_/);
    expect(view.items.filter(item => item.selected).map(item => item.title)).toEqual(["sample-project", "Theme"]);
    expect(view.items.find(item => item.key === "codeFontSize")).toMatchObject({status: "conflict", selected:false, current:12, value:16});
    await expect(apply(view, ["0".repeat(64)])).rejects.toThrow();
    await expect(apply(view, [view.items[0].id,view.items[0].id])).rejects.toThrow();
    await expect(apply(view, [view.items[1].id])).rejects.toThrow();
    expect(await service.request("migration.receipts", {})).toEqual([]);
    expect(db.listProjects()).toEqual([]);
  });

  it("atomically stores opted-in text as inert snapshots/reviews; no reactivation or chat/memory writes", async () => {
    const view = await preview();
    const batch = await apply(view, view.items.slice(0,4).map(i => i.id).reverse());
    expect(batch).toMatchObject({added:4, skipped:0, failed:0, projects:[folder]});
    const review = await service.request("migration.review", {}) as Review[];
    expect(review.map(row => row.text)).toEqual(expect.arrayContaining(["DO_NOT_RUN", "DO_NOT_ACTIVATE"]));
    expect(fs.readdirSync(folder)).toEqual([]);
    expect(JSON.stringify(await service.request("migration.receipts", {}))).not.toMatch(/DO_NOT_|Private user title/);
    for (const table of ["chat_sessions","chat_messages","memories","tasks","plugins"]) {
      expect(db.db.prepare(`SELECT 1 FROM ${table}`).get()).toBeUndefined();
    }
    const archive = db.listImportedProjectConversations(folder, 50);
    expect(archive).toHaveLength(1);
    expect(db.readImportedProjectConversation(folder, archive[0].id)?.messages[0].text).toBe("DO_NOT_LEAK_HISTORY");
    const again = await preview();
    expect(again.items.slice(0,4).every(item => item.status === "existing" && !item.selected)).toBe(true);
    expect(await undo(batch)).toMatchObject({undone:4, skipped:0});
    expect(db.listProjects()).toEqual([]);
    expect(db.listImportedProjectConversations(folder, 50)).toEqual([]);
    expect(await service.request("migration.review", {})).toEqual([]);
  });

  it("does not count local preferences until acknowledged; replay survives a renderer or service restart", async () => {
    const view = await preview();
    const [a,b] = await Promise.all([apply(view), apply(view)]);
    expect(a.batchId).toEqual(b.batchId);
    expect(a).toMatchObject({devicePending:true, added:4, skipped:2, deviceChanges:[
      {key:"theme", before:null, after:"dark"}, {key:"codeFontSize",before:12,after:16}
    ]});
    service = new Service(db, scan);
    expect((await apply(view, view.items.map(item => item.id).reverse())).batchId).toEqual(a.batchId);
    await expect(ack(a, ["unselected"])).rejects.toThrow();
    const saved = await ack(a, ["codeFontSize"]);
    expect(saved).toMatchObject({devicePending:false, added:5, failed:1, skipped:0});
    expect(await ack(a)).toEqual(saved);
    expect((await apply(view)).deviceChanges).toBeUndefined();
    await expect(apply(view, [view.items[0].id])).rejects.toThrow();
    const reverted = await undo(a, {values:{theme:"dark",codeFontSize:16}, explicit:["theme","codeFontSize"]});
    expect(reverted.deviceChanges).toEqual([{key:"theme",before:"dark",after:null}]);
    await expect(ack(a)).rejects.toThrow();
    const done = await ack(a, [], "undo");
    expect(done).toMatchObject({undone:5, devicePending:false});
    expect(await undo(a)).toEqual(done);
    await expect(apply(view)).rejects.toThrow();
    expect(db.listProjects()).toEqual([]);
  });

  it("rejects expired or stale previews and modifications since preview without partial changes", async () => {
    const view = await preview();
    scans[0].fingerprint = "2";
    await expect(apply(view)).rejects.toThrow(/重新扫描/);
    scans[0].fingerprint = "1";
    await expect(apply(view, undefined, {values:{...prefs.values,theme:"light"},explicit:["theme"]})).rejects.toThrow();
    scans[0].items[1] = { ...history, title:"altered" };
    await expect(apply(view)).rejects.toThrow();
    vi.spyOn(Date, "now").mockReturnValue(view.expiresAt + 1);
    await expect(apply(view)).rejects.toThrow();
    expect(db.listProjects()).toEqual([]);
    expect(await service.request("migration.review", {})).toEqual([]);
  });

  it("honors existing directory registrations, duplicate sources, conflicting profiles and occupied shortcuts", async () => {
    scans.push({ source:"vscode",status:"ok",fingerprint:"b",warnings:[],items:[
      {...project, title:"alias"}, { ...theme, value:"light" },
      {kind:"shortcut", title:"Quick Open", key:"shortcut:editor.quickOpen",value:"Mod+S"},
      {kind:"preference", title:"No route", key:"model",value:"demo"},
    ]});
    const view = await preview([...sources,{source:"vscode"}]);
    expect(view.items.filter(i => i.kind === "project")).toHaveLength(1);
    const themes = view.items.filter(i => i.key === "theme");
    expect(themes.every(i => i.status === "conflict" && !i.selected)).toBe(true);
    await expect(apply(view, [view.items[0].id, ...themes.map(i => i.id)])).rejects.toThrow();
    expect(db.listProjects()).toEqual([]);
    for (const item of view.items.slice(-2)) {
      expect(item.status).toBe("unsupported");
      await expect(apply(view, [item.id])).rejects.toThrow();
    }
    db.addProject(folder, "My label");
    const batch = await apply(view, [view.items[0].id]);
    expect(batch).toMatchObject({added:0, skipped:1});
    await undo(batch);
    expect(db.getProject(folder)?.name).toBe("My label");
  });

  it("preserves later project activity, removed review entries and edited device values during undo", async () => {
    const batch = await apply(await preview());
    await ack(batch);
    const review = await service.request("migration.review", {}) as Review[];
    expect(await service.request("migration.dismiss", {id:review[0].id})).toEqual({deleted:true});
    db.createTask({id:"local-user-edit",workspacePath:folder,prompt:"working"});
    const result = await undo(batch, { values: { codeFontSize: 19, theme:"light" }, explicit:["theme","codeFontSize"] });
    expect(result).toMatchObject({undone:2, skipped:4, devicePending:false});
    expect(db.getProject(folder)).toBeTruthy();
    expect(db.getTask("local-user-edit")).toBeTruthy();
  });

  it("undo understands when importing the default cleared an existing explicit preference", async () => {
    const initial = { values: { theme:"dark" }, explicit: ["theme"] };
    scans[0].items = [{...theme, value:"system"}];
    const view = await service.request("migration.preview", { sources, device:initial }) as Preview;
    const batch = await apply(view, undefined, initial);
    expect(batch.deviceChanges).toEqual([{key:"theme", before:"dark", after:"system"}]);
    await ack(batch);
    const restored = await undo(batch, {values:{theme:"system"},explicit:[]});
    expect(restored.deviceChanges).toEqual([{key:"theme", before:null, after:"dark"}]);
  });

  it("rolls back all changes and emits no events when a later staged row cannot persist", async () => {
    const view = await preview();
    db.db.exec("CREATE TRIGGER review_deny BEFORE INSERT ON editor_migration_review BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    const notify = vi.fn();
    await expect(service.request("migration.apply", {token:view.token, ids:view.items.map(i => i.id), device:prefs}, notify)).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
    expect(db.listProjects()).toEqual([]);
    expect(db.listImportedProjectConversations(folder, 50)).toEqual([]);
    expect(await service.request("migration.receipts", {})).toEqual([]);
  });
});
