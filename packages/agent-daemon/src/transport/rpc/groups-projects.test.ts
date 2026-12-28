import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { GroupInfo } from "@myagent/protocol-sdk";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-group-projects-"));

let DaemonDatabase: typeof import("../../db/sqlite.js").DaemonDatabase;
let daemonDb: typeof import("../../db/sqlite.js").daemonDb;
let groupProjectPaths: typeof import("../../db/sqlite.js").groupProjectPaths;
let GroupRpc: typeof import("./groups.js").GroupRpc;

beforeAll(async () => {
  process.env.MYAGENT_HOME = tmpHome;
  process.env.DAEMON_DB_PATH = path.join(tmpHome, "groups.db");
  ({ DaemonDatabase, daemonDb, groupProjectPaths } = await import("../../db/sqlite.js"));
  ({ GroupRpc } = await import("./groups.js"));
});

afterAll(() => {
  daemonDb?.db.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("group multi-project persistence & RPC", () => {
  it("normalizes legacy rows and persists multi-project updates in DaemonDatabase", () => {
    const db = new DaemonDatabase(":memory:");
    try {
      expect(groupProjectPaths({ project_path: "/repo/a", project_paths_json: "[]" })).toEqual(["/repo/a"]);
      expect(groupProjectPaths({ project_path: "/repo/a", project_paths_json: "invalid-json" })).toEqual(["/repo/a"]);

      db.createGroup({
        id: "grp_multi",
        name: "跨项目协作群",
        projectPath: "/repo/a",
        projectPaths: ["/repo/a", "/repo/b", "/repo/a"],
        isolation: "worktree"
      });
      const created = db.getGroup("grp_multi")!;
      expect(created.project_path).toBe("/repo/a");
      expect(groupProjectPaths(created)).toEqual(["/repo/a", "/repo/b"]);

      expect(db.updateGroupProjects("grp_multi", "/repo/c", ["/repo/c", "/repo/a", "/repo/b"])).toBe(true);
      const updated = db.getGroup("grp_multi")!;
      expect(updated.project_path).toBe("/repo/c");
      expect(groupProjectPaths(updated)).toEqual(["/repo/c", "/repo/a", "/repo/b"]);
    } finally {
      db.db.close();
    }
  });

  it("supports creating and editing multiple projects via group.create and group.updateProjects", () => {
    const dirA = path.join(tmpHome, "alpha");
    const dirB = path.join(tmpHome, "beta");
    const dirC = path.join(tmpHome, "gamma");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });

    const emitted: unknown[] = [];
    const broadcasted: unknown[] = [];
    const rpc = new GroupRpc({
      autoDispatch: { coordinator: { forget: vi.fn() }, scheduleBoardAutoDispatch: vi.fn() } as never,
      bots: { requireBot: vi.fn() } as never,
      chat: { activeChats: new Map() } as never,
      discussion: { replayActive: vi.fn() } as never,
      events: {
        emit: (event: unknown) => emitted.push(event),
        broadcast: (event: unknown) => broadcasted.push(event)
      } as never,
      tasks: { approvals: { hasPending: () => false } } as never
    });

    const invoke = <T = unknown>(method: "group.create" | "group.updateProjects", params: Record<string, unknown>): T => {
      let result: unknown;
      rpc.routes[method]!({
        method,
        params,
        reply: (value: unknown) => { result = value; },
        notify: vi.fn(),
        remote: false,
        stdio: true,
        clientOwner: () => "owner-1"
      } as never);
      return result as T;
    };

    const created = invoke<GroupInfo>("group.create", {
      name: "前后端联调群",
      projectPath: dirA,
      projectPaths: [dirA, dirB, dirA]
    });

    expect(created.projectPath).toBe(path.resolve(dirA));
    expect(created.projectPaths).toEqual([path.resolve(dirA), path.resolve(dirB)]);
    expect(daemonDb.listProjects().some((p) => p.path === path.resolve(dirA))).toBe(true);
    expect(daemonDb.listProjects().some((p) => p.path === path.resolve(dirB))).toBe(true);
    expect(broadcasted.filter((e: any) => e.type === "project.added")).toHaveLength(2);

    const edited = invoke<GroupInfo>("group.updateProjects", {
      groupId: created.id,
      projectPaths: [dirC, dirB]
    });
    expect(edited.projectPath).toBe(path.resolve(dirC));
    expect(edited.projectPaths).toEqual([path.resolve(dirC), path.resolve(dirB)]);
    expect(daemonDb.listProjects().some((p) => p.path === path.resolve(dirC))).toBe(true);
    expect(emitted.filter((e: any) => e.type === "group.updated" && e.groupId === created.id)).toHaveLength(2);

    expect(() => invoke("group.updateProjects", { groupId: created.id, projectPaths: [] })).toThrow("请至少选择一个关联项目");
    expect(() =>
      invoke("group.updateProjects", { groupId: created.id, projectPaths: [path.join(tmpHome, "missing")] })
    ).toThrow("项目目录不存在或不是文件夹");
    expect(() => invoke("group.updateProjects", { groupId: "grp_missing", projectPaths: [dirA] })).toThrow("群聊不存在");
  });
});
