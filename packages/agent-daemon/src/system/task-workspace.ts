import fs from "node:fs";
import path from "node:path";
import { TaskStartParamsSchema } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { isGitRepo, repoRootOf } from "../sandbox/git-worktree.js";

const workspaceParams = TaskStartParamsSchema.pick({
  workspace: true, isolation: true, extraRoots: true, allowLocalExtraRoots: true
});

function contains(parent: string, child: string) {
  const rel = path.relative(parent, child);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function realDirectory(dir: string, label: string) {
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${label}不存在或不是文件夹: ${dir}`);
  }
  return fs.realpathSync.native(dir);
}

/** task.start 和 task.enqueue 使用相同的工作目录、隔离和附加目录规则。 */
export function resolveTaskWorkspace(taskId: string, params: Record<string, unknown>) {
  const input = workspaceParams.parse(params);
  const selected = input.workspace?.trim();
  const roots = (input.extraRoots ?? []).map(root => root.trim()).filter(Boolean);
  if (!selected) {
    if (input.isolation === "worktree") throw new Error("工作树隔离需要选择 Git 项目");
    if (roots.length) throw new Error("请先选择主项目，再添加附加目录");
    // 不将整个用户主目录或守护进程的启动目录暴露给项目外任务。
    const parent = path.resolve(daemonConfig.homeDir, "workspaces");
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(parent).isDirectory()) throw new Error("项目外任务目录不能是链接");
    const workspace = path.join(parent, taskId);
    fs.mkdirSync(workspace, { mode: 0o700 });
    return { workspace, isolation: "local" as const, extraRoots: [], project: false };
  }

  const workspace = path.resolve(selected);
  const primary = realDirectory(workspace, "项目目录");
  const inGit = input.isolation !== "local" && isGitRepo(workspace);
  const isolation = input.isolation ?? (inGit ? "worktree" : "local");
  if (isolation === "worktree") {
    if (!inGit) throw new Error("该项目不是 Git 仓库，无法使用工作树隔离。请选择本地目录模式。");
    // Git 会从仓库根创建工作树，不能把只选中的子目录扩大为整个仓库。
    if (path.relative(primary, fs.realpathSync.native(repoRootOf(workspace)))) {
      throw new Error("工作树隔离需要选择 Git 仓库根目录。只访问子目录时请选择本地目录模式。");
    }
  } else if (input.isolation === undefined && fs.existsSync(path.join(workspace, ".git"))) {
    throw new Error("无法确认 Git 仓库状态，请检查 Git 环境或明确选择本地目录模式。");
  }

  const extraRoots: string[] = [];
  const seen = new Set([primary]);
  for (const root of roots) {
    const resolved = path.resolve(root);
    if (resolved === workspace) continue;
    const real = realDirectory(resolved, "附加目录");
    if (isolation === "worktree") {
      if (contains(real, primary) || contains(primary, real)) throw new Error("附加目录不能与隔离的主项目重叠");
      if (!input.allowLocalExtraRoots) throw new Error("工作树只隔离主项目，请先确认允许直接访问附加目录");
    }
    if (!seen.has(real)) {
      seen.add(real);
      extraRoots.push(resolved);
    }
  }
  return { workspace, isolation, extraRoots, project: true };
}
