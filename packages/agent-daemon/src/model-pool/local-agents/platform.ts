import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const HOME = os.homedir();

export const IS_MAC = process.platform === "darwin";

export const IS_WIN = process.platform === "win32";

export function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (IS_WIN) return /\.(exe|cmd|bat|ps1)$/i.test(p) || !path.extname(p);
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function appSupport(...segments: string[]): string {
  if (IS_MAC) return path.join(HOME, "Library", "Application Support", ...segments);
  if (IS_WIN) return path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), ...segments);
  return path.join(HOME, ".config", ...segments);
}

export function macAppPaths(...appNames: string[]): string[] {
  if (!IS_MAC) return [];
  const res: string[] = [];
  for (const name of appNames) {
    res.push(path.join("/Applications", name));
    res.push(path.join(HOME, "Applications", name));
  }
  return res;
}

export function winLocalAppPaths(...relPaths: string[]): string[] {
  if (!IS_WIN) return [];
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const res: string[] = [];
  for (const rel of relPaths) {
    res.push(path.join(localAppData, rel));
    res.push(path.join(programFiles, rel));
  }
  return res;
}

// 桌面应用和第三方托管的 Codex 可能共用 ~/.codex，但账号可用的模型列表不同。
export const desktopCodexPaths = [
  ...macAppPaths("ChatGPT.app").map((app) =>
    path.join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")),
  ...macAppPaths("Codex.app").map((app) => path.join(app, "Contents/Resources/codex"))
];

export const orcaCodexRoot = appSupport("orca", "agent-runtimes", "codex");

/** 兼容旧扫描器自动导入的 Orca 运行时。用户手动配置的其它路径保持不变。 */
export function resolveImportedCodexPath(saved: string): string {
  const relative = path.relative(orcaCodexRoot, saved);
  if (!/^\d[^/\\]*[/\\]bin[/\\]codex$/.test(relative)) return saved;
  return desktopCodexPaths.find(isExecutableFile) ?? saved;
}
