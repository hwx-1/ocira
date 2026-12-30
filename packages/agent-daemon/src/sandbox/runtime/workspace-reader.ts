import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SearchMatcher } from "./search-matcher.js";
import { buildSandboxEnv } from "../env-policy.js";
import { readBoundedFile } from "../../system/file-reader.js";

const git = promisify(execFile);
const ignored = new Set([".git", "node_modules", ".pnpm-store", ".next", ".turbo", "dist", "build", "target", ".venv", "__pycache__"]);
const MAX_MATCHES = 80;
const MAX_FILES = 8000;
const REGEX_META_RE = /[.*+?^$(){}|[\]\\]/;
/** Regex constructs supported by JS RegExp but unsupported/divergent in POSIX ERE (e.g. macOS BSD git grep -E). */
const JS_ONLY_REGEX_RE = /\\(?:[sSdDwWbBpPux0-9]|k<)|\(\?[=!<:]|\(\?[a-z-]*[:)]/;

export type WorkspaceSearchMode = "literal" | "ere" | "js-regex";

/** Classify a search query once so Git and filesystem backends share identical matching semantics. */
export function classifySearchQuery(query: string): WorkspaceSearchMode {
  if (!REGEX_META_RE.test(query)) return "literal";
  try {
    new RegExp(query);
  } catch {
    return "literal";
  }
  return JS_ONLY_REGEX_RE.test(query) ? "js-regex" : "ere";
}

export function relativeToolPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

/** Git's optional index refresh would turn a parallel status query into a writer. */
export async function gitRead(cwd: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Never inherit daemon credentials, GIT_DIR or GIT_WORK_TREE. They can
  // redirect a query to the repository used to start the desktop app.
  const env = buildSandboxEnv({ networkMode: "off" });
  if (process.platform === "win32") {
    for (const name of ["SystemRoot", "WINDIR", "PATH", "PATHEXT", "TEMP", "TMP"]) {
      if (process.env[name]) env[name] = process.env[name]!;
    }
  }
  const result = await git("git", ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd, signal, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 20_000, killSignal: "SIGKILL",
    windowsHide: true, env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }
  });
  signal?.throwIfAborted();
  return result.stdout;
}

/** A directory selected before an await can since have become a link. */
async function entriesIn(dir: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    if (fs.realpathSync(dir) !== dir) return [];
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return fs.realpathSync(dir) === dir ? entries : [];
  } catch { return []; }
  finally { signal?.throwIfAborted(); }
}

export async function listDirectory(root: string, startDir: string, depthCap: number, itemCap: number, signal?: AbortSignal) {
  const items: Array<{ path: string; type: "file" | "dir" }> = [];
  let truncated = false;
  async function walk(dir: string, depth: number) {
    if (items.length >= itemCap) { truncated = true; return; }
    const entries = await entriesIn(dir, signal);
    entries.sort((a, b) => a.isDirectory() !== b.isDirectory() ? a.isDirectory() ? -1 : 1 : a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (items.length >= itemCap) { truncated = true; return; }
      if (entry.isDirectory() && ignored.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      const rel = relativeToolPath(root, child) || entry.name;
      if (entry.isDirectory()) {
        items.push({ path: rel + "/", type: "dir" });
        if (depth < depthCap) await walk(child, depth + 1);
      } else items.push({ path: rel, type: "file" });
    }
  }
  await walk(startDir, 1);
  return { count: items.length, truncated, entries: items };
}

async function searchFiles(root: string, startDir: string, query: string, pattern: string, signal?: AbortSignal) {
  const matcher = new SearchMatcher(query);
  // A wildcard is a sequence of fixed-width fragments. Searching them in
  // order avoids backtracking across an arbitrary number of '*' characters.
  const fragments = pattern.split(/\*+/).filter(Boolean).map((part, i, parts) => {
    const start = i === 0 && !pattern.startsWith("*") ? "^" : "";
    const end = i === parts.length - 1 && !pattern.endsWith("*") ? "$" : "";
    const literal = part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("?", ".");
    return new RegExp(start + literal + end, "is");
  });
  const matchesPattern = (file: string) => {
    let rest = relativeToolPath(startDir, file);
    for (const fragment of fragments) {
      const match = fragment.exec(rest);
      if (!match) return false;
      rest = rest.slice(match.index + match[0].length);
    }
    return true;
  };
  let visited = 0;
  const matches: string[] = [];
  let batch: string[] = [];
  async function flush() {
    const files = batch;
    batch = [];
    // Read a small window at a time. Combine in traversal order regardless of I/O order.
    const results = await Promise.all(files.map(async file => {
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 512 * 1024) return;
        return await readBoundedFile(file, signal);
      } catch { return; }
    }));
    signal?.throwIfAborted();
    const page = results.flatMap(file => file && !file.binary && !file.truncated
      ? [{ path: relativeToolPath(root, file.path), text: file.content }] : []);
    matches.push(...await matcher.scan({ files: page, remaining: MAX_MATCHES - matches.length }, signal));
  }
  async function walk(dir: string) {
    const entries = await entriesIn(dir, signal);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (matches.length >= MAX_MATCHES || visited >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) await walk(full);
      } else if (entry.isFile()) {
        visited++;
        if (pattern && !matchesPattern(full)) continue;
        batch.push(full);
        if (batch.length === 4) await flush();
      }
    }
  }
  try {
    await walk(startDir);
    if (batch.length) await flush();
    return matches;
  } finally {
    await matcher.close();
  }
}

export async function searchWorkspace(root: string, dir: string, query: string, filePattern?: string, signal?: AbortSignal) {
  const pattern = filePattern?.trim() || "";
  if (pattern.includes(":") || path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) {
    return { error: "filePattern 仅接受所选目录内的相对文件名或通配符" };
  }
  const mode = classifySearchQuery(query);
  const rel = relativeToolPath(root, dir);
  const target = rel && pattern ? rel + "/" + pattern : rel || pattern;
  if (mode !== "js-regex") {
    try {
      // grep distinguishes no matches (1) from a non-Git directory or unsupported regex (128).
      // Use -F for plain/invalid-regex literals and -E for POSIX extended regexes (supporting |, +, ?, ()),
      // plus --untracked so newly created non-ignored files in a worktree are immediately searchable.
      const flag = mode === "literal" ? "-F" : "-E";
      const args = ["grep", "--threads=1", "-n", "-I", "--untracked", flag, "-e", query, "--", target ? "./" + target : "."];
      const out = await gitRead(root, args, signal);
      const lines = out.split("\n").filter(Boolean);
      return { truncated: lines.length > MAX_MATCHES, matches: lines.slice(0, MAX_MATCHES).join("\n") || "未找到匹配项" };
    } catch (error) {
      signal?.throwIfAborted();
      const cause = error as { code?: number | string; killed?: boolean };
      if (cause.code === 1) return { matches: "未找到匹配项" };
      if (cause.killed) return { error: "Git 搜索超时，请缩小搜索范围" };
    }
  }
  try {
    const matches = await searchFiles(root, dir, query, pattern, signal);
    return { truncated: matches.length >= MAX_MATCHES, matches: matches.join("\n") || "未找到匹配项" };
  } catch (error) {
    signal?.throwIfAborted();
    return { error: error instanceof Error ? error.message : "搜索未完成" };
  }
}
