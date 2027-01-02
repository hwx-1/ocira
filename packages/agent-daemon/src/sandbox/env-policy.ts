import type { OsSandboxBackend, SandboxMode, SandboxNetworkMode } from "@myagent/protocol-sdk";

/**
 * 沙箱环境变量策略（对标 OpenAI Codex `ShellEnvironmentPolicy`）：
 * - 基础白名单保留开发工具链所需变量（PATH/HOME/LANG/NVM/PNPM/CARGO/GOPATH 等）；
 * - 强制剥离一切凭据/密钥类环境变量（*KEY* / *SECRET* / *TOKEN* / *PASSWORD* / *CREDENTIAL* / 模型厂商前缀等）；
 * - 按网络模式精确注入或剥离代理变量（off 清除代理并设 NO_PROXY=*；restricted 强制指向托管代理）；
 * - 注入 `OCIRA_SANDBOX` / `OCIRA_SANDBOX_MODE` / `OCIRA_SANDBOX_NETWORK` 标识供工具自感知。
 */

const SAFE_POSIX_ENV_WHITELIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "_",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "npm_config_registry",
  "PNPM_HOME",
  "NVM_DIR",
  "VOLTA_HOME",
  "BUN_INSTALL",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOMODCACHE",
  "VIRTUAL_ENV",
  "PYENV_ROOT",
  "RBENV_ROOT",
  "JAVA_HOME",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "ANDROID_NDK_HOME",
  "ANDROID_SERIAL",
  "ADB_SERVER_SOCKET",
  "DEVELOPER_DIR",
  "FLUTTER_ROOT",
  "PUB_CACHE",
  "DEVECO_SDK_HOME",
  "OHOS_SDK_HOME",
  "HOS_SDK_HOME",
  "HDC_SERVER_PORT",
  "GRADLE_USER_HOME",
  "COCOAPODS_CACHE_DIR",
  "CP_HOME_DIR",
  "HOMEBREW_PREFIX",
  "HOMEBREW_CELLAR",
  "HOMEBREW_REPOSITORY"
]);

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy"
] as const;

const SECRET_ENV_PATTERN =
  /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD_SECRET|CREDENTIAL|CRED|PRIVATE|COOKIE|SESSION|AUTH)(?:$|_)|^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE_API|AZURE|AWS|GH|GITHUB|GITLAB|NPM|PYPI|STRIPE|SUPABASE|DATABASE|REDIS|SENTRY)_/i;

export function isSecretEnvKey(key: string): boolean {
  if (key === "PWD" || key === "OLDPWD" || key === "SSH_AUTH_SOCK") {
    return key === "SSH_AUTH_SOCK";
  }
  return SECRET_ENV_PATTERN.test(key);
}

export interface BuildSandboxEnvOptions {
  baseEnv?: Record<string, string>;
  sourceEnv?: NodeJS.ProcessEnv;
  backend?: OsSandboxBackend;
  mode?: SandboxMode;
  networkMode?: SandboxNetworkMode;
  managedProxyUrl?: string;
  term?: string;
}

export function buildSandboxEnv(opts: BuildSandboxEnvOptions = {}): Record<string, string> {
  const source = opts.sourceEnv ?? process.env;
  const env: Record<string, string> = {};

  if (opts.baseEnv) {
    for (const [key, value] of Object.entries(opts.baseEnv)) {
      if (!isSecretEnvKey(key)) env[key] = value;
    }
  } else {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== "string") continue;
      if (isSecretEnvKey(key)) continue;
      if (SAFE_POSIX_ENV_WHITELIST.has(key)) {
        env[key] = value;
      }
    }
    env.TERM = opts.term ?? "xterm-color";
  }

  const networkMode = opts.networkMode ?? "full";
  if (networkMode === "off") {
    for (const key of PROXY_ENV_KEYS) delete env[key];
    env.NO_PROXY = "*";
    env.no_proxy = "*";
  } else if (networkMode === "restricted") {
    if (!opts.managedProxyUrl) throw new Error("受限网络必须使用托管代理");
    env.HTTP_PROXY = opts.managedProxyUrl;
    env.HTTPS_PROXY = opts.managedProxyUrl;
    env.ALL_PROXY = opts.managedProxyUrl;
    env.http_proxy = opts.managedProxyUrl;
    env.https_proxy = opts.managedProxyUrl;
    env.all_proxy = opts.managedProxyUrl;
    env.NO_PROXY = "";
    env.no_proxy = "";
  } else if (!opts.baseEnv) {
    for (const key of PROXY_ENV_KEYS) {
      const val = source[key];
      if (typeof val === "string") env[key] = val;
    }
  }

  if (opts.backend && opts.backend !== "none") {
    env.OCIRA_SANDBOX = opts.backend;
  }
  if (opts.mode) {
    env.OCIRA_SANDBOX_MODE = opts.mode;
  }
  if (opts.networkMode) {
    env.OCIRA_SANDBOX_NETWORK = opts.networkMode;
  }
  return env;
}
