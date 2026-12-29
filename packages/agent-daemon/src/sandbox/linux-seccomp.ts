import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 纯 TypeScript 生成的 Linux 内核 Seccomp-BPF（cBPF `struct sock_filter[]`）过滤器，
 * 通过 `bwrap --seccomp <fd>` 直接加载进内核（对标 OpenAI Codex `codex-linux-sandbox` seccomp 层）。
 *
 * 拦截策略（支持 x86_64 与 aarch64）：
 * 1. 校验 `seccomp_data.arch`，架构不匹配立即 `SECCOMP_RET_KILL_THREAD`（防止 32 位 compat syscall 号混淆绕过）；
 * 2. 以 `SECCOMP_RET_ERRNO | EPERM` 阻断高危逃逸/提权系统调用：
 *    `ptrace`、`process_vm_readv/writev`、`io_uring_setup/enter/register`、`bpf`、`userfaultfd`、
 *    `perf_event_open`、`kexec_load/file_load`、`mount/umount2/pivot_root/chroot`、
 *    `keyctl/add_key/request_key`、`setns/unshare`；
 * 3. 当 `denyNetworkSockets = true`（断网模式）时，除 `AF_UNIX (1)` 本地套接字外，
 *    其余 `socket(domain, ...)` 一律返回 `EPERM`，与 `--unshare-net` 构成双层防线。
 */

export type LinuxSeccompArch = "x64" | "arm64";

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;

const OFFSET_NR = 0;
const OFFSET_ARCH = 4;
const OFFSET_ARG0_LO = 16;

export const AUDIT_ARCH_X86_64 = 0xc000003e;
export const AUDIT_ARCH_AARCH64 = 0xc00000b7;

export const SECCOMP_RET_KILL_THREAD = 0x00000000;
export const SECCOMP_RET_ERRNO_EPERM = 0x00050001;
export const SECCOMP_RET_ALLOW = 0x7fff0000;

const AF_UNIX = 1;

export interface SockFilter {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

const ARCH_TABLES: Record<
  LinuxSeccompArch,
  { auditArch: number; socketNr: number; deniedSyscalls: readonly number[] }
> = {
  x64: {
    auditArch: AUDIT_ARCH_X86_64,
    socketNr: 41,
    deniedSyscalls: [
      101, // ptrace
      155, // pivot_root
      161, // chroot
      165, // mount
      166, // umount2
      246, // kexec_load
      248, // add_key
      249, // request_key
      250, // keyctl
      272, // unshare
      298, // perf_event_open
      308, // setns
      310, // process_vm_readv
      311, // process_vm_writev
      320, // kexec_file_load
      321, // bpf
      323, // userfaultfd
      425, // io_uring_setup
      426, // io_uring_enter
      427  // io_uring_register
    ]
  },
  arm64: {
    auditArch: AUDIT_ARCH_AARCH64,
    socketNr: 198,
    deniedSyscalls: [
      39,  // umount2
      40,  // mount
      41,  // pivot_root
      51,  // chroot
      97,  // unshare
      104, // kexec_load
      117, // ptrace
      217, // add_key
      218, // request_key
      219, // keyctl
      241, // perf_event_open
      268, // setns
      270, // process_vm_readv
      271, // process_vm_writev
      280, // bpf
      282, // userfaultfd
      294, // kexec_file_load
      425, // io_uring_setup
      426, // io_uring_enter
      427  // io_uring_register
    ]
  }
};

export function resolveSeccompArch(arch: string = process.arch): LinuxSeccompArch | null {
  if (arch === "x64") return "x64";
  if (arch === "arm64") return "arm64";
  return null;
}

/**
 * 构建 cBPF 指令序列（可被单测逐条解析验证指令与跳转偏移）。
 */
export function buildSeccompFilterInstructions(opts: {
  arch: LinuxSeccompArch;
  denyNetworkSockets: boolean;
  plugin?: boolean;
}): SockFilter[] {
  const table = ARCH_TABLES[opts.arch];
  const insns: SockFilter[] = [];

  // 0: load arch
  insns.push({ code: BPF_LD_W_ABS, jt: 0, jf: 0, k: OFFSET_ARCH });
  // 1: if arch == expected -> skip kill (jt=1), else kill (jf=0)
  insns.push({ code: BPF_JMP_JEQ_K, jt: 1, jf: 0, k: table.auditArch });
  // 2: kill on wrong architecture
  insns.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_THREAD });
  // 3: load syscall nr
  insns.push({ code: BPF_LD_W_ABS, jt: 0, jf: 0, k: OFFSET_NR });

  if (opts.plugin) {
    // Keep pthread_create usable. libc retries clone after ENOSYS on clone3.
    const deny = { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO_EPERM };
    const match = (nr: number, skip = 1) => ({ code: BPF_JMP_JEQ_K, jt: 0, jf: skip, k: nr });
    if (opts.arch === "x64") insns.push(match(57), deny, match(58), deny);
    insns.push(match(435), { ...deny, k: 0x00050026 },
      match(opts.arch === "x64" ? 56 : 220, 3),
      { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: OFFSET_ARG0_LO },
      { code: 0x45, jt: 1, jf: 0, k: 0x10000 }, deny,
      { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: OFFSET_NR });
  }
  const start = insns.length;
  const deniedCount = table.deniedSyscalls.length;
  const socketBlockLen = opts.denyNetworkSockets ? 3 : 0;
  // 尾部固定两条返回： [ALLOW, DENY_EPERM]
  // 布局：
  //   [start .. start+deniedCount-1]        : JEQ deniedSyscall -> jump to DENY_EPERM
  //   (optional if denyNetworkSockets):
  //     idx S   : JEQ socketNr -> jt=0 (fall through to S+1), jf=2 (jump to ALLOW)
  //     idx S+1 : LD args[0] (socket domain)
  //     idx S+2 : JEQ AF_UNIX -> jt=0 (fall through to ALLOW), jf=1 (jump to DENY_EPERM)
  //   idx A = start + deniedCount + socketBlockLen     : RET ALLOW
  //   idx D = A + 1                                : RET ERRNO|EPERM
  const denyIndex = start + deniedCount + socketBlockLen + 1;

  for (let i = 0; i < deniedCount; i++) {
    const currentIndex = start + i;
    const jt = denyIndex - currentIndex - 1;
    insns.push({ code: BPF_JMP_JEQ_K, jt, jf: 0, k: table.deniedSyscalls[i] });
  }

  if (opts.denyNetworkSockets) {
    // if nr == socketNr -> continue to load arg0, else jump over 2 insns directly to ALLOW
    insns.push({ code: BPF_JMP_JEQ_K, jt: 0, jf: 2, k: table.socketNr });
    insns.push({ code: BPF_LD_W_ABS, jt: 0, jf: 0, k: OFFSET_ARG0_LO });
    // if domain == AF_UNIX -> fall through to ALLOW (jt=0), else jump to DENY_EPERM (jf=1)
    insns.push({ code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: AF_UNIX });
  }

  // ALLOW
  insns.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ALLOW });
  // DENY_EPERM
  insns.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO_EPERM });

  return insns;
}

/** 将 `SockFilter[]` 编码为 Linux 内核小端字节序的 `struct sock_filter[]` 二进制缓冲 */
export function encodeSeccompBpf(filters: readonly SockFilter[]): Buffer {
  const buf = Buffer.alloc(filters.length * 8);
  for (let i = 0; i < filters.length; i++) {
    const f = filters[i];
    const off = i * 8;
    buf.writeUInt16LE(f.code, off);
    buf.writeUInt8(f.jt, off + 2);
    buf.writeUInt8(f.jf, off + 3);
    buf.writeUInt32LE(f.k >>> 0, off + 4);
  }
  return buf;
}

/**
 * 为 `bwrap --seccomp 3` 创建只读文件描述符并复位到 offset 0（关闭并删除临时文件由 cleanup 负责）。
 */
export function openSeccompBpfFd(opts: {
  arch?: string;
  denyNetworkSockets: boolean;
  plugin?: boolean;
}): { fd: number; cleanup: () => void } | null {
  const arch = resolveSeccompArch(opts.arch);
  if (!arch) return null;
  const bpf = encodeSeccompBpf(buildSeccompFilterInstructions({ arch, denyNetworkSockets: opts.denyNetworkSockets, plugin: opts.plugin }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-seccomp-"));
  const file = path.join(dir, "filter.bpf");
  try {
    fs.writeFileSync(file, bpf, { mode: 0o600, flag: "wx" });
    const fd = fs.openSync(file, "r");
    let closed = false;
    return {
      fd,
      cleanup: () => {
        if (closed) return;
        closed = true;
        try { fs.closeSync(fd); } catch { /* already closed */ }
      }
    };
  } finally {
    // The open descriptor keeps the filter alive. No pathname needs to survive spawn.
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
