import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { buildChildEnv } from "../sandbox/pty-runner.js";
import { engineSettings } from "./settings.js";

/**
 * 项目初始化脚本（设置页「环境」）：
 * 任务启动前在执行目录跑一次用户配置的 setup 命令（安装依赖、生成产物等）。
 * 匹配规则：按任务的原项目目录（或独立调用的 cwd）找已配置文件夹的最长前缀；
 * 脚本始终在任务实际执行目录运行，即使 Git 工作树物理位置不在原项目下。
 * 失败 / 超时 → 任务直接失败并给出原因，避免在环境没就绪的情况下继续执行。
 */

export interface ProjectEnvResult {
  ok: boolean;
  /** 命中的项目路径（未配置时为 null） */
  projectPath: string | null;
  output: string;
  reason?: string;
}

const MAX_OUTPUT_CHARS = 4000;

export function runProjectEnv(cwd: string, projectRoot = cwd): ProjectEnvResult {
  const projects = engineSettings.get().environment.projects;
  const project = path.resolve(projectRoot);
  const match = Object.keys(projects)
    .map((key) => path.resolve(key))
    .filter((key) => project === key || project.startsWith(key.endsWith(path.sep) ? key : key + path.sep))
    .sort((a, b) => b.length - a.length)[0];
  if (!match) return { ok: true, projectPath: null, output: "" };

  const config = projects[Object.keys(projects).find((key) => path.resolve(key) === match)!];
  const command = config.setup.trim();
  if (!command) return { ok: true, projectPath: match, output: "" };

  const file = os.platform() === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/zsh";
  const args = os.platform() === "win32" ? ["-Command", command] : ["-lc", command];
  const res = spawnSync(file, args, {
    cwd: path.resolve(cwd),
    env: buildChildEnv(),
    timeout: config.timeoutMs,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024
  });
  const output = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim().slice(-MAX_OUTPUT_CHARS);
  if (res.error || res.status !== 0) {
    const reason = res.error ? String((res.error as Error).message ?? res.error) : `退出码 ${res.status}`;
    console.error(`[Env] 项目初始化脚本失败（${match}）: ${reason}`);
    return { ok: false, projectPath: match, output, reason };
  }
  return { ok: true, projectPath: match, output };
}
