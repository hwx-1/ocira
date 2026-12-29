import path from "node:path";
import { runConfiguredCommand } from "../sandbox/configured-command.js";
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

export async function runProjectEnv(cwd: string, projectRoot = cwd, signal?: AbortSignal): Promise<ProjectEnvResult> {
  const { sandbox, environment: { projects } } = engineSettings.get();
  const project = path.resolve(projectRoot);
  const match = Object.keys(projects)
    .map((key) => path.resolve(key))
    .filter((key) => project === key || project.startsWith(key.endsWith(path.sep) ? key : key + path.sep))
    .sort((a, b) => b.length - a.length)[0];
  if (!match) return { ok: true, projectPath: null, output: "" };

  const config = projects[Object.keys(projects).find((key) => path.resolve(key) === match)!];
  const command = config.setup.trim();
  if (!command) return { ok: true, projectPath: match, output: "" };

  const result = await runConfiguredCommand(sandbox, path.resolve(cwd), command, config.timeoutMs, signal);
  const output = result.output.slice(-MAX_OUTPUT_CHARS);
  if (!result.ok) {
    console.error(`[Env] 项目初始化脚本失败（${match}）: ${result.reason}`);
    return { ok: false, projectPath: match, output, reason: result.reason };
  }
  return { ok: true, projectPath: match, output };
}
