import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SandboxNetworkMode, WindowsSandboxBackend } from "@myagent/protocol-sdk";
import { daemonConfig, type SandboxMode } from "../config.js";
import type { SandboxedSpawn } from "./seatbelt.js";
import { buildSandboxEnv, isSecretEnvKey } from "./env-policy.js";
import { PROJECT_CONTROL_PATHS } from "./project-control-paths.js";
import {
  collectProtectedSubpaths,
  collectSensitiveReadPaths,
  isPathInside,
  realpathOrResolve
} from "./protected-subpaths.js";

/**
 * Windows OS 级沙箱（对标 OpenAI Codex `windows-sandbox-rs` + WSL2 架构）：
 *
 * 双后端：
 * 1. `windows-restricted-token`（原生 Windows）：
 *    - 受限令牌（CreateRestrictedToken: DISABLE_MAX_PRIVILEGE | LUA_TOKEN + 显式禁用 BUILTIN\Administrators S-1-5-32-544）；
 *    - 低完整性级别（Low Integrity Level, S-1-16-4096）借助内核 MIC 强制禁止写入工作区之外的任何中/高完整性路径，
 *      退出时自动恢复工作区完整性标签，避免污染宿主 ACL；
 *    - Job Object（KILL_ON_JOB_CLOSE | DIE_ON_UNHANDLED_EXCEPTION | ACTIVE_PROCESS=64 | JOB_MEMORY=4GiB + BasicUIRestrictions）
 *      保障进程树原子清理、防 fork/内存炸弹、阻断剪贴板/桌面/关机调用；
 *    - workspace-write 仅对工作区与独立临时目录授予低完整性写标签，并把 `.git` / `.myagent` / `.ocira` 等保护子路径锁定为中完整性只读；
 *    - 敏感凭据读保护（`--deny-read`）与 Windows 保留设备名/设备命名空间（`NUL`/`CON`/`\\.\`/`\\?\`）校验；
 *    - networkMode="off" 启用无网络能力位的 AppContainer（PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES，内核 WFP 断网，免管理员权限）；
 *    - networkMode="restricted" 通过托管本地过滤代理转发并剥离无关代理变量。
 * 2. `windows-wsl2`（WSL2 + Bubblewrap）：
 *    - 经 `wsl.exe --exec /usr/bin/bwrap` 在 WSL2 Linux 发行版内构建 user/pid/ipc/uts/mount 与可选 `--unshare-net` 网络命名空间，
 *      仅挂载转换后的工作区路径并把 `.git` / `.myagent` / `.ocira` 覆写挂载为只读。
 *
 * 所有后端均采用「先实测探针、失败即 fail-closed」原则：探针未通过绝不宣称已隔离。
 */

export interface WindowsSandboxOptions {
  workspaceRoot: string;
  extraRoots?: readonly string[];
  extraWritableRoots?: readonly string[];
  mode: Exclude<SandboxMode, "full-access">;
  allowNetwork: boolean;
  networkMode?: SandboxNetworkMode;
  managedProxyUrl?: string;
  protectedRoots?: readonly string[];
  protectGitDir?: boolean;
  denySensitiveReads?: boolean;
  excludeTmpdirEnvVar?: boolean;
  backend?: WindowsSandboxBackend;
  /** 可选指定 WSL2 发行版名称；留空走默认发行版 */
  wslDistro?: string;
  /** 引擎数据目录（存放缓存编译好的原生辅助器） */
  helperCacheDir?: string;
}

export interface WindowsSandboxProbeResult {
  available: boolean;
  backend: "windows-restricted-token" | "windows-wsl2" | "none";
  networkIsolated: boolean;
  detail: string;
}

const WINDOWS_SAFE_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "windir",
  "COMSPEC",
  "ComSpec",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "LC_ALL",
  "TERM"
]);

const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

/**
 * 校验 Windows 路径合法性：拦截控制字符、Win32 设备命名空间（\\?\ / \\.\）、UNC 共享与 DOS 保留设备名。
 */
export function assertSafeWindowsPath(winPath: string): void {
  const raw = String(winPath || "").trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`非法 Windows 路径（包含空值或控制字符）: ${JSON.stringify(raw)}`);
  }
  if (/^\\\\[?.]\\/.test(raw) || /^\/\/[?.]\//.test(raw)) {
    throw new Error(`拒绝访问 Win32 设备命名空间路径: ${raw}`);
  }
  if (raw.startsWith("\\\\") || raw.startsWith("//")) {
    throw new Error("Windows 沙箱不支持 UNC 网络共享路径");
  }
  const segments = raw.replace(/\//g, "\\").split("\\").filter(Boolean);
  for (const seg of segments) {
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
      throw new Error(`路径包含 Windows 保留设备名（${seg}），拒绝启用沙箱映射`);
    }
  }
}

/**
 * 构建 Windows 沙箱受限环境变量：
 * 剥离模型 API Key、云凭证、USERPROFILE 敏感扩展变量；将 TEMP/TMP 指向隔离目录，
 * 并按网络模式注入或阻断代理变量。
 */
export function windowsSandboxEnv(
  sandboxTempDir: string,
  allowNetwork: boolean,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  opts?: { networkMode?: SandboxNetworkMode; managedProxyUrl?: string; mode?: SandboxMode }
): Record<string, string> {
  const networkMode: SandboxNetworkMode = opts?.networkMode ?? (allowNetwork ? "full" : "off");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    if (isSecretEnvKey(key)) continue;
    if (WINDOWS_SAFE_ENV_KEYS.has(key)) {
      base[key] = value;
      continue;
    }
    if (
      networkMode === "full" &&
      /^(HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|http_proxy|https_proxy|no_proxy|all_proxy)$/.test(key)
    ) {
      base[key] = value;
    }
  }
  base.TEMP = sandboxTempDir;
  base.TMP = sandboxTempDir;
  base.TMPDIR = sandboxTempDir;
  return buildSandboxEnv({
    baseEnv: base,
    backend: "windows-restricted-token",
    mode: opts?.mode,
    networkMode,
    managedProxyUrl: opts?.managedProxyUrl
  });
}

/**
 * 将 Windows 本地绝对路径（如 `C:\Users\dev\repo`）安全转换为 WSL2 挂载路径（`/mnt/c/Users/dev/repo`）。
 * 拒绝相对路径、UNC 路径、Win32 设备路径、保留设备名、控制字符与非法盘符。
 */
export function toWslPath(winPath: string): string {
  assertSafeWindowsPath(winPath);
  const raw = String(winPath || "").trim();
  const match = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(raw);
  if (!match) {
    throw new Error(`仅支持带盘符的 Windows 绝对路径，收到: ${raw}`);
  }
  const drive = match[1].toLowerCase();
  const rest = (match[2] ?? "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
  const segments = rest ? rest.split("/") : [];
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`路径包含上级穿越片段，拒绝映射到 WSL2: ${raw}`);
  }
  return segments.length > 0 ? `/mnt/${drive}/${segments.join("/")}` : `/mnt/${drive}`;
}

function isBlockedWindowsRoot(winPath: string, protectedRoots: readonly string[]): boolean {
  const normalized = winPath.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  if (/^[a-z]:$/.test(normalized)) return true;
  if (
    /^[a-z]:\\(windows|program files|program files \(x86\)|programdata|users|system volume information)$/.test(
      normalized
    )
  ) {
    return true;
  }
  return protectedRoots.some((p) => {
    const pNorm = p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    return normalized === pNorm || normalized.startsWith(pNorm + "\\") || pNorm.startsWith(normalized + "\\");
  });
}

/**
 * 构建 `wsl.exe --exec /usr/bin/bwrap ...` 参数（与 Linux bwrap 保持同构安全边界）。
 */
export function buildWslSandboxArgs(
  options: Omit<WindowsSandboxOptions, "backend" | "helperCacheDir">,
  command: string
): string[] {
  const networkMode: SandboxNetworkMode = options.networkMode ?? (options.allowNetwork ? "full" : "off");
  const effectiveAllowNetwork = networkMode !== "off";
  const protectedRoots = (options.protectedRoots ?? []).map((r) => realpathOrResolve(r));
  const rawRoots = [
    options.workspaceRoot,
    ...(options.extraRoots ?? []),
    ...(options.extraWritableRoots ?? []).map((r) => r.trim()).filter(Boolean)
  ];
  const uniqueRoots = [...new Set(rawRoots.map((r) => path.win32.resolve(r)))];
  for (const dir of uniqueRoots) {
    assertSafeWindowsPath(dir);
    if (isBlockedWindowsRoot(dir, protectedRoots)) {
      throw new Error("工作区与系统或引擎保护目录重叠，不能启用 Windows WSL2 终端隔离");
    }
  }

  const wslRoots = uniqueRoots.map((r) => toWslPath(r));
  const bwrapArgs: string[] = [
    "/usr/bin/bwrap",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--new-session",
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/ocira-home",
    "--setenv",
    "HOME",
    "/tmp/ocira-home",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "PATH",
    "/usr/bin:/bin:/usr/sbin:/sbin",
    "--setenv",
    "OCIRA_SANDBOX",
    "windows-wsl2",
    "--setenv",
    "OCIRA_SANDBOX_MODE",
    options.mode,
    "--setenv",
    "OCIRA_SANDBOX_NETWORK",
    networkMode
  ];
  if (!effectiveAllowNetwork) {
    bwrapArgs.push("--unshare-net");
  }
  for (const wslRoot of wslRoots) {
    bwrapArgs.push(options.mode === "read-only" ? "--ro-bind" : "--bind", wslRoot, wslRoot);
  }
  if (options.mode === "workspace-write") {
    const protectedInfo = collectProtectedSubpaths({
      writableRoots: uniqueRoots,
      protectGitDir: options.protectGitDir
    });
    for (const sub of protectedInfo.existingPaths) {
      if (uniqueRoots.some((root) => isPathInside(root, sub) && sub !== root)) {
        try {
          const wslSub = toWslPath(sub);
          bwrapArgs.push("--ro-bind", wslSub, wslSub);
        } catch {
          // ignore non-drive subpaths
        }
      }
    }
  }
  bwrapArgs.push("--chdir", wslRoots[0], "--", "/bin/sh", "-lc", command);

  const wslArgs: string[] = [];
  if (options.wslDistro) {
    wslArgs.push("--distribution", options.wslDistro);
  }
  wslArgs.push("--exec", ...bwrapArgs);
  return wslArgs;
}

/**
 * 纯 C# 5 编写的原生 Windows 沙箱启动器源码（兼容 Windows 10/11 内置 .NET Framework 4.x csc.exe，零外部依赖）：
 * - CreateRestrictedToken (DISABLE_MAX_PRIVILEGE | LUA_TOKEN + 显式禁用 BUILTIN\Administrators S-1-5-32-544)
 * - SetTokenInformation(TokenIntegrityLevel = Low Integrity S-1-16-4096)
 * - CreateJobObjectW + KILL_ON_JOB_CLOSE + DIE_ON_UNHANDLED_EXCEPTION + ACTIVE_PROCESS(64) + JOB_MEMORY(4GiB) + BasicUIRestrictions(0xFF)
 * - 可选 AppContainer（无网络能力位，PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES）用于 networkMode="off"
 * - 退出 finally 恢复工作区完整性标签，避免永久污染宿主 ACL
 * - CreateProcessAsUserW(CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW) -> AssignProcessToJobObject -> ResumeThread
 */
export function buildWindowsSandboxLauncherSource(): string {
  return `using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace OciraWindowsSandbox
{
    internal static class Program
    {
        private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
        private const uint TOKEN_DUPLICATE = 0x0002;
        private const uint TOKEN_QUERY = 0x0008;
        private const uint TOKEN_ADJUST_DEFAULT = 0x0080;
        private const uint TOKEN_ADJUST_SESSIONID = 0x0100;
        private const uint DISABLE_MAX_PRIVILEGE = 0x1;
        private const uint LUA_TOKEN = 0x4;
        private const int TokenIntegrityLevel = 25;
        private const uint SE_GROUP_INTEGRITY = 0x00000020;

        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;

        private const int JobObjectBasicUIRestrictions = 4;
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
        private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
        private const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const uint JOB_OBJECT_UILIMIT_ALL = 0x000000FF;

        private static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = new IntPtr(0x00020009);
        private const uint INFINITE = 0xFFFFFFFF;

        [StructLayout(LayoutKind.Sequential)]
        private struct SID_AND_ATTRIBUTES
        {
            public IntPtr Sid;
            public uint Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TOKEN_MANDATORY_LABEL
        {
            public SID_AND_ATTRIBUTES Label;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_UI_RESTRICTIONS
        {
            public uint UIRestrictionsClass;
        }

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CreateRestrictedToken(
            IntPtr ExistingTokenHandle,
            uint Flags,
            uint DisableSidCount,
            IntPtr SidsToDisable,
            uint DeletePrivilegeCount,
            IntPtr PrivilegesToDelete,
            uint RestrictedSidCount,
            IntPtr SidsToRestrict,
            out IntPtr NewTokenHandle);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern uint GetLengthSid(IntPtr pSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool SetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, uint TokenInformationLength);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessAsUserW(
            IntPtr hToken,
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEX lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(
            IntPtr lpAttributeList,
            uint dwFlags,
            IntPtr Attribute,
            IntPtr lpValue,
            IntPtr cbSize,
            IntPtr lpPreviousValue,
            IntPtr lpReturnSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern IntPtr FreeSid(IntPtr pSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int CreateAppContainerProfile(
            string pszAppContainerName,
            string pszDisplayName,
            string pszDescription,
            IntPtr pCapabilities,
            uint dwCapabilityCount,
            out IntPtr ppSidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int DeleteAppContainerProfile(string pszAppContainerName);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int DeriveAppContainerSidFromAppContainerName(
            string pszAppContainerName,
            out IntPtr ppsidAppContainerSid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int id);

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES
        {
            public int length;
            public IntPtr descriptor;
            public int inherit;
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string sddl, uint revision, out IntPtr descriptor, IntPtr size);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateWindowStationW(string name, uint flags, uint access, ref SECURITY_ATTRIBUTES attributes);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateDesktopW(string name, string device, IntPtr devMode, uint flags, uint access, ref SECURITY_ATTRIBUTES attributes);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetProcessWindowStation();
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessWindowStation(IntPtr station);
        [DllImport("user32.dll")]
        private static extern bool CloseWindowStation(IntPtr station);
        [DllImport("user32.dll")]
        private static extern bool CloseDesktop(IntPtr desktop);

        // USER32 also initializes in console programs. A service window station can
        // deny Low-IL clients. Give each plugin its own invisible station and desktop
        // without changing the ACL or integrity label of any host object.
        private static IntPtr CreatePluginObject(string stationName, string sid)
        {
            string user = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
            string rights = stationName != null ? "0x20327" : "0x200c7";
            string sddl = "D:P(A;;GA;;;" + user + ")(A;;" + rights + ";;;" + sid + ")S:(ML;;NW;;;LW)";
            var attributes = new SECURITY_ATTRIBUTES();
            attributes.length = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out attributes.descriptor, IntPtr.Zero))
                throw new InvalidOperationException("Plugin UI descriptor failed: " + Marshal.GetLastWin32Error());
            try
            {
                IntPtr handle = stationName != null
                    ? CreateWindowStationW(stationName, 0, 0xf037f, ref attributes)
                    : CreateDesktopW("Default", null, IntPtr.Zero, 0, 0xf01ff, ref attributes);
                if (handle == IntPtr.Zero)
                    throw new InvalidOperationException((stationName != null ? "CreateWindowStation" : "CreateDesktop")
                        + " failed: " + Marshal.GetLastWin32Error());
                return handle;
            }
            finally { LocalFree(attributes.descriptor); }
        }

        private static int RunIcacls(string arguments)
        {
            var psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "icacls.exe"), arguments);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            using (var proc = Process.Start(psi))
            {
                if (proc == null) return -1;
                proc.WaitForExit(15000);
                return proc.ExitCode;
            }
        }

        private static IntPtr EnsureNoNetAppContainerSid()
        {
            const string profileName = "Ocira.Sandbox.NoNet.v1";
            IntPtr sid = IntPtr.Zero;
            int hr = CreateAppContainerProfile(
                profileName,
                "Ocira Isolated Sandbox",
                "Network-isolated execution container for Ocira agent commands",
                IntPtr.Zero,
                0,
                out sid);
            if (hr != 0)
            {
                hr = DeriveAppContainerSidFromAppContainerName(profileName, out sid);
                if (hr != 0) return IntPtr.Zero;
            }
            return sid;
        }

        private static IntPtr CreateLowIntegrityRestrictedToken()
        {
            IntPtr currentToken = IntPtr.Zero;
            IntPtr restrictedToken = IntPtr.Zero;
            IntPtr lowSid = IntPtr.Zero;
            IntPtr adminSid = IntPtr.Zero;
            IntPtr disablePtr = IntPtr.Zero;
            IntPtr labelPtr = IntPtr.Zero;
            try
            {
                if (!OpenProcessToken(
                    Process.GetCurrentProcess().Handle,
                    TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID,
                    out currentToken))
                {
                    throw new InvalidOperationException("OpenProcessToken failed: " + Marshal.GetLastWin32Error());
                }

                // 显式禁用 BUILTIN\\Administrators (S-1-5-32-544)
                uint disableCount = 0;
                if (ConvertStringSidToSidW("S-1-5-32-544", out adminSid))
                {
                    var disableSid = new SID_AND_ATTRIBUTES();
                    disableSid.Sid = adminSid;
                    disableSid.Attributes = 0;
                    disablePtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)));
                    Marshal.StructureToPtr(disableSid, disablePtr, false);
                    disableCount = 1;
                }

                if (!CreateRestrictedToken(
                    currentToken,
                    DISABLE_MAX_PRIVILEGE | LUA_TOKEN,
                    disableCount, disablePtr,
                    0, IntPtr.Zero,
                    0, IntPtr.Zero,
                    out restrictedToken))
                {
                    throw new InvalidOperationException("CreateRestrictedToken failed: " + Marshal.GetLastWin32Error());
                }
                if (!ConvertStringSidToSidW("S-1-16-4096", out lowSid))
                {
                    throw new InvalidOperationException("ConvertStringSidToSidW failed: " + Marshal.GetLastWin32Error());
                }
                var tml = new TOKEN_MANDATORY_LABEL();
                tml.Label.Sid = lowSid;
                tml.Label.Attributes = SE_GROUP_INTEGRITY;
                int size = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL));
                labelPtr = Marshal.AllocHGlobal(size);
                Marshal.StructureToPtr(tml, labelPtr, false);
                uint totalLen = (uint)size + GetLengthSid(lowSid);
                if (!SetTokenInformation(restrictedToken, TokenIntegrityLevel, labelPtr, totalLen))
                {
                    throw new InvalidOperationException("SetTokenInformation(LowIL) failed: " + Marshal.GetLastWin32Error());
                }
                IntPtr result = restrictedToken;
                restrictedToken = IntPtr.Zero;
                return result;
            }
            finally
            {
                if (labelPtr != IntPtr.Zero) Marshal.FreeHGlobal(labelPtr);
                if (disablePtr != IntPtr.Zero) Marshal.FreeHGlobal(disablePtr);
                if (adminSid != IntPtr.Zero) LocalFree(adminSid);
                if (lowSid != IntPtr.Zero) LocalFree(lowSid);
                if (restrictedToken != IntPtr.Zero) CloseHandle(restrictedToken);
                if (currentToken != IntPtr.Zero) CloseHandle(currentToken);
            }
        }

        private static IntPtr CreateConfinedJob(bool plugin)
        {
            IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero)
            {
                throw new InvalidOperationException("CreateJobObjectW failed: " + Marshal.GetLastWin32Error());
            }
            var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            ext.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
                JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION |
                JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
                JOB_OBJECT_LIMIT_JOB_MEMORY;
            ext.BasicLimitInformation.ActiveProcessLimit = plugin ? 1U : 64U;
            // 4 GiB 作业总内存上限，防止恶意/失控子进程耗尽宿主内存
            ext.JobMemoryLimit = new UIntPtr(4UL * 1024UL * 1024UL * 1024UL);
            int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr extPtr = Marshal.AllocHGlobal(extSize);
            try
            {
                Marshal.StructureToPtr(ext, extPtr, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, extPtr, (uint)extSize))
                {
                    throw new InvalidOperationException("SetInformationJobObject(Extended) failed: " + Marshal.GetLastWin32Error());
                }
            }
            finally
            {
                Marshal.FreeHGlobal(extPtr);
            }

            var ui = new JOBOBJECT_BASIC_UI_RESTRICTIONS();
            ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;
            int uiSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_UI_RESTRICTIONS));
            IntPtr uiPtr = Marshal.AllocHGlobal(uiSize);
            try
            {
                Marshal.StructureToPtr(ui, uiPtr, false);
                SetInformationJobObject(job, JobObjectBasicUIRestrictions, uiPtr, (uint)uiSize);
            }
            finally
            {
                Marshal.FreeHGlobal(uiPtr);
            }
            return job;
        }

        public static int Main(string[] args)
        {
            bool probeOnly = false;
            bool noNetwork = false;
            string mode = "workspace-write";
            string cwd = Directory.GetCurrentDirectory();
            string commandLine = "";
            string application = null;
            string pluginProfile = null;
            var writableRoots = new List<string>();
            var protectedSubpaths = new List<string>();
            var denyReadPaths = new List<string>();
            bool plugin = false;
            var loweredRoots = new List<string>();

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--probe") { probeOnly = true; }
                else if (a == "--plugin") { plugin = true; noNetwork = true; }
                else if (a == "--no-network") { noNetwork = true; }
                else if (a == "--mode" && i + 1 < args.Length) { mode = args[++i]; }
                else if (a == "--cwd" && i + 1 < args.Length) { cwd = args[++i]; }
                else if (a == "--application" && i + 1 < args.Length) { application = args[++i]; }
                else if (a == "--writable" && i + 1 < args.Length) { writableRoots.Add(args[++i]); }
                else if (a == "--protect" && i + 1 < args.Length) { protectedSubpaths.Add(args[++i]); }
                else if (a == "--deny-read" && i + 1 < args.Length) { denyReadPaths.Add(args[++i]); }
                else if (a == "--cmd" && i + 1 < args.Length) { commandLine = args[++i]; }
            }

            IntPtr token = IntPtr.Zero;
            IntPtr job = IntPtr.Zero;
            IntPtr appContainerSid = IntPtr.Zero;
            IntPtr pluginStation = IntPtr.Zero;
            IntPtr pluginDesktop = IntPtr.Zero;
            IntPtr attrList = IntPtr.Zero;
            IntPtr secCapPtr = IntPtr.Zero;

            try
            {
                token = CreateLowIntegrityRestrictedToken();
                job = CreateConfinedJob(plugin);
                if (noNetwork)
                {
                    if (plugin)
                    {
                        if (String.IsNullOrEmpty(application) || !Path.IsPathRooted(application) ||
                            !String.Equals(application, Path.Combine(cwd, "0", Path.GetFileName(application)), StringComparison.OrdinalIgnoreCase) ||
                            !File.Exists(application))
                            throw new InvalidOperationException("Missing staged plugin runtime");
                        // Register a fresh profile before starting the process. Deriving a SID
                        // alone does not create the per-user AppContainer data store.
                        string name = "Ocira.Plugin." + Guid.NewGuid().ToString("N");
                        int hr = CreateAppContainerProfile(name, "Ocira Plugin", "Isolated plugin runtime",
                            IntPtr.Zero, 0, out appContainerSid);
                        if (hr != 0) throw new InvalidOperationException("CreateAppContainerProfile failed: " + hr);
                        pluginProfile = name;
                        var sid = new System.Security.Principal.SecurityIdentifier(appContainerSid);
                        IntPtr previous = GetProcessWindowStation();
                        pluginStation = CreatePluginObject(name, sid.Value);
                        if (previous == IntPtr.Zero || !SetProcessWindowStation(pluginStation))
                            throw new InvalidOperationException("SetProcessWindowStation failed: " + Marshal.GetLastWin32Error());
                        try { pluginDesktop = CreatePluginObject(null, sid.Value); }
                        finally
                        {
                            if (!SetProcessWindowStation(previous))
                                throw new InvalidOperationException("Cannot restore launcher window station");
                        }
                        if (RunIcacls("\\"" + cwd + "\\" /grant *" + sid.Value + ":(OI)(CI)RX /Q") != 0)
                            throw new InvalidOperationException("Cannot authorize plugin staging area");
                    }
                    else appContainerSid = EnsureNoNetAppContainerSid();
                    if (appContainerSid == IntPtr.Zero)
                    {
                        Console.Error.WriteLine("[WindowsSandbox] AppContainer network isolation unavailable");
                        return 72;
                    }
                }
                if (probeOnly)
                {
                    return 0;
                }
                if (string.IsNullOrEmpty(commandLine))
                {
                    Console.Error.WriteLine("[WindowsSandbox] Missing --cmd");
                    return 2;
                }

                // 在 workspace-write 下仅对显式工作区与隔离临时目录授予低完整性写标签，并把保护子路径锁定为中完整性只读；
                // 退出时在 finally 块恢复工作区完整性标签，避免永久改变宿主目录安全描述符。
                if (mode == "workspace-write")
                {
                    foreach (string root in writableRoots)
                    {
                        if (Directory.Exists(root))
                        {
                            if (RunIcacls("\\"" + root + "\\" /setintegritylevel (OI)(CI)Low /Q") == 0)
                            {
                                loweredRoots.Add(root);
                            }
                        }
                    }
                    foreach (string sub in protectedSubpaths)
                    {
                        if (Directory.Exists(sub) || File.Exists(sub))
                        {
                            RunIcacls("\\"" + sub + "\\" /setintegritylevel (OI)(CI)Medium /Q");
                        }
                    }
                }

                // 敏感凭据目录确保不带 Low-IL 写权限，防止低完整性子进程篡改
                foreach (string secretPath in denyReadPaths)
                {
                    if (Directory.Exists(secretPath) || File.Exists(secretPath))
                    {
                        RunIcacls("\\"" + secretPath + "\\" /setintegritylevel (OI)(CI)Medium /Q");
                    }
                }

                var si = new STARTUPINFOEX();
                si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                if (plugin)
                {
                    si.StartupInfo.lpDesktop = pluginProfile + "\\\\Default";
                    si.StartupInfo.dwFlags = 0x100;
                    si.StartupInfo.hStdInput = GetStdHandle(-10);
                    si.StartupInfo.hStdOutput = GetStdHandle(-11);
                    si.StartupInfo.hStdError = GetStdHandle(-12);
                }
                uint creationFlags = CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;

                if (noNetwork && appContainerSid != IntPtr.Zero)
                {
                    IntPtr lpSize = IntPtr.Zero;
                    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
                    attrList = Marshal.AllocHGlobal(lpSize);
                    if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize))
                    {
                        throw new InvalidOperationException("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
                    }
                    var secCap = new SECURITY_CAPABILITIES();
                    secCap.AppContainerSid = appContainerSid;
                    secCap.Capabilities = IntPtr.Zero;
                    secCap.CapabilityCount = 0;
                    secCap.Reserved = 0;
                    int secCapSize = Marshal.SizeOf(typeof(SECURITY_CAPABILITIES));
                    secCapPtr = Marshal.AllocHGlobal(secCapSize);
                    Marshal.StructureToPtr(secCap, secCapPtr, false);
                    if (!UpdateProcThreadAttribute(
                        attrList,
                        0,
                        PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                        secCapPtr,
                        new IntPtr(secCapSize),
                        IntPtr.Zero,
                        IntPtr.Zero))
                    {
                        throw new InvalidOperationException("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
                    }
                    si.lpAttributeList = attrList;
                    creationFlags |= EXTENDED_STARTUPINFO_PRESENT;
                }

                PROCESS_INFORMATION pi;
                var cmdBuf = new StringBuilder(commandLine);
                if (!CreateProcessAsUserW(
                    token,
                    plugin ? application : null,
                    cmdBuf,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    true,
                    creationFlags,
                    IntPtr.Zero,
                    cwd,
                    ref si,
                    out pi))
                {
                    throw new InvalidOperationException("CreateProcessAsUserW failed: " + Marshal.GetLastWin32Error());
                }

                try
                {
                    if (!AssignProcessToJobObject(job, pi.hProcess))
                    {
                        throw new InvalidOperationException("AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error());
                    }
                    ResumeThread(pi.hThread);
                    WaitForSingleObject(pi.hProcess, INFINITE);
                    uint exitCode;
                    if (!GetExitCodeProcess(pi.hProcess, out exitCode)) return 1;
                    Console.Error.WriteLine("plugin exited " + exitCode); return unchecked((int)exitCode);
                }
                finally
                {
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("[WindowsSandbox] " + ex.Message);
                return 70;
            }
            finally
            {
                foreach (string root in loweredRoots)
                {
                    if (Directory.Exists(root))
                    {
                        RunIcacls("\\"" + root + "\\" /setintegritylevel (OI)(CI)Medium /Q");
                    }
                }
                if (attrList != IntPtr.Zero)
                {
                    DeleteProcThreadAttributeList(attrList);
                    Marshal.FreeHGlobal(attrList);
                }
                if (secCapPtr != IntPtr.Zero) Marshal.FreeHGlobal(secCapPtr);
                if (job != IntPtr.Zero) CloseHandle(job);
                if (pluginDesktop != IntPtr.Zero) CloseDesktop(pluginDesktop);
                if (pluginStation != IntPtr.Zero) CloseWindowStation(pluginStation);
                if (appContainerSid != IntPtr.Zero) FreeSid(appContainerSid);
                if (pluginProfile != null) DeleteAppContainerProfile(pluginProfile);
                if (token != IntPtr.Zero) CloseHandle(token);
            }
        }
    }
}
`;
}

function findCscCompiler(): string | null {
  const windir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  const candidates = [
    path.win32.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.win32.join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function ensureWindowsSandboxHelper(cacheDir: string): string | null {
  if (process.platform !== "win32") return null;
  const source = buildWindowsSandboxLauncherSource();
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const binDir = path.join(cacheDir, "bin");
  const exePath = path.join(binDir, `ocira-win-sandbox-${hash}.exe`);
  if (fs.existsSync(exePath)) return exePath;

  const csc = findCscCompiler();
  if (!csc) return null;
  fs.mkdirSync(binDir, { recursive: true });
  const tmpSuffix = `${process.pid}-${Date.now()}`;
  const csPath = path.join(binDir, `ocira-win-sandbox-${hash}-${tmpSuffix}.cs`);
  const tmpExe = path.join(binDir, `ocira-win-sandbox-${hash}-${tmpSuffix}.exe`);
  fs.writeFileSync(csPath, source, "utf8");
  const compiled = spawnSync(csc, ["/nologo", "/optimize+", `/out:${tmpExe}`, csPath], {
    stdio: "ignore",
    timeout: 20_000
  });
  try { fs.rmSync(csPath, { force: true }); } catch { /* ignore */ }
  if (compiled.status === 0 && fs.existsSync(tmpExe)) {
    try {
      fs.renameSync(tmpExe, exePath);
    } catch {
      if (!fs.existsSync(exePath)) {
        try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
        return null;
      }
      try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
    }
    return exePath;
  }
  try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
  return null;
}

const winProbeCache = new Map<string, { time: number; result: WindowsSandboxProbeResult }>();

export function probeWslSandbox(allowNetwork: boolean, wslDistro?: string): WindowsSandboxProbeResult {
  if (process.platform !== "win32") {
    return { available: false, backend: "none", networkIsolated: false, detail: "非 Windows 平台" };
  }
  const args: string[] = [];
  if (wslDistro) args.push("--distribution", wslDistro);
  args.push(
    "--exec",
    "/usr/bin/bwrap",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--new-session",
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    ...(allowNetwork ? [] : ["--unshare-net"]),
    "--",
    "/bin/true"
  );
  try {
    const probe = spawnSync("wsl.exe", args, { stdio: "ignore", timeout: 4_000 });
    if (probe.status === 0) {
      return {
        available: true,
        backend: "windows-wsl2",
        networkIsolated: !allowNetwork,
        detail: allowNetwork
          ? "Windows WSL2 + Bubblewrap 命名空间沙箱已验证可用"
          : "Windows WSL2 + Bubblewrap 命名空间与断网隔离已验证可用"
      };
    }
    return {
      available: false,
      backend: "none",
      networkIsolated: false,
      detail: `WSL2 bwrap 探针失败（退出码 ${probe.status ?? "unknown"}）`
    };
  } catch (err) {
    return {
      available: false,
      backend: "none",
      networkIsolated: false,
      detail: `WSL2 不可用: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

export function probeRestrictedTokenSandbox(
  allowNetwork: boolean,
  helperCacheDir: string
): WindowsSandboxProbeResult {
  if (process.platform !== "win32") {
    return { available: false, backend: "none", networkIsolated: false, detail: "非 Windows 平台" };
  }
  const helper = ensureWindowsSandboxHelper(helperCacheDir);
  if (!helper) {
    return {
      available: false,
      backend: "none",
      networkIsolated: false,
      detail: "无法编译原生 Windows 受限令牌辅助器（缺少 .NET csc.exe）"
    };
  }
  try {
    const probeArgs = ["--probe", ...(allowNetwork ? [] : ["--no-network"])];
    const probe = spawnSync(helper, probeArgs, { stdio: "ignore", timeout: 4_000 });
    if (probe.status === 0) {
      return {
        available: true,
        backend: "windows-restricted-token",
        networkIsolated: !allowNetwork,
        detail: allowNetwork
          ? "Windows 受限令牌 + 低完整性级别 + Job Object 沙箱已验证可用"
          : "Windows 受限令牌 + Job Object + AppContainer 断网沙箱已验证可用"
      };
    }
    return {
      available: false,
      backend: "none",
      networkIsolated: false,
      detail: `Windows 原生沙箱探针失败（退出码 ${probe.status ?? "unknown"}）`
    };
  } catch (err) {
    return {
      available: false,
      backend: "none",
      networkIsolated: false,
      detail: `Windows 原生沙箱探针异常: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

export function probeWindowsSandbox(opts: {
  allowNetwork: boolean;
  backend?: WindowsSandboxBackend;
  wslDistro?: string;
  helperCacheDir: string;
}): WindowsSandboxProbeResult {
  if (process.platform !== "win32") {
    return { available: false, backend: "none", networkIsolated: false, detail: "非 Windows 平台" };
  }
  const backend = opts.backend ?? "auto";
  const cacheKey = `${backend}:${opts.allowNetwork}:${opts.wslDistro ?? ""}:${opts.helperCacheDir}`;
  const cached = winProbeCache.get(cacheKey);
  if (cached && Date.now() - cached.time < 30_000) {
    return cached.result;
  }

  let result: WindowsSandboxProbeResult;
  if (backend === "wsl2") {
    result = probeWslSandbox(opts.allowNetwork, opts.wslDistro);
  } else if (backend === "restricted-token") {
    result = probeRestrictedTokenSandbox(opts.allowNetwork, opts.helperCacheDir);
  } else {
    const primary = opts.allowNetwork
      ? probeRestrictedTokenSandbox(opts.allowNetwork, opts.helperCacheDir)
      : probeWslSandbox(opts.allowNetwork, opts.wslDistro);
    if (primary.available) {
      result = primary;
    } else {
      const secondary = opts.allowNetwork
        ? probeWslSandbox(opts.allowNetwork, opts.wslDistro)
        : probeRestrictedTokenSandbox(opts.allowNetwork, opts.helperCacheDir);
      result = secondary.available
        ? secondary
        : {
            available: false,
            backend: "none",
            networkIsolated: false,
            detail: `${primary.detail}；备选后端同样不可用：${secondary.detail}`
          };
    }
  }

  winProbeCache.set(cacheKey, { time: Date.now(), result });
  return result;
}

/**
 * 构建原生 Windows 受限令牌启动参数（纯函数，便于跨平台单元测试校验）。
 */
export function buildRestrictedTokenLauncherArgs(
  options: Omit<WindowsSandboxOptions, "backend" | "helperCacheDir" | "wslDistro">,
  command: string,
  sandboxTempDir: string
): string[] {
  const networkMode: SandboxNetworkMode = options.networkMode ?? (options.allowNetwork ? "full" : "off");
  const protectedRoots = (options.protectedRoots ?? []).map((r) => realpathOrResolve(r));
  const rawRoots = [
    options.workspaceRoot,
    ...(options.extraRoots ?? []),
    ...(options.extraWritableRoots ?? []).map((r) => r.trim()).filter(Boolean)
  ];
  const uniqueRoots = [...new Set(rawRoots.map((r) => path.resolve(r)))];
  for (const dir of uniqueRoots) {
    assertSafeWindowsPath(dir);
    if (isBlockedWindowsRoot(dir, protectedRoots)) {
      throw new Error("工作区与系统或引擎保护目录重叠，不能启用 Windows 受限令牌隔离");
    }
  }

  const protectedInfo = collectProtectedSubpaths({
    writableRoots: uniqueRoots,
    protectedRoots: options.protectedRoots,
    protectGitDir: options.protectGitDir
  });

  // Base64 UTF-16LE 编码传给 powershell.exe -EncodedCommand，避免 cmd/quote 注入
  const encodedCommand = Buffer.from(command, "utf16le").toString("base64");
  const childCommandLine = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodedCommand}`;

  const args: string[] = [
    "--mode",
    options.mode,
    "--cwd",
    uniqueRoots[0]
  ];
  if (networkMode === "off") {
    args.push("--no-network");
  }
  if (options.mode === "workspace-write") {
    const writables = options.excludeTmpdirEnvVar ? [...uniqueRoots] : [...uniqueRoots, sandboxTempDir];
    for (const root of writables) {
      args.push("--writable", root);
    }
    for (const sub of protectedInfo.paths) {
      args.push("--protect", sub);
    }
  }
  if (options.denySensitiveReads !== false) {
    const sensitive = collectSensitiveReadPaths({
      workspaceRoots: uniqueRoots,
      protectedRoots: options.protectedRoots
    });
    for (const secretPath of sensitive) {
      args.push("--deny-read", secretPath);
    }
  }
  args.push("--cmd", childCommandLine);
  return args;
}

export function wrapWithWindowsSandbox(
  command: string,
  options: WindowsSandboxOptions
): SandboxedSpawn & { env: Record<string, string> } {
  if (isWindowsSandboxConfigured()) {
    return wrapWithOfficialWindowsSandbox(command, {
      workspaceRoot: options.workspaceRoot,
      extraRoots: options.extraRoots ?? [],
      mode: options.mode,
      allowNetwork: (options.networkMode ?? (options.allowNetwork ? "full" : "off")) !== "off"
    });
  }
  if (process.platform !== "win32") {
    throw new Error("需要配置经过校验的官方 Codex Windows 沙箱运行时");
  }
  const networkMode: SandboxNetworkMode = options.networkMode ?? (options.allowNetwork ? "full" : "off");
  const effectiveAllowNetwork = networkMode !== "off";
  const cacheDir = options.helperCacheDir ?? path.join(os.homedir(), ".myagent");
  const probe = probeWindowsSandbox({
    allowNetwork: effectiveAllowNetwork,
    backend: options.backend,
    wslDistro: options.wslDistro,
    helperCacheDir: cacheDir
  });
  if (!probe.available) {
    throw new Error("需要配置经过校验的官方 Codex Windows 沙箱运行时");
  }

  if (probe.backend === "windows-wsl2") {
    const env = windowsSandboxEnv(os.tmpdir(), effectiveAllowNetwork, process.env, {
      networkMode,
      managedProxyUrl: options.managedProxyUrl,
      mode: options.mode
    });
    return {
      file: "wsl.exe",
      args: buildWslSandboxArgs({ ...options, networkMode }, command),
      backend: "windows-wsl2",
      networkIsolated: networkMode === "off",
      env,
      envOverride: env,
      cleanup: () => {}
    };
  }

  const helper = ensureWindowsSandboxHelper(cacheDir);
  if (!helper) {
    throw new Error("需要配置经过校验的官方 Codex Windows 沙箱运行时");
  }
  const sandboxTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-win-sb-"));
  try {
    const args = buildRestrictedTokenLauncherArgs({ ...options, networkMode }, command, sandboxTempDir);
    const env = windowsSandboxEnv(sandboxTempDir, effectiveAllowNetwork, process.env, {
      networkMode,
      managedProxyUrl: options.managedProxyUrl,
      mode: options.mode
    });
    return {
      file: helper,
      args,
      backend: "windows-restricted-token",
      networkIsolated: networkMode === "off",
      env,
      envOverride: env,
      cleanup: () => {
        try {
          fs.rmSync(sandboxTempDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    };
  } catch (err) {
    try {
      fs.rmSync(sandboxTempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

const officialPinCache = new Map<string, string>();
const winOverlaps = (a: string, b: string) => {
  const inside = (root: string, child: string) => {
    const rel = path.win32.relative(root, child);
    return rel === "" || !path.win32.isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\");
  };
  return inside(a, b) || inside(b, a);
};
const tomlLiteral = (value: string) => JSON.stringify(value);

export function windowsSandboxProfile(
  mode: Exclude<SandboxMode, "full-access">,
  allowNetwork: boolean,
  roots: readonly string[],
  state: string,
  scratch: string,
  protectedPaths: readonly string[] = [],
  readOnlyPaths: readonly string[] = []
): string {
  const denied = new Set([state, ...protectedPaths].map((p) => p.toLowerCase()));
  // Explicit filesystem and network profile; do not inherit a user's Codex configuration.
  return [
    'default_permissions = "ocira"',
    'approval_policy = "never"',
    "[windows]", 'sandbox = "elevated"', "allow_mxc = false",
    "[shell_environment_policy]", 'inherit = "all"',
    "[permissions.ocira.filesystem]", '":root" = "read"',
    ...roots.map((root) => `${tomlLiteral(root)} = "${mode === "workspace-write" ? "write" : "read"}"`),
    `${tomlLiteral(scratch)} = "write"`,
    ...readOnlyPaths.filter((file) => !denied.has(file.toLowerCase())).map((file) => `${tomlLiteral(file)} = "read"`),
    ...[...new Set([state, ...protectedPaths])].map((entry) => `${tomlLiteral(entry)} = "deny"`),
    "[permissions.ocira.network]", `enabled = ${String(allowNetwork)}`, ""
  ].join("\n");
}

/** Opt-in native runtime supplied by the host, never discovered through PATH or project settings. */
function pinnedCodex(): string | undefined {
  if (process.platform !== "win32") return;
  const configured = process.env.OCIRA_WINDOWS_CODEX_EXE;
  const digest = process.env.OCIRA_WINDOWS_CODEX_SHA256?.toLowerCase();
  if (!configured || !/^[a-z]:\\/i.test(configured) || !digest || !/^[0-9a-f]{64}$/.test(digest)) return;
  try {
    const file = fs.realpathSync.native(configured);
    const stat = fs.statSync(file);
    if (!stat.isFile() || path.extname(file).toLowerCase() !== ".exe" || stat.size > 512 * 1024 * 1024) return;
    const key = JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]);
    let hash = officialPinCache.get(key);
    if (!hash) {
      officialPinCache.clear();
      hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      officialPinCache.set(key, hash);
    }
    return hash === digest ? file : undefined;
  } catch {
    return undefined;
  }
}

export function isWindowsSandboxConfigured(): boolean {
  return !!pinnedCodex() && !!process.env.SystemRoot && path.win32.isAbsolute(process.env.SystemRoot);
}

function wrapWithOfficialWindowsSandbox(
  command: string,
  opts: { workspaceRoot: string; extraRoots: readonly string[]; mode: Exclude<SandboxMode, "full-access">; allowNetwork: boolean }
): SandboxedSpawn & { env: Record<string, string> } {
  const codex = pinnedCodex();
  if (!codex || !isWindowsSandboxConfigured()) throw new Error("需要配置经过校验的官方 Codex Windows 沙箱运行时");
  const systemRoot = fs.realpathSync.native(process.env.SystemRoot!);
  const engineHome = fs.realpathSync.native(daemonConfig.homeDir);
  const db = path.resolve(daemonConfig.dbPath);
  const shell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!fs.statSync(shell).isFile()) throw new Error("系统 PowerShell 不可用");
  const roots = [...new Set([opts.workspaceRoot, ...opts.extraRoots].map((root) => fs.realpathSync.native(root)))];
  const forbidden = [
    engineHome, db, path.dirname(codex), systemRoot,
    ...(process.env.ProgramFiles ? [process.env.ProgramFiles] : [])
  ];
  for (const root of roots) {
    if (
      !/^[a-z]:\\/i.test(root) ||
      !fs.statSync(root).isDirectory() ||
      forbidden.some((p) => winOverlaps(p, root)) ||
      path.win32.relative(root, os.homedir()) === "" ||
      !path.win32.relative(path.win32.parse(root).root, root)
    ) {
      throw new Error("工作区与系统、运行时或引擎保护路径重叠");
    }
  }
  const metadata = new Map<string, string>();
  if (opts.mode === "workspace-write") {
    for (const root of roots) {
      for (const leaf of PROJECT_CONTROL_PATHS) {
        const entry = path.join(root, leaf);
        const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
        if (!stat) continue;
        if (
          stat.isSymbolicLink() ||
          (!stat.isDirectory() && !stat.isFile()) ||
          path.win32.relative(entry, fs.realpathSync.native(entry)) !== ""
        ) {
          throw new Error("工作区保护元数据必须为普通文件或目录");
        }
        metadata.set(entry.toLowerCase(), entry);
      }
    }
    for (const root of roots) {
      if (
        [...metadata.values()].some((entry) => {
          const rel = path.win32.relative(entry, root);
          return rel === "" || !path.win32.isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\");
        })
      ) {
        throw new Error("不能把受保护项目元数据作为终端根目录");
      }
    }
  }
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-win-sandbox-"));
  const cleanup = () => {
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* process teardown may still hold handles */ }
  };
  try {
    const state = path.join(parent, "state");
    const scratch = path.join(parent, "scratch");
    if (roots.some((root) => winOverlaps(root, parent))) throw new Error("沙箱状态目录和工作区重叠");
    fs.mkdirSync(state);
    fs.mkdirSync(scratch);
    fs.writeFileSync(
      path.join(state, "config.toml"),
      windowsSandboxProfile(opts.mode, opts.allowNetwork, roots, state, scratch, [engineHome, db], [...metadata.values()]),
      { flag: "wx" }
    );
    const env: Record<string, string> = {
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      PATH: path.join(systemRoot, "System32"),
      TEMP: scratch,
      TMP: scratch,
      CODEX_HOME: state,
      PATHEXT: ".COM;.EXE;.BAT;.CMD"
    };
    for (const name of ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramData", "USERNAME", "USERDOMAIN"]) {
      if (process.env[name]) env[name] = process.env[name]!;
    }
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    return {
      file: codex,
      args: [
        "sandbox", "windows", "--permission-profile", "ocira", "--cd", roots[0], "--",
        shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded
      ],
      backend: "windows-restricted-token",
      networkIsolated: !opts.allowNetwork,
      env,
      envOverride: env,
      cleanup
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
