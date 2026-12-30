import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROTECTED_BRANCHES,
  GIT_COLLAB_ERROR_CODES,
  GIT_COLLAB_LOCAL_ONLY_METHODS,
  GIT_COLLAB_READ_METHODS,
  GIT_COLLAB_RPC_METHODS,
  GIT_COLLAB_WRITE_METHODS,
  GIT_PLAN_TTL_MS,
  GitApprovalCancelParamsSchema,
  RepoRelativePathSchema,
  RpcRequestSchema,
  canReconcileOpState,
  canTransitionOpState,
  isReplayableOpState,
  resolveEngineSettings
} from "./index.js";

describe("git collab contracts", () => {
  it("freezes the error code table without duplicates", () => {
    expect(new Set(GIT_COLLAB_ERROR_CODES).size).toBe(GIT_COLLAB_ERROR_CODES.length);
    expect(GIT_COLLAB_ERROR_CODES).toHaveLength(40);
    for (const required of ["PLAN_STALE", "PLAN_EXPIRED", "REMOTE_FORCE_FORBIDDEN", "INTERNAL", "ISOLATED_REPO", "TARGET_BUSY"]) {
      expect(GIT_COLLAB_ERROR_CODES).toContain(required);
    }
  });

  it("registers the RFC method names and classifies read/write surfaces", () => {
    expect(GIT_COLLAB_READ_METHODS).toContain("collab.status");
    expect(GIT_COLLAB_READ_METHODS).toContain("git.pushPlan");
    expect(GIT_COLLAB_WRITE_METHODS).toEqual([
      "git.commitExecute", "git.mergeExecute", "git.pushExecute", "git.discardExecute"
    ]);
    expect(GIT_COLLAB_LOCAL_ONLY_METHODS).toEqual(["git.discardExecute"]);
    // 阶段 0 不把未挂载路由的方法写进公开 method 枚举（registry.test 要求方法表 == 已注册路由）
    const advertised = new Set<string>(RpcRequestSchema.shape.method.options);
    for (const method of Object.values(GIT_COLLAB_RPC_METHODS)) {
      expect(advertised.has(method)).toBe(false);
    }
  });

  it("validates repo-relative paths strictly", () => {
    expect(RepoRelativePathSchema.parse("src/app.ts")).toBe("src/app.ts");
    expect(RepoRelativePathSchema.parse("dir with space/file name.txt")).toBe("dir with space/file name.txt");
    for (const bad of ["/abs/path", "../escape", "a/../b", "a\\b", "nul\0byte", "./a", "a//b", "", "C:/win"]) {
      expect(RepoRelativePathSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("keeps negotiate params exclusive", () => {
    expect(GitApprovalCancelParamsSchema.safeParse({ approvalId: "a" }).success).toBe(true);
    expect(GitApprovalCancelParamsSchema.safeParse({ operationId: "op" }).success).toBe(true);
    expect(GitApprovalCancelParamsSchema.safeParse({}).success).toBe(false);
    expect(GitApprovalCancelParamsSchema.safeParse({ approvalId: "a", operationId: "op" }).success).toBe(false);
  });

  it("exposes the op state machine", () => {
    expect(canTransitionOpState("planned", "executing")).toBe(true);
    expect(canTransitionOpState("done", "executing")).toBe(false);
    expect(canTransitionOpState("uncertain", "done")).toBe(true);
    expect(isReplayableOpState("executing")).toBe(true);
    expect(isReplayableOpState("approved")).toBe(false);
    expect(canReconcileOpState("uncertain")).toBe(true);
    expect(canReconcileOpState("failed")).toBe(false);
  });
});

describe("git collaboration settings", () => {
  it("provides new defaults without changing legacy overrides", () => {
    const resolved = resolveEngineSettings({});
    expect(resolved.git.protectedBranches).toEqual([...DEFAULT_PROTECTED_BRANCHES]);
    expect(resolved.git.isolatedPrefixes).toEqual([]);
    expect(resolved.remote.allowGitWrite).toBe(false);
    expect(resolved.git.branchTemplate).toBe("myagent/{taskId}");
    expect(GIT_PLAN_TTL_MS).toBe(10 * 60_000);

    const legacy = resolveEngineSettings({
      git: { branchTemplate: "task/{taskId}", mergeStrategy: "merge" },
      remote: { enabled: true, allowDispatch: false }
    });
    expect(legacy.git.branchTemplate).toBe("task/{taskId}");
    expect(legacy.git.mergeStrategy).toBe("merge");
    expect(legacy.git.protectedBranches).toEqual(["main", "master"]);
    expect(legacy.git.isolatedPrefixes).toEqual([]);
    expect(legacy.remote.allowGitWrite).toBe(false);
    expect(legacy.remote.allowDispatch).toBe(false);

    const custom = resolveEngineSettings({
      git: { protectedBranches: ["main"], isolatedPrefixes: ["/srv/sandbox"] },
      remote: { allowGitWrite: true }
    });
    expect(custom.git.protectedBranches).toEqual(["main"]);
    expect(custom.git.isolatedPrefixes).toEqual(["/srv/sandbox"]);
    expect(custom.remote.allowGitWrite).toBe(true);
  });
});
