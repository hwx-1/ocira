import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { posix as path } from "node:path";

/**
 * Rosetta 下 /usr/bin/git 会以 Intel 架构加载 xcrun，而开发工具可能只有 ARM 版本。
 * 直接使用当前开发工具的 Git，保留用户放在 /usr/bin 前面的命令优先级。
 */
export function configureMacGitPath(runtime: Pick<NodeJS.Process, "platform" | "arch" | "env"> = process): void {
  if (runtime.platform !== "darwin" || runtime.arch !== "x64") return;
  const dirs = (runtime.env.PATH ?? "/usr/bin:/bin").split(path.delimiter);
  const shim = dirs.indexOf("/usr/bin");
  if (shim < 0) return;
  try {
    // Intel 真机无法执行 -arm64。xcode-select -p 在未安装开发工具时不会弹出安装提示。
    const developer = execFileSync("/usr/bin/arch", ["-arm64", "/usr/bin/xcode-select", "-p"], {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (!path.isAbsolute(developer) || developer.includes(path.delimiter)) return;
    const bin = path.join(developer, "usr", "bin");
    const previous = dirs.indexOf(bin);
    if (previous >= 0 && previous <= shim) return;
    fs.accessSync(path.join(bin, "git"), fs.constants.X_OK);
    if (previous > shim) dirs.splice(previous, 1);
    dirs.splice(shim, 0, bin);
    runtime.env.PATH = dirs.join(path.delimiter);
  } catch {
    // 没有可用的原生工具链时继续使用原 PATH，实际请求 Git 时再报告错误。
  }
}
