import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applicationTarget, repoRootOf, reviewWorktree, type WorktreeInfo } from "./git-worktree.js";
import { assertScopedPath, scopesOverlap } from "./write-scope.js";

export type RunBaseline = ReturnType<typeof runBaseline>;

export function runBaseline(root: string) {
  const repo = fs.realpathSync(repoRootOf(root));
  if (repo !== fs.realpathSync(root)) throw new Error("请在仓库根目录创建候选任务");
  const state = applicationTarget(repo);
  if (state.dirty || state.mergeHead || state.branch === "HEAD") {
    throw new Error("项目有未提交内容、合并未结束或未检出分支，请先核对原工作区");
  }
  return { repo, ...state };
}

export function checkRunBaseline(root: string, expected: RunBaseline): void {
  const live = runBaseline(root);
  if (!isDeepStrictEqual(live, expected)) {
    const changed = (["repo", "branch", "head", "index"] as const).filter(key => live[key] !== expected[key]);
    throw new Error("原工作区基线发生变化（" + changed.join("、") + "），请重新创建候选并验收");
  }
}

function git(cwd: string, args: string[], index?: string, input?: string) {
  return execFileSync("git", args, {
    cwd, input, stdio: ["pipe", "pipe", "pipe"], timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...(index && { GIT_INDEX_FILE: index }), GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }
  });
}

const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Read raw Git records, not quoted names or human-readable patches. Reject links,
 * submodules, mode tricks, aliases and invalid UTF-8 even for deleted files. */
export function scopedChanges(info: WorktreeInfo, tree: string, scope: readonly string[]) {
  if (!objectId.test(tree) || !objectId.test(info.baseRef)) throw new Error("无效的候选树");
  const raw = git(info.worktreePath, [
    "diff-tree", "-r", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv",
    info.baseRef, tree, "--"
  ]);
  const fields = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0");
  if (fields.pop() !== "" || !fields.length || fields.length % 2 || fields.length > 4000) {
    throw new Error("候选必须产生 1 至 2000 个可核对文件差异");
  }
  const updates: string[] = [];
  const touched = new Set<string>();
  for (let i = 0; i < fields.length; i += 2) {
    const [from, to, previous, sha, kind] = fields[i].split(" ");
    if (!/^:(?:100644|100755|000000)$/.test(from) || !/^(?:100644|100755|000000)$/.test(to)
        || !objectId.test(previous) || !objectId.test(sha) || !/^[AMD]$/.test(kind)) {
      throw new Error("候选仅允许普通文件差异，链接和子模块不可自动集成");
    }
    const name = assertScopedPath(info.worktreePath, scope, fields[i + 1]);
    const folded = name.normalize("NFC").toUpperCase().toLowerCase();
    if (name !== fields[i + 1] || touched.has(folded)) throw new Error("候选含可混淆或重复文件名");
    touched.add(folded);
    updates.push(to + " " + sha + "\t" + name + "\0");
  }
  return updates;
}

type IntegrationSource = { tree: string; scope: string[]; version: string };

/** Construct the union via a private index; never checkout/merge/rebase the user's branch.
 * Updating D's own tree happens only after every dependency and the target are checked. */
export function assembleRunIntegration(info: WorktreeInfo, baseline: RunBaseline, sources: IntegrationSource[]): string {
  const cwd = fs.realpathSync(info.worktreePath);
  if (sources.length < 2 || sources.length > 8 || cwd === baseline.repo || info.baseRef !== baseline.head ||
      new Set(sources.map(s => s.version)).size !== sources.length) throw new Error("集成输入数量、版本或工作树不正确");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-integration-"));
  const index = path.join(temp, "index");
  try {
    git(cwd, ["read-tree", baseline.head], index);
    for (const [i, source] of sources.entries()) {
      if (sources.slice(0, i).some(s => scopesOverlap(s.scope, source.scope))) throw new Error("候选写入范围重叠");
      const records = scopedChanges(info, source.tree, source.scope);
      git(cwd, ["update-index", "-z", "--index-info"], index, records.join(""));
    }
    const tree = git(cwd, ["write-tree"], index).toString().trim();
    const initial = reviewWorktree(info);
    const original = git(cwd, ["rev-parse", "HEAD^{tree}"]).toString().trim();
    if (initial.parent !== baseline.head || initial.tree !== original || applicationTarget(cwd).dirty || tree === original) {
      throw new Error("集成工作树基线不正确或已有改动");
    }
    checkRunBaseline(info.repoRoot, baseline);
    git(cwd, ["read-tree", "-m", "-u", baseline.head, tree]);
    if (reviewWorktree(info).tree !== tree) throw new Error("集成内容与候选清单不一致，未启动检查");
    return tree;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
