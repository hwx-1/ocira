import type { OsSandboxBackend, SandboxMode, SandboxNetworkMode } from "@myagent/protocol-sdk";

/**
 * 沙箱拦截识别与结构化反馈（对标 OpenAI Codex `is_likely_sandbox_denied`）：
 * 当命令在沙箱内非零退出时，识别由 OS 内核/托管代理触发的拦截信号并分类，
 * 帮助模型理解失败源于权限边界而非代码逻辑错误，避免盲目重试或尝试绕过沙箱。
 */

export type SandboxDenialCategory =
  | "filesystem-write"
  | "filesystem-read"
  | "host-service"
  | "network"
  | "syscall"
  | "unknown";

export interface SandboxDenialResult {
  denied: boolean;
  category?: SandboxDenialCategory;
  reason?: string;
  hint?: string;
}

const NETWORK_DENIAL_PATTERNS = [
  /\[SandboxNetworkProxy\]/i,
  /Network is unreachable/i,
  /Temporary failure in name resolution/i,
  /Could not resolve host/i,
  /nodename nor servname provided/i,
  /ENETUNREACH|EAI_AGAIN|EAI_NONAME/i,
  /ProxyError|403 Forbidden.*SandboxNetworkProxy/i,
  /Sandbox: .* deny.* network-/i
];

const HOST_SERVICE_DENIAL_PATTERNS = [
  /com\.apple\.(?:windowserver|coreservices\.launchservicesd|CoreSimulator|CoreDevice|mobile\.usbmuxd|pasteboard|accessibility)/i,
  /kLSServerCommunicationErr|LSOpenURLsWithRole\(\) failed|CoreSimulatorService|CoreDeviceService|Unable to connect to.*CoreSimulator/i,
  /cannot connect to daemon.*(?:5037|adb)|adb:.*(?:failed to check server version|cannot bind|Operation not permitted)|failed to start daemon.*adb/i,
  /usbmuxd.*(?:Operation not permitted|Permission denied|EPERM|EACCES)/i,
  /Cannot connect to the Docker daemon.*(?:Permission denied|Operation not permitted)/i,
  /CGSSessionScreenIsLocked|CGSInitialize|WindowServer.*(?:Operation not permitted|denied|not permitted)/i
];

const WRITE_DENIAL_PATTERNS = [
  /Read-only file system/i,
  /EROFS\b/,
  /Sandbox: .* deny.* file-write/i,
  /cannot create .* Operation not permitted/i,
  /cannot touch .* Operation not permitted/i,
  /cannot open .* Read-only file system/i,
  /EACCES:?\s*permission denied.*(?:open|mkdir|scandir|unlink|rename|rmdir|link|symlink|write)/i,
  /Permission denied\s*\(os error 13\)/i,
  /(?:Failed|Unable) to create directory .*Permission denied/i,
  /DerivedData.*(?:Operation not permitted|Permission denied|Read-only file system|You don['’]t have permission)/i,
  /(?:could not lock config file|Unable to create .*\.lock).*(?:Operation not permitted|Permission denied)/i
];

const READ_DENIAL_PATTERNS = [
  /Sandbox: .* deny.* file-read/i,
  /cat: .*: Operation not permitted/i,
  /cannot open .* Permission denied/i
];

const GENERIC_DENIAL_PATTERNS = [
  /Operation not permitted/i,
  /EPERM\b/,
  /Access is denied/i,
  /UnauthorizedAccessException/i,
  /ERROR_ACCESS_DENIED|0x80070005/i,
  /\[WindowsSandbox\]/i,
  /bwrap: .*Operation not permitted/i,
  /Bad system call/i
];

export function detectSandboxDenial(params: {
  exitCode: number;
  output: string;
  backend: OsSandboxBackend;
  mode: SandboxMode;
  networkMode: SandboxNetworkMode;
}): SandboxDenialResult {
  if (params.exitCode === 0 || params.backend === "none" || params.mode === "full-access") {
    return { denied: false };
  }

  const text = params.output || "";
  const canSuggestEscalation = params.mode === "workspace-write";

  // Linux seccomp SIGSYS (128 + 31 = 159)
  if (params.exitCode === 159 || /Bad system call/i.test(text)) {
    return {
      denied: true,
      category: "syscall",
      reason: "进程调用了被 Seccomp-BPF 禁止的高危系统调用（SIGSYS）",
      hint: "该操作被内核系统调用过滤器阻断；请改用工作区内常规开发工具，勿尝试绕过沙箱。"
    };
  }

  if (HOST_SERVICE_DENIAL_PATTERNS.some((re) => re.test(text))) {
    return {
      denied: true,
      category: "host-service",
      reason: "命令需要访问被沙箱隔离的本机系统服务、图形界面或真机调试通道",
      hint: canSuggestEscalation
        ? "真机验证（iOS/Android/HarmonyOS）、模拟器、原生桌面启动或宿主服务需要本机环境；如任务确需在宿主执行，请重新调用 pty_execCommand 并传 escalated=true 与具体 justification 申请单次本机人工审批。"
        : "当前为只读模式，无法访问本机图形界面、真机或宿主服务。"
    };
  }

  if (NETWORK_DENIAL_PATTERNS.some((re) => re.test(text))) {
    const detail =
      params.networkMode === "off"
        ? "当前沙箱处于断网模式（networkMode=off）"
        : params.networkMode === "restricted"
          ? "目标域名未命中受限网络代理白名单或指向私网地址"
          : "沙箱阻止了该网络连接";
    return {
      denied: true,
      category: "network",
      reason: detail,
      hint: canSuggestEscalation
        ? "如需访问外部网络，可提醒用户在设置中放开网络或添加白名单；如仅此单条命令确需联网（如真机/工具链验证），也可传 escalated=true 并附 justification 申请单次本机人工审批。"
        : "如需访问该外部域名，请提醒用户在设置中放开网络或在允许域名白名单中添加目标域名。"
    };
  }

  if (WRITE_DENIAL_PATTERNS.some((re) => re.test(text))) {
    return {
      denied: true,
      category: "filesystem-write",
      reason:
        params.mode === "read-only"
          ? "当前为只读沙箱模式（read-only），禁止任何文件写入"
          : "命令尝试写入工作区之外或受保护的只读子路径（如 .git / .myagent / .ocira）",
      hint: canSuggestEscalation
        ? "请优先仅在已授权工作区的普通路径内写入；若因 Xcode DerivedData、Cargo/Gradle/CocoaPods 等工作区外宿主工具链缓存导致受阻，可传 escalated=true 与具体 justification 申请单次本机人工审批；切勿尝试绕过 .git 等只读保护目录。"
        : "请仅在已授权工作区的普通路径内写入；切勿尝试绕过只读保护目录。"
    };
  }

  if (READ_DENIAL_PATTERNS.some((re) => re.test(text))) {
    return {
      denied: true,
      category: "filesystem-read",
      reason: "沙箱阻止了读取受保护的本机敏感凭据路径",
      hint: "敏感凭据目录（如 ~/.ssh / ~/.aws / 引擎凭据）对沙箱默认不可读。"
    };
  }

  if (GENERIC_DENIAL_PATTERNS.some((re) => re.test(text))) {
    const category: SandboxDenialCategory = params.mode === "read-only" ? "filesystem-write" : "unknown";
    return {
      denied: true,
      category,
      reason: `命令被 ${params.backend} OS 级沙箱拦截（退出码 ${params.exitCode}）`,
      hint: canSuggestEscalation
        ? "操作超出当前沙箱边界；请优先在工作区内调整方案，若确需真机、模拟器、原生 GUI 或宿主工具链支持，可传 escalated=true 并附 justification 申请单次本机人工审批。"
        : "操作超出当前只读沙箱边界；请调整方案或在允许的只读范围内核对证据。"
    };
  }

  return { denied: false };
}
