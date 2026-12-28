import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSeccompBpfFd } from "../sandbox/linux-seccomp.js";
import { isPathInside } from "../sandbox/protected-subpaths.js";
import { windowsPluginLaunch } from "./windows-launch.js";

/** No user-controlled shell, inherited environment, child-selected sandbox or unrestricted fallback. */
export interface PluginLaunch {
  executable: string;
  args: string[];
  /** Only the executable's code. Workspaces and persistent grants are NOT mounts. */
  code: string[];
  env?: Record<string, string>;
}

export function seatbeltPolicy(executable: string, code: string[], cwd: string) {
  const quote = (p: string) => {
    if (/[\x00-\x1f\x7f]/.test(p)) throw new Error("插件路径含控制字符");
    return JSON.stringify(p);
  };
  const parents = new Set<string>();
  for (const file of [executable, cwd, ...code]) {
    for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) parents.add(dir);
  }
  return [
    "(version 1)", "(deny default)",
    `(allow process-exec (literal ${quote(executable)}))`,
    "(allow sysctl-read)",
    // getcwd(3) needs read access to the private, empty working directory.
    // Never use a subpath here. No workspace, home or writable mount.
    `(allow file-read* (literal ${quote(cwd)}))`,
    ...[...parents].map(p => `(allow file-read-metadata (literal ${quote(p)}))`),
    '(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
    `(allow file-read* file-map-executable (literal ${quote(executable)}) (subpath "/System/Library") (subpath "/usr/lib"))`,
    // Rosetta 2 maps the signed translator before the x64 executable can enter Node.
    '(allow file-read* file-map-executable (literal "/Library/Apple/usr/libexec/oah/libRosettaRuntime"))',
    ...code.map(p => `(allow file-read* (${fs.statSync(p).isDirectory() ? "subpath" : "literal"} ${quote(p)}))`)
  ].join("\n");
}

function linuxLaunch(exe: string, args: string[], code: string[], cwd: string) {
  const bwrap = ["/usr/bin/bwrap", "/bin/bwrap"].find(file => fs.existsSync(file));
  if (!bwrap) throw new Error("系统缺少 bubblewrap，无法隔离插件");
  const flags = ["--die-with-parent", "--new-session", "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL",
    "--proc", "/proc", "--dev", "/dev", "--dir", cwd, "--chdir", cwd];
  for (const lib of ["/lib", "/lib64", "/usr/lib", "/usr/lib64", "/etc/ld.so.cache"]) {
    if (fs.existsSync(lib)) flags.push("--ro-bind", lib, lib);
  }
  for (const file of new Set([exe, ...code])) flags.push("--ro-bind", file, file);
  const filter = openSeccompBpfFd({ denyNetworkSockets: true, plugin: true });
  if (!filter) throw new Error("内核架构不支持插件隔离");
  return { executable: bwrap, args: [...flags, "--remount-ro", "/", "--seccomp", "3", "--", exe, ...args],
    filter };
}

const unsafe = /^(PATH|HOME|USERPROFILE|TMP|TEMP|TMPDIR|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|SHELL|BASH_ENV|ENV|IFS|ZDOTDIR|GCONV_PATH|NODE_.*|DYLD_.*|LD_.*|PYTHON.*|RUBY.*|PERL.*|BUN_.*|ELECTRON_.*|.*_PROXY)$/i;
export function isolatedEnvironment(home: string, explicit: Record<string, string> = {}) {
  const env: Record<string, string> = { HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    PATH: process.platform === "win32" ? path.join(process.env.SystemRoot!, "System32") : "/usr/bin:/bin",
    LANG: "en_US.UTF-8", NODE_ENV: "production" };
  if (process.platform === "win32") Object.assign(env, {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home
  });
  for (const [key, value] of Object.entries(explicit)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || unsafe.test(key) || typeof value !== "string" || value.includes("\0")) {
      throw new Error(`禁止向插件传入环境变量 ${key}`);
    }
    env[key] = value;
  }
  return env;
}

/** Validate the registered package boundary before deriving any code mounts. */
export function resolvePluginEntry(directory: string, entry?: string) {
  if (!directory || !entry || !path.isAbsolute(directory)) throw new Error("插件缺少代码根目录或运行入口");
  const candidate = path.resolve(directory, entry);
  if (!isPathInside(directory, candidate)) throw new Error("插件入口超出代码目录");
  const file = fs.realpathSync(candidate);
  if (!isPathInside(fs.realpathSync(directory), file) || !fs.statSync(file).isFile()) {
    throw new Error("插件入口必须是代码目录内的普通文件");
  }
  return file;
}

const remaps = new WeakMap<ChildProcessWithoutNullStreams, (file: string) => string>();

/** IPC paths, like argv, must point into the process's own staged code tree. */
export function isolatedCodePath(child: ChildProcessWithoutNullStreams, file: string) {
  const resolved = fs.realpathSync(file);
  return remaps.get(child)?.(resolved) ?? resolved;
}

export function spawnIsolatedPlugin(input: PluginLaunch): ChildProcessWithoutNullStreams {
  const executable = fs.realpathSync(input.executable);
  const code = [...new Set(input.code.map(p => fs.realpathSync(p)))];
  for (const root of code) {
    if (root === path.parse(root).root || root === os.homedir() || root === fs.realpathSync(os.tmpdir())) {
      throw new Error("插件代码目录过宽");
    }
  }
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-child-"));
  const cleanup = () => {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* OS teardown may still hold the file */ }
  };
  let filter: ReturnType<typeof openSeccompBpfFd> = null;
  try {
    const env = isolatedEnvironment(cwd, input.env);
    let program: { executable: string; args: string[]; rewrite?: (value: string) => string };
    switch (process.platform) {
      case "darwin":
        program = { executable: "/usr/bin/sandbox-exec",
          args: ["-p", seatbeltPolicy(executable, code, cwd), executable, ...input.args] };
        break;
      case "linux": {
        const launch = linuxLaunch(executable, input.args, code, cwd);
        filter = launch.filter;
        program = launch;
        break;
      }
      case "win32":
        program = windowsPluginLaunch(executable, input.args, code, cwd);
        break;
      default:
        throw new Error("当前平台没有可用的插件隔离后端");
    }
    const child = spawn(program.executable, program.args, {
      cwd, env, shell: false, windowsHide: true,
      stdio: filter ? ["pipe", "pipe", "pipe", filter.fd] : ["pipe", "pipe", "pipe"]
    }) as ChildProcessWithoutNullStreams;
    if (program.rewrite) remaps.set(child, program.rewrite);
    child.once("close", cleanup);
    child.once("error", () => { if (!child.pid) cleanup(); });
    return child;
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    filter?.cleanup();
  }
}
