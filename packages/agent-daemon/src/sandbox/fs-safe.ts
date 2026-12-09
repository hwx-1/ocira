import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createTwoFilesPatch } from "diff";
import { tool } from "ai";
import { z } from "zod";
import { withFileLock } from "./file-locks.js";
import type { ApprovalDecision } from "./approvals.js";

type ApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: "fs.writeFile";
  summary: string;
  payload: { filePath: string; unifiedDiff: string };
}) => Promise<ApprovalDecision>;

function resolveSafePath(workspaceRoot: string, targetPath: string): string {
  const root = fs.realpathSync(path.resolve(workspaceRoot));
  const resolved = path.resolve(root, targetPath);

  // 防软链接逃逸：字符串前缀判断挡不住指向工作区外的 symlink。
  // 找到最深的已存在祖先目录，realpath 解析其真实位置后拼回剩余路径再校验。
  let existing = resolved;
  const tail: string[] = [];
  while (!fs.existsSync(existing)) {
    tail.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const real = path.join(fs.realpathSync(existing), ...tail);

  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new Error(`[Security] 拒绝访问工作区之外的路径: ${targetPath}`);
  }
  return real;
}

export function createWorkspaceTools(workspaceRoot: string, taskId: string, requestApproval: ApprovalRequester, abortSignal?: AbortSignal) {
  return {
    "fs.readFile": tool({
      description: "读取项目工作区内的指定文件内容",
      parameters: z.object({
        filePath: z.string().describe("相对于项目根目录的文件路径")
      }),
      execute: async ({ filePath }) => {
        const fullPath = resolveSafePath(workspaceRoot, filePath);
        if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };
        const content = fs.readFileSync(fullPath, "utf8");
        return { filePath, content: content.slice(0, 30000) };
      }
    }),

    "fs.searchCode": tool({
      description: "在项目工作区内搜索关键词或函数定义",
      parameters: z.object({
        query: z.string().describe("要搜索的字符串或正则表达式")
      }),
      execute: async ({ query }) => {
        try {
          // FIX: 原脚本此处 \\" 转义层级不足且 $ 未处理，已用 JSON.stringify 生成 shell 安全字符串
          const safeQuery = JSON.stringify(query);
          const out = execSync(`git grep -n -I ${safeQuery} | head -n 40`, {
            cwd: workspaceRoot,
            encoding: "utf8"
          });
          return { matches: out || "未找到匹配项" };
        } catch {
          return { matches: "未找到匹配项或当前目录非 Git 仓库" };
        }
      }
    }),

    "git.diff": tool({
      description: "查看当前工作区未提交的 Git Diff 代码变更",
      parameters: z.object({}),
      execute: async () => {
        try {
          const diff = execSync("git diff", { cwd: workspaceRoot, encoding: "utf8" });
          return { diff: diff.slice(0, 30000) || "工作区干净，暂无未提交变更" };
        } catch (err) {
          return { error: String(err) };
        }
      }
    }),

    "git.status": tool({
      description: "查看当前项目 Git 状态",
      parameters: z.object({}),
      execute: async () => {
        try {
          const status = execSync("git status --short", { cwd: workspaceRoot, encoding: "utf8" });
          return { status: status || "工作区干净" };
        } catch (err) {
          return { error: String(err) };
        }
      }
    }),

    "fs.writeFile": tool({
      description: "创建或覆盖修改项目文件（会先生成 Diff 补丁并请求用户审批；并发写入同一文件时自动串行化并检测冲突）",
      parameters: z.object({
        filePath: z.string().describe("相对于项目根目录的目标文件路径"),
        newContent: z.string().describe("完整的最新文件内容"),
        reason: z.string().describe("本次修改的简要说明")
      }),
      execute: async ({ filePath, newContent, reason }) => {
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };
        const fullPath = resolveSafePath(workspaceRoot, filePath);
        const oldContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
        const unifiedDiff = createTwoFilesPatch(filePath, filePath, oldContent, newContent);
        const decision = await requestApproval({
          taskId,
          riskLevel: "medium",
          actionType: "fs.writeFile",
          summary: `修改文件 ${filePath}: ${reason}`,
          payload: { filePath, unifiedDiff }
        });
        if (!decision.approved) {
          return {
            status: "rejected",
            message: decision.feedback
              ? `用户拒绝了此次文件写入，并给出以下审阅意见：\n${decision.feedback}\n请逐条处理后重新提交写入。`
              : "用户拒绝了此次文件写入操作"
          };
        }
        if (abortSignal?.aborted) return { status: "cancelled", message: "任务已取消，写入未执行" };

        // 按真实路径加锁串行化写入；审批等待期间文件可能被其他并发节点/任务修改，
        // 落盘前重读校验，防止基于过期内容的写入悄悄覆盖他人变更（lost update）
        // 逐块接受：用户可能只勾选了部分 hunk，按回传内容落盘而不是模型提案
        const finalContent = typeof decision.content === "string" ? decision.content : newContent;

        return withFileLock(fullPath, () => {
          const currentContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
          if (currentContent !== oldContent) {
            return {
              status: "conflict",
              filePath,
              message: "文件在审批期间已被其他并发节点或任务修改，本次写入已阻止。请重新 fs.readFile 获取最新内容，合并你的修改后重试。"
            };
          }
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, finalContent, "utf8");
          return { status: "applied", filePath };
        });
      }
    })
  };
}
