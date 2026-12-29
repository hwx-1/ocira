export type GitTone = "added" | "modified" | "deleted" | "renamed" | "conflict" | "untracked";

export function gitTone(status: string): GitTone {
  const value = status.slice(0, 2);
  if (value.includes("?")) return "untracked";
  if (value.includes("!") || value.includes("U") || value === "DD" || value === "AA") return "conflict";
  if (value.includes("D")) return "deleted";
  if (value.includes("R") || value.includes("C")) return "renamed";
  if (value.includes("A")) return "added";
  return "modified";
}

/** porcelain 两位码 → 文件树右侧短标记；未跟踪统一显示 U。 */
export function gitStatusLabel(status: string) {
  return ({ untracked: "U", conflict: "!", deleted: "D", renamed: "R", added: "A", modified: "M" } as const)[gitTone(status)];
}
