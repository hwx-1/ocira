import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);
const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
type IndexState = "same" | "changed";
export type GitSnapshot = { head: string; index?: IndexState };

/** A bounded, read-only sample of this root only. Never resolve a parent
 * repository, refresh the index, run worktree filters, or fetch missing objects.
 * No file names, refs, diffs, Git diagnostics or environment data are retained. */
export async function sampleTaskGit(root: string, compareIndex: boolean, signal: AbortSignal): Promise<GitSnapshot | undefined> {
  try {
    if (!path.isAbsolute(root) || signal.aborted) return;
    const cwd = fs.realpathSync(root);
    const dotGit = fs.lstatSync(path.join(cwd, ".git"), { throwIfNoEntry: false });
    if (!dotGit?.isDirectory() && !dotGit?.isFile()) return;
    const run = (...args: string[]) => git("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd, signal, timeout: 1200, maxBuffer: 4096, windowsHide: true, encoding: "utf8",
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_CEILING_DIRECTORIES: path.dirname(cwd),
        GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: ""
      }
    });
    const head = (await run("rev-parse", "--verify", "HEAD^{commit}")).stdout.trim();
    if (!sha.test(head) || signal.aborted) return;
    if (!compareIndex) return { head };
    try {
      await run("diff-index", "--quiet", "--cached", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", head, "--");
      return { head, index: "same" };
    } catch (err) {
      if (signal.aborted) return;
      // Git exit code 1 means a difference; any other failure is inconclusive.
      return (err as { code?: number }).code === 1 ? { head, index: "changed" } : { head };
    }
  } catch { return; }
}

export function gitResumeNotice(previousCommit?: string, startHead?: string, current?: GitSnapshot) {
  const previous = previousCommit || startHead;
  if (typeof previous !== "string" || !sha.test(previous)) return "";
  if (typeof current?.head !== "string" || !sha.test(current.head)) return "当前 Git 版本未核对。";
  const source = previousCommit ? "上轮交付提交" : "上轮开始时";
  const staged = current.index === "same" ? "暂存区与 HEAD 一致" :
    current.index === "changed" ? "暂存区与 HEAD 有差异" : "暂存区未核对";
  return `接续时主目录 HEAD 与${source}${previous === current.head ? "一致" : "不同"}，${staged}；未核对工作区文件和子模块。`;
}
