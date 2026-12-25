import fs from "node:fs";
import path from "node:path";

export function describeProjectWorkspace(projectPath?: string): string {
  if (!projectPath || !fs.existsSync(projectPath)) return "";
  try {
    const topEntries = fs
      .readdirSync(projectPath, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "dist" && e.name !== "build")
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .slice(0, 24);
    const subModules: string[] = [];
    for (const dirName of ["apps", "packages"]) {
      const full = path.join(projectPath, dirName);
      if (!fs.existsSync(full)) continue;
      try {
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          if (subModules.length >= 24) break;
          if (sub.isDirectory() && !sub.name.startsWith(".")) {
            subModules.push(`${dirName}/${sub.name}`);
          }
        }
      } catch {
        // 忽略不可读子目录
      }
    }
    const pkgPath = path.join(projectPath, "package.json");
    let pkgHint = "";
    if (fs.existsSync(pkgPath)) {
      try {
        if (!fs.lstatSync(pkgPath).isFile() || fs.statSync(pkgPath).size > 1024 * 1024) throw new Error("Skip package metadata");
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: string; packageManager?: string; scripts?: Record<string, string> };
        const scriptNames = Object.keys(pkg.scripts ?? {}).slice(0, 8).join(", ");
        pkgHint = [pkg.name ? `项目名：${pkg.name}` : "", pkg.packageManager ? `包管理：${pkg.packageManager}` : "", scriptNames ? `脚本：${scriptNames}` : ""]
          .filter(Boolean)
          .join(" · ").slice(0, 480);
      } catch {
        // 忽略解析异常
      }
    }
    const lines = [
      `【当前项目工作区概览】`,
      `- 工作区路径：${projectPath}`,
      pkgHint ? `- 项目信息：${pkgHint}` : "",
      topEntries.length ? `- 顶层目录/文件：${topEntries.join(", ")}` : "",
      subModules.length ? `- Monorepo 模块：${subModules.join(", ")}` : ""
    ].filter(Boolean);
    return lines.join("\n");
  } catch {
    return "";
  }
}
