import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { detectSandboxDenial } from "./denial-detector.js";
import { buildSandboxEnv, isSecretEnvKey } from "./env-policy.js";
import {
  AUDIT_ARCH_AARCH64,
  AUDIT_ARCH_X86_64,
  SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO_EPERM,
  SECCOMP_RET_KILL_THREAD,
  buildSeccompFilterInstructions,
  encodeSeccompBpf
} from "./linux-seccomp.js";
import {
  SandboxNetworkProxy,
  evaluateDomainPolicy,
  isPrivateOrLocalIp,
  matchDomainPattern
} from "./network-proxy.js";
import { getSandboxCapabilities } from "./os-sandbox.js";
import { collectProtectedSubpaths, collectSensitiveReadPaths } from "./protected-subpaths.js";
import { buildSeatbeltProfile } from "./seatbelt.js";
import {
  assertSafeWindowsPath,
  buildRestrictedTokenLauncherArgs,
  buildWindowsSandboxLauncherSource,
  buildWslSandboxArgs,
  toWslPath,
  windowsSandboxEnv
} from "./windows-sandbox.js";

describe("Codex-aligned cross-OS sandbox", () => {
  it("collects protected subpaths including .git worktree gitdir pointers and agent config dirs", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-protected-"));
    const repo = path.join(base, "repo");
    const worktreeGitDir = path.join(base, "repo-gitdir");
    const engineHome = path.join(base, "myagent-home");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(worktreeGitDir, { recursive: true });
    fs.mkdirSync(path.join(repo, ".ocira"), { recursive: true });
    fs.mkdirSync(engineHome, { recursive: true });
    fs.writeFileSync(path.join(repo, ".git"), `gitdir: ${worktreeGitDir}\n`, "utf8");

    try {
      const info = collectProtectedSubpaths({
        writableRoots: [repo],
        protectedRoots: [engineHome],
        protectGitDir: true
      });
      const realRepo = fs.realpathSync(repo);
      const realGitDir = fs.realpathSync(worktreeGitDir);
      const realHome = fs.realpathSync(engineHome);

      expect(info.paths).toContain(path.join(realRepo, ".git"));
      expect(info.paths).toContain(realGitDir);
      expect(info.paths).toContain(path.join(realRepo, ".ocira"));
      expect(info.paths).toContain(path.join(realRepo, ".myagent"));
      expect(info.paths).toContain(realHome);
      expect(info.existingPaths).toContain(path.join(realRepo, ".ocira"));
      expect(info.existingPaths).toContain(realGitDir);

      const withoutGit = collectProtectedSubpaths({
        writableRoots: [repo],
        protectGitDir: false
      });
      expect(withoutGit.names).not.toContain(".git");
      expect(withoutGit.names).toContain(".ocira");
      expect(withoutGit.names).toContain(".myagent");

      const sensitive = collectSensitiveReadPaths({
        workspaceRoots: [repo],
        protectedRoots: [engineHome],
        homeDir: base
      });
      expect(sensitive.some((p) => p.endsWith(`${path.sep}.ssh`))).toBe(true);
      expect(sensitive.some((p) => p.endsWith(`${path.sep}.aws`))).toBe(true);
      expect(sensitive).toContain(realHome);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("hardens macOS Seatbelt with sensitive read-deny, Mach restrictions, proxy pinning, and tmp exclusions", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-sb-profile-"));
    const repo = path.join(base, "workspace");
    const extraCache = path.join(base, "pnpm-cache");
    const engineHome = path.join(base, "engine-home");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(extraCache, { recursive: true });
    fs.mkdirSync(engineHome, { recursive: true });
    try {
      const realRepo = fs.realpathSync(repo);
      const realCache = fs.realpathSync(extraCache);
      const realHome = fs.realpathSync(engineHome);

      const restrictedProfile = buildSeatbeltProfile({
        workspaceRoot: repo,
        extraWritableRoots: [extraCache],
        mode: "workspace-write",
        allowNetwork: true,
        networkMode: "restricted",
        managedProxyPort: 45123,
        protectedRoots: [engineHome],
        protectGitDir: true,
        denySensitiveReads: true,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
        homeDir: base
      });
      // Kernel-pinned localhost proxy only (no blanket allow network*)
      expect(restrictedProfile).not.toContain("(allow network*)");
      expect(restrictedProfile).toContain('(allow network-outbound (remote ip "localhost:45123"))');
      // Mach pasteboard & accessibility blocked
      expect(restrictedProfile).toContain('com.apple.pasteboard.1');
      expect(restrictedProfile).toContain('com.apple.accessibility.');
      // Writable roots include workspace + extraWritableRoots, exclude /private/tmp
      expect(restrictedProfile).toContain(`(subpath "${realRepo}")`);
      expect(restrictedProfile).toContain(`(subpath "${realCache}")`);
      expect(restrictedProfile).not.toContain('(subpath "/private/tmp")');
      // Protected subpaths & sensitive reads blocked
      expect(restrictedProfile).toContain(`(require-not (subpath "${path.join(realRepo, ".git")}"))`);
      expect(restrictedProfile).toContain(`(deny file-write* (subpath "${path.join(realRepo, ".git")}"))`);
      expect(restrictedProfile).toContain(`(deny file-read-data (subpath "${realHome}"))`);
      expect(restrictedProfile).toContain(`(deny file-read-data (subpath "${path.join(fs.realpathSync(base), ".ssh")}"))`);

      const readOnlyProfile = buildSeatbeltProfile({
        workspaceRoot: repo,
        mode: "read-only",
        allowNetwork: false,
        networkMode: "off"
      });
      expect(readOnlyProfile).not.toContain("(allow network*)");
      expect(readOnlyProfile).not.toContain("network-outbound");
      expect(readOnlyProfile).not.toContain(`(subpath "${realRepo}")`);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("compiles valid Linux Seccomp-BPF cBPF programs for x64 and arm64", () => {
    for (const [arch, expectedAudit] of [
      ["x64", AUDIT_ARCH_X86_64],
      ["arm64", AUDIT_ARCH_AARCH64]
    ] as const) {
      const filtersNoNet = buildSeccompFilterInstructions({ arch, denyNetworkSockets: true });
      const filtersWithNet = buildSeccompFilterInstructions({ arch, denyNetworkSockets: false });

      // Arch check -> kill on mismatch
      expect(filtersNoNet[1].k).toBe(expectedAudit);
      expect(filtersNoNet[2].k).toBe(SECCOMP_RET_KILL_THREAD);
      // Tail ends with ALLOW then DENY_EPERM
      expect(filtersNoNet[filtersNoNet.length - 2].k).toBe(SECCOMP_RET_ALLOW);
      expect(filtersNoNet[filtersNoNet.length - 1].k).toBe(SECCOMP_RET_ERRNO_EPERM);
      // No-net filter has 3 extra socket family instructions
      expect(filtersNoNet.length).toBe(filtersWithNet.length + 3);

      // Verify every denied-syscall JEQ jumps cleanly to DENY_EPERM (last instruction)
      const denyIdx = filtersNoNet.length - 1;
      for (let i = 4; i < 4 + 20; i++) {
        expect(i + 1 + filtersNoNet[i].jt).toBe(denyIdx);
      }

      // Binary buffer matches 8-byte struct sock_filter ABI
      const buf = encodeSeccompBpf(filtersNoNet);
      expect(buf.length).toBe(filtersNoNet.length * 8);
      expect(buf.readUInt32LE(1 * 8 + 4)).toBe(expectedAudit >>> 0);
      expect(buf.readUInt32LE((filtersNoNet.length - 1) * 8 + 4)).toBe(SECCOMP_RET_ERRNO_EPERM);
    }
  });

  it("enforces domain policy, SSRF/private IP blocking, and auth on the managed local network proxy", async () => {
    expect(matchDomainPattern("registry.npmjs.org", "*.npmjs.org")).toBe(true);
    expect(matchDomainPattern("npmjs.org", "*.npmjs.org")).toBe(true);
    expect(matchDomainPattern("evilnpmjs.org", "*.npmjs.org")).toBe(false);
    expect(evaluateDomainPolicy("evil.com", ["github.com"], []).allowed).toBe(false);
    expect(evaluateDomainPolicy("github.com", [], []).allowed).toBe(false); // fail-closed
    expect(evaluateDomainPolicy("api.github.com", ["*.github.com"], ["api.github.com"]).allowed).toBe(false); // block wins

    expect(isPrivateOrLocalIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrLocalIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrLocalIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrLocalIp("172.16.1.1")).toBe(true);
    expect(isPrivateOrLocalIp("192.168.1.1")).toBe(true);
    expect(isPrivateOrLocalIp("::1")).toBe(true);
    expect(isPrivateOrLocalIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrLocalIp("fe80::1")).toBe(true);
    expect(isPrivateOrLocalIp("93.184.216.34")).toBe(false);

    const proxy = new SandboxNetworkProxy({
      allowedDomains: ["allowed.example", "ssrf.example"],
      blockedDomains: ["blocked.allowed.example"],
      resolveHost: async (host) => (host === "ssrf.example" ? ["169.254.169.254"] : ["93.184.216.34"])
    });
    const parsedUrl = new URL(proxy.proxyUrl);
    const validAuth = "Basic " + Buffer.from(`${parsedUrl.username}:${parsedUrl.password}`).toString("base64");
    expect(proxy.verifyAuthHeader(validAuth)).toBe(true);
    expect(proxy.verifyAuthHeader("Basic wrong")).toBe(false);
    expect(proxy.verifyAuthHeader(undefined)).toBe(false);

    // 1. Allowed public domain -> allowed with resolved public IP
    const ok = await proxy.authorizeTarget("CONNECT", "allowed.example", 443);
    expect(ok).toEqual({ allowed: true, targetIp: "93.184.216.34" });

    // 2. Blocked domain -> 403
    const blocked = await proxy.authorizeTarget("GET", "blocked.allowed.example", 80);
    expect(blocked).toMatchObject({ allowed: false, status: 403 });

    // 3. Domain allowed by name but DNS resolves to cloud metadata IP 169.254.169.254 -> 403 SSRF blocked!
    const ssrf = await proxy.authorizeTarget("CONNECT", "ssrf.example", 443);
    expect(ssrf).toMatchObject({ allowed: false, status: 403 });
    expect(!ssrf.allowed && ssrf.reason).toContain("169.254.169.254");
    expect(proxy.getAuditLog().some((e) => e.host === "ssrf.example" && !e.allowed)).toBe(true);

    // 4. Live loopback HTTP/CONNECT socket test (skipped only when outer CI sandbox forbids loopback listen/connect)
    let started: { port: number; proxyUrl: string } | null = null;
    try {
      started = await proxy.start();
      const unauthStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: started!.port, method: "GET", path: "http://allowed.example/" }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      expect(unauthStatus).toBe(407);
      const ssrfResponse = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(started!.port, "127.0.0.1", () => {
          socket.write(`CONNECT ssrf.example:443 HTTP/1.1\r\nHost: ssrf.example:443\r\nProxy-Authorization: ${validAuth}\r\n\r\n`);
        });
        let data = "";
        socket.on("data", (chunk) => { data += chunk.toString("utf8"); });
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });
      expect(ssrfResponse).toContain("403 Forbidden");
      expect(ssrfResponse).toContain("169.254.169.254");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
    } finally {
      if (started) await proxy.stop();
    }
  });

  it("translates Windows paths safely and blocks Win32 device namespaces, reserved names, UNC, and traversal", () => {
    expect(toWslPath("C:\\Users\\dev\\project")).toBe("/mnt/c/Users/dev/project");
    expect(toWslPath("D:/work/my-app/")).toBe("/mnt/d/work/my-app");
    expect(() => toWslPath("\\\\server\\share\\repo")).toThrow(/UNC/);
    expect(() => toWslPath("C:\\Users\\dev\\..\\secret")).toThrow(/穿越/);
    expect(() => toWslPath("relative/path")).toThrow(/绝对路径/);
    expect(() => toWslPath("C:\\bad\npath")).toThrow(/非法/);
    expect(() => assertSafeWindowsPath("\\\\?\\C:\\Windows\\System32")).toThrow(/设备命名空间/);
    expect(() => assertSafeWindowsPath("\\\\.\\PhysicalDrive0")).toThrow(/设备命名空间/);
    expect(() => assertSafeWindowsPath("C:\\repo\\NUL")).toThrow(/保留设备名/);
    expect(() => assertSafeWindowsPath("C:\\repo\\CON.txt")).toThrow(/保留设备名/);
    expect(() => assertSafeWindowsPath("C:\\repo\\COM1")).toThrow(/保留设备名/);
  });

  it("builds Codex-aligned Windows WSL2 bubblewrap args with network isolation and root checks", () => {
    const args = buildWslSandboxArgs(
      {
        workspaceRoot: "C:\\Users\\dev\\my-repo",
        mode: "workspace-write",
        allowNetwork: false,
        wslDistro: "Ubuntu"
      },
      "npm test"
    );
    expect(args.slice(0, 3)).toEqual(["--distribution", "Ubuntu", "--exec"]);
    expect(args).toContain("/usr/bin/bwrap");
    expect(args).toContain("--unshare-net");
    expect(args).toContain("--disable-userns");
    expect(args).toContain("--cap-drop");
    const bindIdx = args.indexOf("--bind");
    expect(args.slice(bindIdx, bindIdx + 3)).toEqual(["--bind", "/mnt/c/Users/dev/my-repo", "/mnt/c/Users/dev/my-repo"]);
    expect(args.slice(-3)).toEqual(["/bin/sh", "-lc", "npm test"]);

    const roArgs = buildWslSandboxArgs(
      { workspaceRoot: "C:\\Users\\dev\\my-repo", mode: "read-only", allowNetwork: true },
      "git status"
    );
    expect(roArgs).not.toContain("--unshare-net");
    expect(roArgs).toContain("--ro-bind");

    expect(() =>
      buildWslSandboxArgs({ workspaceRoot: "C:\\Windows", mode: "workspace-write", allowNetwork: false }, "whoami")
    ).toThrow(/保护目录/);
  });

  it("builds hardened Windows Restricted Token + Job Object + AppContainer launcher args and Win32 C# source", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-win-args-"));
    const tempDir = path.join(base, "sb-tmp");
    try {
      const args = buildRestrictedTokenLauncherArgs(
        {
          workspaceRoot: base,
          mode: "workspace-write",
          allowNetwork: false,
          protectGitDir: true,
          denySensitiveReads: true
        },
        "Write-Host ok",
        tempDir
      );
      expect(args).toContain("--mode");
      expect(args).toContain("workspace-write");
      expect(args).toContain("--no-network");
      expect(args).toContain("--writable");
      expect(args).toContain("--protect");
      expect(args).toContain("--deny-read");
      const cmdIdx = args.indexOf("--cmd");
      expect(cmdIdx).toBeGreaterThan(-1);
      expect(args[cmdIdx + 1]).toContain("-EncodedCommand");
      expect(args[cmdIdx + 1]).toContain(Buffer.from("Write-Host ok", "utf16le").toString("base64"));

      const source = buildWindowsSandboxLauncherSource();
      expect(source).toContain("CreateRestrictedToken");
      expect(source).toContain("S-1-5-32-544"); // Administrators SID disabled
      expect(source).toContain("DISABLE_MAX_PRIVILEGE");
      expect(source).toContain("LUA_TOKEN");
      expect(source).toContain("S-1-16-4096");
      expect(source).toContain("CreateJobObjectW");
      expect(source).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE");
      expect(source).toContain("JOB_OBJECT_LIMIT_JOB_MEMORY");
      expect(source).toContain("JobObjectBasicUIRestrictions");
      expect(source).toContain("CreateAppContainerProfile");
      expect(source).toContain("PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES");
      expect(source).toContain("CreateProcessAsUserW");
      expect(source).toContain("AssignProcessToJobObject");
      expect(source).toContain("loweredRoots"); // finally restores Medium IL
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("sanitizes environment variables, injects OCIRA_SANDBOX markers, and configures proxy modes", () => {
    expect(isSecretEnvKey("OPENAI_API_KEY")).toBe(true);
    expect(isSecretEnvKey("AWS_SECRET_ACCESS_KEY")).toBe(true);
    expect(isSecretEnvKey("GITHUB_TOKEN")).toBe(true);
    expect(isSecretEnvKey("SSH_AUTH_SOCK")).toBe(true);
    expect(isSecretEnvKey("PATH")).toBe(false);
    expect(isSecretEnvKey("PWD")).toBe(false);

    const restricted = buildSandboxEnv({
      sourceEnv: {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "sk-1",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        HTTP_PROXY: "http://old:8080",
        DEVELOPER_DIR: "/Applications/Xcode.app/Contents/Developer",
        ANDROID_SDK_ROOT: "/Users/dev/Library/Android/sdk",
        FLUTTER_ROOT: "/opt/flutter",
        HDC_SERVER_PORT: "7035"
      },
      backend: "seatbelt",
      mode: "workspace-write",
      networkMode: "restricted",
      managedProxyUrl: "http://ocira:tok@127.0.0.1:41234"
    });
    expect(restricted.OPENAI_API_KEY).toBeUndefined();
    expect(restricted.SSH_AUTH_SOCK).toBeUndefined();
    expect(restricted.DEVELOPER_DIR).toBe("/Applications/Xcode.app/Contents/Developer");
    expect(restricted.ANDROID_SDK_ROOT).toBe("/Users/dev/Library/Android/sdk");
    expect(restricted.FLUTTER_ROOT).toBe("/opt/flutter");
    expect(restricted.HDC_SERVER_PORT).toBe("7035");
    expect(restricted.HTTP_PROXY).toBe("http://ocira:tok@127.0.0.1:41234");
    expect(restricted.HTTPS_PROXY).toBe("http://ocira:tok@127.0.0.1:41234");
    expect(restricted.OCIRA_SANDBOX).toBe("seatbelt");
    expect(restricted.OCIRA_SANDBOX_MODE).toBe("workspace-write");
    expect(restricted.OCIRA_SANDBOX_NETWORK).toBe("restricted");

    const winEnv = windowsSandboxEnv("C:\\Temp\\sb1", false, {
      PATH: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      OPENAI_API_KEY: "sk-secret",
      ANTHROPIC_API_KEY: "ant-secret",
      HTTP_PROXY: "http://127.0.0.1:7890"
    });
    expect(winEnv.PATH).toBe("C:\\Windows\\System32");
    expect(winEnv.TEMP).toBe("C:\\Temp\\sb1");
    expect(winEnv.NO_PROXY).toBe("*");
    expect(winEnv.OPENAI_API_KEY).toBeUndefined();
    expect(winEnv.HTTP_PROXY).toBeUndefined();
  });

  it("classifies OS sandbox denials across Seatbelt, Linux bwrap/seccomp, managed proxy, and Windows", () => {
    expect(
      detectSandboxDenial({
        exitCode: 159,
        output: "Bad system call",
        backend: "linux-bwrap",
        mode: "workspace-write",
        networkMode: "off"
      })
    ).toMatchObject({ denied: true, category: "syscall" });

    expect(
      detectSandboxDenial({
        exitCode: 1,
        output: "curl: (56) Received HTTP code 403 from proxy: [SandboxNetworkProxy] 目标域名不在白名单",
        backend: "seatbelt",
        mode: "workspace-write",
        networkMode: "restricted"
      })
    ).toMatchObject({ denied: true, category: "network" });

    expect(
      detectSandboxDenial({
        exitCode: 1,
        output: "touch: .git/config: Read-only file system",
        backend: "linux-bwrap",
        mode: "workspace-write",
        networkMode: "full"
      })
    ).toMatchObject({ denied: true, category: "filesystem-write" });

    expect(
      detectSandboxDenial({
        exitCode: 1,
        output: "cat: /Users/dev/.ssh/id_rsa: Operation not permitted",
        backend: "seatbelt",
        mode: "workspace-write",
        networkMode: "full"
      })
    ).toMatchObject({ denied: true, category: "filesystem-read" });

    expect(
      detectSandboxDenial({
        exitCode: 0,
        output: "ok",
        backend: "seatbelt",
        mode: "workspace-write",
        networkMode: "full"
      }).denied
    ).toBe(false);

    // Real-device, simulator, GUI, and outside-workspace toolchain cache denials
    const coreDevice = detectSandboxDenial({
      exitCode: 1,
      output: "xcrun: error: unable to connect to CoreDeviceService / com.apple.windowserver.active denied",
      backend: "seatbelt",
      mode: "workspace-write",
      networkMode: "full"
    });
    expect(coreDevice).toMatchObject({ denied: true, category: "host-service" });
    expect(coreDevice.hint).toContain("escalated=true");

    const adbDenial = detectSandboxDenial({
      exitCode: 1,
      output: "adb: failed to check server version: cannot connect to daemon at tcp:5037",
      backend: "seatbelt",
      mode: "workspace-write",
      networkMode: "off"
    });
    expect(adbDenial).toMatchObject({ denied: true, category: "host-service" });
    expect(adbDenial.hint).toContain("escalated=true");

    const derivedData = detectSandboxDenial({
      exitCode: 65,
      output: "error: Unable to create directory /Users/dev/Library/Developer/Xcode/DerivedData/App: Permission denied",
      backend: "seatbelt",
      mode: "workspace-write",
      networkMode: "full"
    });
    expect(derivedData).toMatchObject({ denied: true, category: "filesystem-write" });
    expect(derivedData.hint).toContain("escalated=true");

    // Read-only mode and sensitive credential / syscall denials must NEVER suggest escalation
    const readOnlyGui = detectSandboxDenial({
      exitCode: 1,
      output: "kLSServerCommunicationErr while opening app",
      backend: "seatbelt",
      mode: "read-only",
      networkMode: "off"
    });
    expect(readOnlyGui).toMatchObject({ denied: true, category: "host-service" });
    expect(readOnlyGui.hint).not.toContain("escalated=true");

    const secretRead = detectSandboxDenial({
      exitCode: 1,
      output: "cat: /Users/dev/.ssh/id_rsa: Operation not permitted",
      backend: "seatbelt",
      mode: "workspace-write",
      networkMode: "full"
    });
    expect(secretRead.hint).not.toContain("escalated=true");
  });

  it("reports truthful sandbox capabilities for full-access mode", () => {
    const caps = getSandboxCapabilities(EngineSettingsSchema.parse({ sandbox: { mode: "full-access" } }));
    expect(caps.backend).toBe("none");
    expect(caps.confined).toBe(false);
    expect(caps.readDenyProtected).toBe(false);
    expect(caps.seccompEnabled).toBe(false);
    expect(caps.protectedSubpaths).toEqual([]);
  });
});
