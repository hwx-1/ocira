import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SandboxMode } from "../config.js";
import type { SandboxedSpawn } from "./seatbelt.js";
import { PROJECT_CONTROL_PATHS } from "./project-control-paths.js";

const BWRAP = "/usr/bin/bwrap";


type LinuxOptions = {
  workspaceRoot?: string;
  extraRoots?: readonly string[];
  mode: Exclude<SandboxMode, "full-access">;
  allowNetwork: boolean;
  protectedRoots?: readonly string[];
};
const inside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel === "" || !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
};

function systemMounts(): string[] {
  const args = ["--ro-bind", "/usr", "/usr"];
  for (const dir of ["/bin", "/sbin", "/lib", "/lib64"]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      const target = fs.realpathSync(dir);
      if (!inside("/usr", target)) throw new Error("Unsupported system directory layout");
      args.push("--symlink", target, dir);
    } else if (stat?.isDirectory()) args.push("--ro-bind", dir, dir);
  }
  return args;
}

export function linuxSandboxArgs(options: LinuxOptions, command: readonly string[]): string[] {
  const args = [
    "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    "--new-session", "--die-with-parent", "--cap-drop", "ALL", ...systemMounts(),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/ocira-home",
    "--setenv", "HOME", "/tmp/ocira-home", "--setenv", "TMPDIR", "/tmp",
    "--setenv", "PATH", "/usr/bin:/bin:/usr/sbin:/sbin"
  ];
  if (!options.allowNetwork) args.push("--unshare-net");
  const etcFiles = ["/etc/ld.so.cache", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf"];
  if (options.allowNetwork) etcFiles.push("/etc/resolv.conf", "/etc/hosts", "/etc/ssl/certs");
  for (const file of etcFiles) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() || stat?.isDirectory()) args.push("--ro-bind", file, file);
  }

  if (options.workspaceRoot) {
    const roots = [options.workspaceRoot, ...(options.extraRoots ?? [])].map(root => fs.realpathSync(root));
    const protectedRoots = (options.protectedRoots ?? []).map(root => {
      try { return fs.realpathSync(root); } catch { return path.resolve(root); }
    });
    const metadata = [...new Set(roots)].flatMap(root => PROJECT_CONTROL_PATHS.map(leaf => path.join(root, leaf)));
    for (const dir of new Set(roots)) {
      if (metadata.some(entry => inside(entry, dir))) throw new Error("不能把受保护项目元数据作为终端根目录");
      const blocked = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/proc", "/dev", "/run", "/sys", "/etc", "/tmp/ocira-home", ...protectedRoots];
      if (!fs.statSync(dir).isDirectory() || ["/", "/home", "/tmp", "/var", "/var/tmp", "/opt", "/mnt", "/media", "/root"].includes(dir)
        || blocked.some(p => inside(p, dir) || inside(dir, p))) {
        throw new Error("工作区与系统或引擎保护目录重叠，不能启用终端隔离");
      }
      args.push(options.mode === "read-only" ? "--ro-bind" : "--bind", dir, dir);
    }
    if (options.mode === "workspace-write") {
      for (const dir of new Set(roots)) {
        for (const leaf of PROJECT_CONTROL_PATHS) {
          const entry = path.join(dir, leaf);
          const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
          if (!stat) continue;
          if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) {
            throw new Error("工作区保护元数据必须为普通文件或目录");
          }
          args.push("--ro-bind", entry, entry);
        }
      }
    }
    args.push("--chdir", roots[0]);
  }
  return [...args, "--", ...command];
}

const probes = new Map<boolean, { time: number; available: boolean }>();

/** Test the actual kernel namespace setup, not just whether a binary exists. */
export function isLinuxSandboxAvailable(allowNetwork: boolean): boolean {
  if (process.platform !== "linux") return false;
  const cached = probes.get(allowNetwork);
  if (cached && Date.now() - cached.time < 30_000) return cached.available;
  let available = false;
  try {
    const bin = fs.statSync(BWRAP);
    if (bin.isFile() && (bin.mode & 0o022) === 0) {
      const probe = spawnSync(BWRAP, linuxSandboxArgs({ mode: "read-only", allowNetwork }, ["/bin/true"]), {
        cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 1_000
      });
      available = probe.status === 0;
    }
  } catch { /* no tested confinement */ }
  probes.set(allowNetwork, { time: Date.now(), available });
  return available;
}

export function wrapWithLinuxSandbox(command: string, options: LinuxOptions): SandboxedSpawn {
  return {
    file: BWRAP,
    args: linuxSandboxArgs(options, ["/bin/sh", "-c", command]),
    cleanup: () => {}
  };
}

export function linuxSandboxEnv(): Record<string, string> {
  return { PATH: "/usr/bin:/bin", LANG: process.env.LANG ?? "C.UTF-8", TERM: "dumb" };
}
