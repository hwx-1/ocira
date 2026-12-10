import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { buildChildEnv } from "../sandbox/pty-runner.js";
import { engineSettings } from "./settings.js";

/**
 * 项目初始化脚本（设置页「环境」）：
 * 任务启动前在执行目录跑一次用户配置的 setup 命令（安装依赖、生成产物等）。
 * 匹配规则：执行目录等于某个已配置项目路径，或位于其子目录（取最长匹配）。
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

export function runProjectEnv(cwd: string): ProjectEnvResult {
  const projects = engineSettings.get().environment.projects;
  const resolved = path.resolve(cwd);
  const match = Object.keys(projects)
    .map((key) => path.resolve(key))
    .filter((key) => resolved === key || resolved.startsWith(key + path.sep))
    .sort((a, b) => b.length - a.length)[0];
  if (!match) return { ok: true, projectPath: null, output: "" };

  const config = projects[Object.keys(projects).find((key) => path.resolve(key) === match)!];
  const command = config.setup.trim();
  if (!command) return { ok: true, projectPath: match, output: "" };

  const file = os.platform() === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/zsh";
  const args = os.platform() === "win32" ? ["-Command", command] : ["-lc", command];
  const res = spawnSync(file, args, {
    cwd: resolved,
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
