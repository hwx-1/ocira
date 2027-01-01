import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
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

    const invoke = <T = unknown>(
      method: "group.create" | "group.updateProjects" | "group.updateIsolation",
      params: Record<string, unknown>,
      opts: { remote?: boolean } = {}
    ): T => {
      let result: unknown;
      rpc.routes[method]!({
        method,
        params,
        reply: (value: unknown) => { result = value; },
        notify: vi.fn(),
        remote: opts.remote === true,
        stdio: opts.remote !== true,
        clientOwner: () => "owner-1"
      } as never);
      return result as T;
    };

    const created = invoke<GroupInfo>("group.create", {
      name: "前后端联调群",
      projectPath: dirA,
      projectPaths: [dirA, dirB, dirA]
    });

    expect(created.isolation).toBe("local");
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

    const switchedToWorktree = invoke<GroupInfo>("group.updateIsolation", {
      groupId: created.id,
      isolation: "worktree"
    });
    expect(switchedToWorktree.isolation).toBe("worktree");
    expect(daemonDb.getGroup(created.id)?.isolation).toBe("worktree");

    const switchedBackToLocal = invoke<GroupInfo>("group.updateIsolation", {
      groupId: created.id,
      isolation: "local"
    });
    expect(switchedBackToLocal.isolation).toBe("local");
    expect(daemonDb.getGroup(created.id)?.isolation).toBe("local");

    expect(() => invoke("group.updateIsolation", { groupId: created.id, isolation: "local" }, { remote: true }))
      .toThrow("仅本机桌面端可以修改群执行位置");
    expect(() => invoke("group.updateIsolation", { groupId: created.id, isolation: "invalid" }))
      .toThrow("执行位置仅支持 local 或 worktree");
    expect(() => invoke("group.updateIsolation", { groupId: "grp_missing", isolation: "local" }))
      .toThrow("群聊不存在");

    const remoteCreated = invoke<{ id: string }>("group.create", {
      name: "远程建群",
      projectPath: dirA
    }, { remote: true });
    expect(daemonDb.getGroup(remoteCreated.id)?.isolation).toBe("worktree");

    expect(() => invoke("group.updateProjects", { groupId: created.id, projectPaths: [] })).toThrow("请至少选择一个关联项目");
    expect(() =>
      invoke("group.updateProjects", { groupId: created.id, projectPaths: [path.join(tmpHome, "missing")] })
    ).toThrow("项目目录不存在或不是文件夹");
    expect(() => invoke("group.updateProjects", { groupId: "grp_missing", projectPaths: [dirA] })).toThrow("群聊不存在");
  });

  it("migrates legacy worktree groups and non-GitHub-check automations to local once while preserving subsequent choices", () => {
    const dbFile = path.join(tmpHome, "legacy-worktree.db");
    const raw = new Database(dbFile);
    try {
      raw.exec(`
        CREATE TABLE groups (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          project_path TEXT NOT NULL,
          isolation TEXT NOT NULL DEFAULT 'worktree',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO groups VALUES ('grp_old', '旧群聊', '/repo/old', 'worktree', 1, 1);
        CREATE TABLE bot_automations (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          name TEXT NOT NULL,
          prompt TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          trigger_type TEXT NOT NULL,
          project_path TEXT,
          group_id TEXT,
          isolation TEXT NOT NULL DEFAULT 'worktree',
          schedule TEXT,
          timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
          next_run_at INTEGER,
          last_run_at INTEGER,
          last_run_status TEXT,
          webhook_token TEXT UNIQUE,
          webhook_signing_key TEXT,
          webhook_filter TEXT NOT NULL DEFAULT '{}',
          require_signature INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO bot_automations VALUES
          ('auto_normal', 'bot_1', '常规巡检', '检查', 1, 'schedule', '/repo/old', NULL, 'worktree', 'daily', 'Asia/Shanghai', NULL, NULL, NULL, NULL, NULL, '{}', 1, 1, 1),
          ('auto_gh', 'bot_1', 'PR Check', '检查 PR', 1, 'webhook', '/repo/old', NULL, 'worktree', NULL, 'Asia/Shanghai', NULL, NULL, NULL, 'tok', 'key', '{"events":["check_run"],"gitHubCheck":{"repository":"o/r","pullNumber":1}}', 1, 1, 1);
      `);
    } finally {
      raw.close();
    }

    const first = new DaemonDatabase(dbFile);
    try {
      expect(first.getGroup("grp_old")?.isolation).toBe("local");
      expect(first.getBotAutomation("auto_normal")?.isolation).toBe("local");
      expect(first.getBotAutomation("auto_gh")?.isolation).toBe("worktree");
      // 用户后续显式切回 worktree，重启后不应被迁移覆盖
      expect(first.updateGroupIsolation("grp_old", "worktree")).toBe(true);
    } finally {
      first.close();
    }

    const second = new DaemonDatabase(dbFile);
    try {
      expect(second.getGroup("grp_old")?.isolation).toBe("worktree");
      expect(second.getBotAutomation("auto_normal")?.isolation).toBe("local");
      expect(second.getBotAutomation("auto_gh")?.isolation).toBe("worktree");
    } finally {
      second.close();
    }
  });
});
