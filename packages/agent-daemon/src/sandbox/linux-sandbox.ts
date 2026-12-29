import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SandboxNetworkMode } from "@myagent/protocol-sdk";
import type { SandboxMode } from "../config.js";
import type { SandboxedSpawn } from "./terminal-launch.js";
import { openSeccompBpfFd, resolveSeccompArch } from "./linux-seccomp.js";
import { DEFAULT_PROTECTED_SUBPATH_NAMES, collectSensitiveReadPaths, collectProtectedSubpaths, isManagedWorkspace, isPathInside, realpathOrResolve } from "./protected-subpaths.js";

const BWRAP = "/usr/bin/bwrap";

export type LinuxOptions = {
  workspaceRoot?: string;
  extraRoots?: readonly string[];
  /** 用户配置的额外可写根目录（对标 Codex writable_roots） */
  extraWritableRoots?: readonly string[];
  mode: Exclude<SandboxMode, "full-access">;
  allowNetwork: boolean;
  networkMode?: SandboxNetworkMode;
  protectedRoots?: readonly string[];
  engineHome?: string;
  /** 工作区可写模式下是否将 .git 等元数据子路径覆写挂载为只读（默认 true，对标 Codex） */
  protectGitDir?: boolean;
  denySensitiveReads?: boolean;
  /** 是否排除 /tmp 挂载为可写 tmpfs（只读模式下也可禁用） */
  excludeSlashTmp?: boolean;
  /** 是否在 bwrap 命令参数中启用 `--seccomp 3` */
  seccompFd?: number;
};

function systemMounts(): string[] {
  const args = ["--ro-bind", "/usr", "/usr"];
  for (const dir of ["/bin", "/sbin", "/lib", "/lib64"]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      const target = fs.realpathSync(dir);
      if (!isPathInside("/usr", target)) throw new Error("Unsupported system directory layout");
      args.push("--symlink", target, dir);
    } else if (stat?.isDirectory()) args.push("--ro-bind", dir, dir);
  }
  return args;
}

export function linuxSandboxArgs(options: LinuxOptions, command: readonly string[]): string[] {
  const networkMode: SandboxNetworkMode = options.networkMode ?? (options.allowNetwork ? "full" : "off");
  if (networkMode === "restricted") throw new Error("bubblewrap 无法强制使用受限网络代理");
  const effectiveAllowNetwork = networkMode === "full";

  const args = [
    "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    "--new-session", "--die-with-parent", "--cap-drop", "ALL", ...systemMounts(),
    "--proc", "/proc", "--dev", "/dev",
    ...(options.excludeSlashTmp ? [] : ["--tmpfs", "/tmp", "--dir", "/tmp/ocira-home"]),
    "--setenv", "HOME", "/tmp/ocira-home", "--setenv", "TMPDIR", "/tmp",
    "--setenv", "PATH", "/usr/bin:/bin:/usr/sbin:/sbin"
  ];
  if (!effectiveAllowNetwork) args.push("--unshare-net");
  if (typeof options.seccompFd === "number" && options.seccompFd >= 3) {
    args.push("--seccomp", String(options.seccompFd));
  }

  const etcFiles = ["/etc/ld.so.cache", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf"];
  if (effectiveAllowNetwork) etcFiles.push("/etc/resolv.conf", "/etc/hosts", "/etc/ssl/certs", "/etc/ca-certificates");
  for (const file of etcFiles) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() || stat?.isDirectory()) args.push("--ro-bind", file, file);
  }

  if (options.workspaceRoot) {
    const configuredWritable = (options.extraWritableRoots ?? [])
      .map((r) => r.trim())
      .filter((r) => Boolean(r) && fs.existsSync(r));
    const roots = [options.workspaceRoot, ...(options.extraRoots ?? []), ...configuredWritable].map((root) =>
      fs.realpathSync(root)
    );
    const protectedRoots = (options.protectedRoots ?? []).map((root) => realpathOrResolve(root));
    const uniqueRoots = [...new Set(roots)];
    const names = DEFAULT_PROTECTED_SUBPATH_NAMES.filter(name => name !== ".git" || options.protectGitDir !== false);
    const metadata = uniqueRoots.flatMap((root) => names.map((leaf) => path.join(root, leaf)));
    if (options.denySensitiveReads !== false) protectedRoots.push(...collectSensitiveReadPaths({ workspaceRoots: [] }));
    for (const dir of uniqueRoots) {
      if (metadata.some((entry) => isPathInside(entry, dir))) {
        throw new Error("不能把受保护项目元数据作为终端根目录");
      }
      const blocked = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/proc", "/dev", "/run", "/sys", "/etc", "/tmp/ocira-home", ...protectedRoots];
      if (!fs.statSync(dir).isDirectory() || ["/", "/home", "/tmp", "/var", "/var/tmp", "/opt", "/mnt", "/media", "/root"].includes(dir)
        || blocked.some(p => (isPathInside(p, dir) || isPathInside(dir, p)) &&
          !(p === options.engineHome && dir === roots[0] && isManagedWorkspace(p, dir)))) {
        throw new Error("工作区与系统或引擎保护目录重叠，不能启用终端隔离");
      }
      args.push(options.mode === "read-only" ? "--ro-bind" : "--bind", dir, dir);
    }
    // 对标 Codex bwrap：在 workspace-write 下把 .git / .myagent / .ocira / .codex / .agents 覆写挂载为只读，并拒绝符号链接伪造
    if (options.mode === "workspace-write") {
      const roMounted = new Set<string>();
      for (const dir of uniqueRoots) {
        for (const leaf of names) {
          const entry = path.join(dir, leaf);
          const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
          if (!stat) continue;
          if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) {
            throw new Error("工作区保护元数据必须为普通文件或目录");
          }
          if (!roMounted.has(entry)) {
            roMounted.add(entry);
            args.push("--ro-bind", entry, entry);
          }
        }
      }
      const protectedInfo = collectProtectedSubpaths({
        writableRoots: uniqueRoots,
        protectGitDir: options.protectGitDir
      });
      for (const subpath of protectedInfo.existingPaths) {
        if (!roMounted.has(subpath) && uniqueRoots.some((root) => isPathInside(root, subpath) && subpath !== root)) {
          roMounted.add(subpath);
          args.push("--ro-bind", subpath, subpath);
        }
      }
    }
    args.push("--chdir", roots[0]);
  }
  return [...args, "--", ...command];
}

const probes = new Map<boolean, { time: number; available: boolean; seccompEnabled: boolean; detail: string }>();

export function probeLinuxSandbox(allowNetwork: boolean): { available: boolean; seccompEnabled: boolean; detail: string } {
  if (process.platform !== "linux") {
    return { available: false, seccompEnabled: false, detail: "非 Linux 平台" };
  }
  const cached = probes.get(allowNetwork);
  if (cached && Date.now() - cached.time < 30_000) {
    return { available: cached.available, seccompEnabled: cached.seccompEnabled, detail: cached.detail };
  }
  let available = false;
  let seccompEnabled = false;
  let detail = "未找到可信的 /usr/bin/bwrap";
  try {
    const bin = fs.statSync(BWRAP);
    if (bin.isFile() && (bin.mode & 0o022) === 0) {
      // 优先探测 bwrap + Seccomp-BPF 双层内核隔离；若宿主机内核/容器不支持 seccomp 再回退纯 bwrap 探测
      if (resolveSeccompArch()) {
        const seccomp = openSeccompBpfFd({ denyNetworkSockets: !allowNetwork });
        if (seccomp) {
          try {
            const probeWithSeccomp = spawnSync(
              BWRAP,
              linuxSandboxArgs({ mode: "read-only", allowNetwork, seccompFd: 3 }, ["/bin/true"]),
              {
                cwd: "/",
                env: { PATH: "/usr/bin:/bin" },
                stdio: ["ignore", "ignore", "ignore", seccomp.fd],
                timeout: 1_500
              }
            );
            if (probeWithSeccomp.status === 0) {
              available = true;
              seccompEnabled = true;
              detail = allowNetwork
                ? "Linux Bubblewrap + Seccomp-BPF 双层内核沙箱已验证可用"
                : "Linux Bubblewrap + Seccomp-BPF + 断网命名空间沙箱已验证可用";
            }
          } finally {
            seccomp.cleanup();
          }
        }
      }

      if (!available) {
        const probe = spawnSync(BWRAP, linuxSandboxArgs({ mode: "read-only", allowNetwork }, ["/bin/true"]), {
          cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 1_500
        });
        available = probe.status === 0;
        detail = available
          ? allowNetwork
            ? "Linux Bubblewrap 命名空间沙箱已验证可用"
            : "Linux Bubblewrap 命名空间 + 断网隔离已验证可用"
          : `bwrap 内核命名空间探针失败（退出码 ${probe.status ?? "unknown"}）`;
      }
    } else {
      detail = "/usr/bin/bwrap 权限不安全（允许组或其他用户写入）";
    }
  } catch (err) {
    detail = `bwrap 探测失败: ${err instanceof Error ? err.message : String(err)}`;
  }
  probes.set(allowNetwork, { time: Date.now(), available, seccompEnabled, detail });
  return { available, seccompEnabled, detail };
}

/** Test the actual kernel namespace setup, not just whether a binary exists. */
export function isLinuxSandboxAvailable(allowNetwork: boolean): boolean {
  return probeLinuxSandbox(allowNetwork).available;
}

export function wrapWithLinuxSandbox(command: string, options: LinuxOptions): SandboxedSpawn {
  const networkMode: SandboxNetworkMode = options.networkMode ?? (options.allowNetwork ? "full" : "off");
  if (networkMode === "restricted") throw new Error("bubblewrap 无法强制使用受限网络代理");
  const probe = probeLinuxSandbox(networkMode === "full");
  if (!probe.available) throw new Error(probe.detail);
  const seccomp = probe.seccompEnabled ? openSeccompBpfFd({ denyNetworkSockets: networkMode === "off" }) : null;
  if (probe.seccompEnabled && !seccomp) throw new Error("创建 Seccomp 过滤器失败");
  try {
    return {
      file: BWRAP,
      args: linuxSandboxArgs({ ...options, seccompFd: seccomp ? 3 : undefined }, ["/bin/sh", "-c", command]),
      backend: "linux-bwrap",
      networkIsolated: networkMode === "off",
      extraFd: seccomp?.fd,
      envOverride: linuxSandboxEnv(),
      cleanup: () => seccomp?.cleanup()
    };
  } catch (error) {
    seccomp?.cleanup();
    throw error;
  }
}

export function linuxSandboxEnv(): Record<string, string> {
  return { PATH: "/usr/bin:/bin", LANG: process.env.LANG ?? "C.UTF-8", TERM: "dumb" };
}
