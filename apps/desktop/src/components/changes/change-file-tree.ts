import type { GitFileChange } from "@myagent/protocol-sdk";

export interface ChangeDirNode {
  kind: "dir";
  path: string;
  name: string;
  children: ChangeNode[];
}

export interface ChangeFileNode {
  kind: "file";
  path: string;
  name: string;
  file: GitFileChange;
}

export type ChangeNode = ChangeDirNode | ChangeFileNode;

function compareNodes(a: ChangeNode, b: ChangeNode): number {
  if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
  return a.name.localeCompare(b.name, "zh-CN");
}

function sortNodes(nodes: ChangeNode[]): void {
  nodes.sort(compareNodes);
  for (const node of nodes) {
    if (node.kind === "dir") sortNodes(node.children);
  }
}

/** 将变更文件按仓库相对路径组装成目录树。 */
export function buildChangeTree(files: GitFileChange[]): ChangeNode[] {
  const roots: ChangeNode[] = [];
  const dirsByPath = new Map<string, ChangeDirNode>();
  const filesByPath = new Map<string, ChangeFileNode>();

  for (const file of files) {
    const parts = file.path.split("/");
    let siblings = roots;
    let path = "";

    for (let index = 0; index < parts.length; index += 1) {
      const name = parts[index];
      path = path ? `${path}/${name}` : name;
      const isFile = index === parts.length - 1;

      if (isFile) {
        const existing = filesByPath.get(path);
        if (existing) {
          existing.file = file;
          break;
        }

        const node: ChangeFileNode = { kind: "file", path, name, file };
        filesByPath.set(path, node);
        siblings.push(node);
        break;
      }

      let dir = dirsByPath.get(path);
      if (!dir) {
        dir = { kind: "dir", path, name, children: [] };
        dirsByPath.set(path, dir);
        siblings.push(dir);
      }
      siblings = dir.children;
    }
  }

  sortNodes(roots);
  return roots;
}

function matchesFile(node: ChangeFileNode, query: string): boolean {
  return (
    node.path.toLowerCase().includes(query) ||
    Boolean(node.file.oldPath?.toLowerCase().includes(query))
  );
}

/** 按当前路径或重命名前路径筛选；目录自身命中时保留完整子树。 */
export function filterChangeTree(nodes: ChangeNode[], query: string): ChangeNode[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return nodes;

  const filtered: ChangeNode[] = [];

  for (const node of nodes) {
    if (node.kind === "file") {
      if (matchesFile(node, normalizedQuery)) filtered.push(node);
      continue;
    }

    if (node.path.toLowerCase().includes(normalizedQuery)) {
      filtered.push(node);
      continue;
    }

    const children = filterChangeTree(node.children, normalizedQuery);
    if (children.length > 0) filtered.push({ ...node, children });
  }

  return filtered;
}

/** 将树展开为可视行；被折叠目录自身保留，但其后代不再展开。 */
export function flattenChangeTree(
  nodes: ChangeNode[],
  collapsed: ReadonlySet<string>,
  depth = 0,
): Array<{ node: ChangeNode; depth: number }> {
  const rows: Array<{ node: ChangeNode; depth: number }> = [];

  for (const node of nodes) {
    rows.push({ node, depth });
    if (node.kind === "dir" && !collapsed.has(node.path)) {
      rows.push(...flattenChangeTree(node.children, collapsed, depth + 1));
    }
  }

  return rows;
}

/** 先序返回所有目录路径。 */
export function allDirPaths(nodes: ChangeNode[]): string[] {
  const paths: string[] = [];

  function visit(items: ChangeNode[]): void {
    for (const node of items) {
      if (node.kind !== "dir") continue;
      paths.push(node.path);
      visit(node.children);
    }
  }

  visit(nodes);
  return paths;
}

export function primaryFileStatus(file: GitFileChange): string {
  if (file.conflict) return "U";
  if (file.untracked) return "?";

  if (file.worktreeStatus && file.worktreeStatus !== " ") {
    return file.worktreeStatus;
  }
  if (file.indexStatus && file.indexStatus !== " ") {
    return file.indexStatus;
  }

  return file.status?.trim().charAt(0) || "M";
}

export function statusTone(
  status: string,
): "added" | "modified" | "deleted" | "renamed" | "conflict" | "untracked" {
  switch (status.trim().charAt(0).toUpperCase()) {
    case "A":
      return "added";
    case "?":
      return "untracked";
    case "D":
      return "deleted";
    case "R":
    case "C":
      return "renamed";
    case "U":
      return "conflict";
    default:
      return "modified";
  }
}

export function sumFileStats(files: GitFileChange[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;

  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }

  return { additions, deletions };
}

export function fileDirectory(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(0, separatorIndex) : "";
}

export function fileBaseName(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

export type ReviewFileFilter = "all" | "unreviewed" | "staged" | "unstaged";

/** 保留正在审查的文件，便于撤销已审标记和跳到下一项。 */
export function filterReviewFiles(
  files: GitFileChange[], filter: ReviewFileFilter, viewed: ReadonlySet<string>, selected: string | null
): GitFileChange[] {
  if (filter === "all") return files;
  return files.filter((file) => {
    if (filter === "unreviewed") return !viewed.has(file.path) || file.path === selected;
    if (filter === "staged") return file.staged;
    return file.unstaged || file.untracked;
  });
}
