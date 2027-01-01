import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

function git(cwd: string, args: string[], input?: string) {
  return execFileSync("git", args, {
    cwd, input, encoding: "utf8", timeout: 5_000, stdio: ["pipe", "pipe", "pipe"]
  }).trimEnd();
}

function config(cwd: string, key: string, type: "--path" | "--bool") {
  try { return git(cwd, ["config", type, "--get", key]); }
  catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
}

function dependencyPaths(root: string) {
  const paths = ["node_modules"];
  for (const container of ["apps", "packages"]) {
    const dir = path.join(root, container);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
      if (child.isDirectory() && !/[\r\n\\]/u.test(child.name)) paths.push(container + "/" + child.name + "/node_modules");
    }
  }
  return paths;
}

function canLink(repo: string, checkout: string, name: string) {
  const dest = path.join(checkout, name);
  try {
    // A different base revision can replace an entire package with a link.
    // Never materialize dependencies through a path outside this checkout.
    const parent = path.dirname(dest);
    return !fs.lstatSync(dest, { throwIfNoEntry: false }) &&
      fs.realpathSync(parent) === parent && fs.lstatSync(path.join(repo, name)).isDirectory();
  } catch { return false; }
}

const registry = "ocira-dependency-links.json";

function inheritedExcludes(checkout: string) {
  const configured = config(checkout, "core.excludesFile", "--path");
  const file = configured !== undefined ? path.resolve(checkout, configured)
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "git", "ignore");
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("无法合并原有 Git 排除规则");
  return fs.readFileSync(file, "utf8");
}

/** In a linked checkout Git resolves --git-path info/exclude to the *common*
 * directory. Bind our private file explicitly. No ignore rule or core setting
 * should reach the primary checkout or its siblings. */
function installExcludes(checkout: string, linked: string[]) {
  const [dir, common] = git(checkout, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]).split(/\r?\n/u);
  if (!dir || !common || path.dirname(dir) !== path.join(common, "worktrees")) throw new Error("缺少独立的工作树元数据");
  const info = path.join(dir, "info");
  fs.mkdirSync(info, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(info).isDirectory()) throw new Error("工作树元数据无效");
  const exclude = path.join(info, "exclude");
  const inherited = inheritedExcludes(checkout);
  const patterns = linked.map(file => "/" + file.replace(/[?*[\]\\]/gu, "\\$&"));
  const visible = () => git(checkout,
    ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...linked]);
  // Repositories using "node_modules" without a slash already hide the link.
  // Keep the ownership record, but do not enable a config extension needlessly.
  const bind = !!visible();
  const enable = bind && config(checkout, "extensions.worktreeConfig", "--bool") !== "true";
  if (enable) {
    // Enabling the extension must not change an existing checkout's settings.
    // Do not migrate a bare/custom repository or activate dormant overrides.
    if (config(checkout, "core.bare", "--bool") === "true" || config(checkout, "core.worktree", "--path") ||
        fs.existsSync(path.join(common, "config.worktree")) ||
        fs.readdirSync(path.dirname(dir)).some(id => fs.existsSync(path.join(path.dirname(dir), id, "config.worktree")))) {
      throw new Error("仓库已有独立工作树配置");
    }
  }
  // --worktree silently falls back to --local on older configurations.
  // Bind the exact private file and never overwrite an existing override.
  const privateConfig = path.join(dir, "config.worktree");
  if (bind && fs.lstatSync(privateConfig, { throwIfNoEntry: false })) {
    if (!fs.lstatSync(privateConfig).isFile() ||
        git(checkout, ["config", "--file", privateConfig, "--name-only", "--list"])
          .split(/\r?\n/u).some(key => key.toLowerCase() === "core.excludesfile")) {
      throw new Error("工作树已有独立排除设置");
    }
  }
  const manifest = path.join(info, registry);
  let installed = false, bound = false;
  fs.writeFileSync(exclude, [inherited, "# Ocira dependency links", ...patterns, ""].join("\n"),
    { mode: 0o600, flag: "wx" });
  try {
    if (enable) git(checkout, ["config", "--local", "extensions.worktreeConfig", "true"]);
    if (bind) {
      git(checkout, ["config", "--file", privateConfig, "core.excludesFile", exclude]);
      bound = true;
      if (visible()) throw new Error("工作树未应用依赖排除规则");
    }
    // Record ownership only after Git has actually hidden all of the links.
    fs.writeFileSync(manifest, JSON.stringify(linked), { mode: 0o600, flag: "wx" });
    installed = true;
  } finally {
    if (!installed) {
      try {
        if (bound) git(checkout, ["config", "--file", privateConfig, "--fixed-value", "--unset", "core.excludesFile", exclude]);
      } finally { fs.unlinkSync(exclude); }
    }
  }
}

/** Link only dependency directories ignored by the source checkout. The links
 * are optional. On unsupported Git layouts leave no dirty synthetic files. */
export function linkIgnoredNodeModules(repo: string, worktreePath: string) {
  const linked: string[] = [];
  const checkout = fs.realpathSync(worktreePath);
  try {
    const candidates = dependencyPaths(repo).filter(name => canLink(repo, checkout, name));
    if (!candidates.length) return;
    const ignored = new Set(git(repo, ["check-ignore", "-z", "--stdin"], candidates.join("\0") + "\0").split("\0"));
    for (const name of candidates) {
      if (!ignored.has(name)) continue;
      try {
        fs.symlinkSync(path.join(repo, name), path.join(checkout, name), "dir");
        linked.push(name);
      } catch { /* Optional dependency, e.g. unavailable Windows symlink privileges. */ }
    }
    if (linked.length) installExcludes(checkout, linked);
  } catch {
    for (const name of linked) {
      const dest = path.join(checkout, name);
      try {
        if (fs.readlinkSync(dest) === path.join(repo, name)) fs.unlinkSync(dest);
      } catch { /* Never remove a replacement. */ }
    }
  }
}

/** Git excludes are path-based. Inspect the exact owned links separately so
 * replacing one with user data cannot make a modified checkout look clean. */
export function replacedDependencyLinks(checkout: string, repo: string): string[] {
  const file = path.join(checkout, ".git");
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const dir = /^gitdir: (.+)$/mu.exec(fs.readFileSync(file, "utf8"))?.[1]?.trimEnd();
  if (!dir) return [];
  const manifest = path.resolve(checkout, dir, "info", registry);
  if (!fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) return [];
  const paths: unknown = JSON.parse(fs.readFileSync(manifest, "utf8"));
  if (!Array.isArray(paths)) throw new Error("工作树依赖记录无效");
  return paths.filter(name => {
    if (typeof name !== "string" || !/^(?:(?:apps|packages)\/[^/\\\r\n]+\/)?node_modules$/u.test(name) ||
        name.split("/").includes("..")) throw new Error("工作树依赖路径无效");
    const dest = path.join(checkout, name);
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    return !!stat && (!stat.isSymbolicLink() || fs.readlinkSync(dest) !== path.join(repo, name));
  });
}
