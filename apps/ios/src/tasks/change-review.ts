import type { GitChangesResult, GitFileChange, GitFileDiffResult } from "../../../../packages/protocol-sdk/src/git";
import type { GitStatusResult, TaskSummary, WorktreeDiffResult } from "@/lib/types";

type Request = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
type Target = Pick<TaskSummary, "id" | "isolation" | "workspacePath">;
export type ReviewFile = GitFileChange & { legacyPatch?: string };
export type Review = {
  branch?: string;
  state?: WorktreeDiffResult["state"];
  files: ReviewFile[];
  truncated?: boolean;
};
export type CodeLine = {
  kind: "context" | "added" | "removed" | "note" | "gap";
  before?: number;
  after?: number;
  text: string;
};

export function parsePatch(patch: string) {
  const rows: CodeLine[] = [];
  let before = 0, after = 0, additions = 0, deletions = 0;
  let oldLeft = 0, newLeft = 0, inHunk = false, truncated = false;
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)/.exec(line);
    if (match) {
      before = Number(match[1]);
      after = Number(match[3]);
      oldLeft = Number(match[2] ?? 1);
      newLeft = Number(match[4] ?? 1);
      const context = match[5].trim();
      if (rows.length || context) rows.push({ kind: "gap", text: context || "第 " + (after || before) + " 行" });
      inHunk = true;
    } else if (/^\[diff truncated/.test(line)) {
      truncated = true;
    } else if (line.startsWith("\\ No newline")) {
      rows.push({ kind: "note", text: "文件末尾没有换行符" });
    } else if (inHunk && line.startsWith("+")) {
      rows.push({ kind: "added", text: line.slice(1), after: after++ });
      additions++;
      newLeft--;
    } else if (inHunk && line.startsWith("-")) {
      rows.push({ kind: "removed", text: line.slice(1), before: before++ });
      deletions++;
      oldLeft--;
    } else if (inHunk && line.startsWith(" ")) {
      rows.push({ kind: "context", text: line.slice(1), before: before++, after: after++ });
      oldLeft--;
      newLeft--;
    } else if (line && !/^(diff --git |index |--- |\+\+\+ |={4,}|similarity index |rename (from|to) |(new file|deleted file) mode |Binary files )/.test(line)) {
      rows.push({ kind: "note", text: line });
    }
  }
  return { rows, additions, deletions, truncated: truncated || oldLeft > 0 || newLeft > 0 };
}

// Older desktop versions send one git patch with C-quoted UTF-8 paths.
function gitPath(value: string) {
  if (!value.startsWith('"')) return value;
  try {
    const decoded = value.replace(/(?:\\[0-7]{3})+/g, bytes =>
      decodeURIComponent(bytes.replace(/\\([0-7]{3})/g, (_, code) => "%" + parseInt(code, 8).toString(16).padStart(2, "0"))));
    return JSON.parse(decoded) as string;
  } catch { return value; }
}

function legacyFiles(patch: string, status: GitFileChange[] = []): ReviewFile[] {
  const files = new Map<string, ReviewFile>(status.map(file => [file.path, { ...file, legacyPatch: "" }]));
  const [body, untracked] = patch.replace(/\r\n/g, "\n").split(/^# 未跟踪文件\n/m);
  for (const part of body.split(/(?=^diff --git )/m)) {
    if (!part.trim()) continue;
    const from = /^--- ([^\t\n]+)/m.exec(part)?.[1];
    const to = /^\+\+\+ ([^\t\n]+)/m.exec(part)?.[1];
    const rename = /^rename to (.+)$/m.exec(part)?.[1];
    const oldName = /^rename from (.+)$/m.exec(part)?.[1];
    const header = /^diff --git .+? ("?b\/.+)$/m.exec(part)?.[1];
    const name = to === "/dev/null" ? from : to || header;
    const path = rename ? gitPath(rename) : name ? gitPath(name).replace(/^[ab]\//, "") : "变更内容";
    const { additions, deletions, truncated } = parsePatch(part);
    const entry = files.get(path);
    files.set(path, {
      ...entry, path, oldPath: oldName ? gitPath(oldName) : entry?.oldPath,
      status: entry?.status ?? (rename ? "R" : from === "/dev/null" ? "A" : to === "/dev/null" ? "D" : "M"),
      binary: /^Binary files /m.test(part), additions, deletions, truncated, legacyPatch: part
    });
  }
  for (const name of untracked?.split("\n") ?? []) {
    const path = gitPath(name);
    if (path && !files.has(path)) files.set(path, { path, status: "??", legacyPatch: "" });
  }
  return [...files.values()];
}

export async function loadReview(request: Request, task: Target): Promise<Review> {
  if (task.isolation === "worktree") {
    const data = await request<WorktreeDiffResult & { files?: GitFileChange[] }>("worktree.diff", { taskId: task.id });
    const files = data.files ?? legacyFiles(data.diff);
    return { branch: data.branch, state: data.state, files, truncated: data.changedFiles > files.length };
  }
  const cwd = task.workspacePath;
  try {
    const data = await request<GitChangesResult>("git.changes", { cwd, scope: "working" });
    if (Array.isArray(data?.files)) return data;
  } catch (error) {
    const code = (error as { code?: number })?.code;
    if (code !== -32004 && code !== -32601 && !/不支持此方法|未知方法|method not found/i.test(String(error))) throw error;
  }
  const [status, result] = await Promise.all([
    request<GitStatusResult>("git.status", { cwd }), request<{ diff: string }>("git.diff", { cwd })
  ]);
  return { branch: status.branch, files: legacyFiles(result.diff, status.files) };
}

export async function readFilePatch(request: Request, task: Target, file: ReviewFile) {
  if (file.binary || file.truncated && file.legacyPatch === undefined) return { rows: [], binary: file.binary, truncated: file.truncated };
  if (file.legacyPatch !== undefined) return { ...parsePatch(file.legacyPatch), binary: false };
  const path = file.path;
  const data = task.isolation === "worktree"
    ? await request<GitFileDiffResult>("worktree.fileDiff", { taskId: task.id, path })
    : await request<GitFileDiffResult>("git.fileDiff", { cwd: task.workspacePath, path, scope: "working" });
  if (data.path !== path) throw new Error("文件路径已变化，请刷新变更列表");
  const parsed = parsePatch(data.patch);
  return { ...parsed, binary: data.binary, truncated: data.truncated || parsed.truncated };
}

export type WorktreeAction = "apply" | "discard";
export async function deliverReview(request: Request, taskId: string, action: WorktreeAction) {
  if (action === "apply") {
    const result = await request<{ applied: boolean; message?: string }>("worktree.apply", { taskId });
    if (!result.applied) throw new Error(result.message || "变更未应用，请刷新后重试");
    return result.message || "变更已应用到工作区";
  }
  const result = await request<{ discarded: boolean }>("worktree.discard", { taskId });
  if (!result.discarded) throw new Error("未能丢弃工作树，请刷新后重试");
  return "工作树已丢弃";
}
