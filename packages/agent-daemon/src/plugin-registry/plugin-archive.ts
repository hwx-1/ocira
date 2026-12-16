import AdmZip from "adm-zip";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isLexicalPathWithinRoot } from "@myagent/protocol-sdk/plugin-kernel";

const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 10_000;

function checkedName(entry: AdmZip.IZipEntry): string {
  const kind = entry.attr >>> 28;
  if (kind === 0o12) throw new Error("插件 ZIP 不支持符号链接，请移除链接后重新打包");
  if (kind && kind !== (entry.isDirectory ? 4 : 8)) throw new Error("zip 包含不支持的文件类型");
  const raw = entry.entryName.replaceAll("\\", "/");
  const parts = raw.split("/").filter(part => part !== "" && part !== ".");
  if (!parts.length || raw.startsWith("/") || parts.some(part =>
    part === ".." || /[\x00-\x1f<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
  )) throw new Error("zip 包含不安全路径");
  return parts.join("/");
}

/** Both plugin formats extract only regular files, never restoring archive permissions or executing an entry. */
export function unpackPluginZip(zipPath: string, parent = os.tmpdir()) {
  const stat = fs.statSync(zipPath);
  if (!stat.isFile() || !zipPath.toLowerCase().endsWith(".zip")) throw new Error("仅支持已存在的 .zip 文件");
  if (stat.size > MAX_ZIP_BYTES) throw new Error("插件 ZIP 超过 50 MiB 限制");
  const zip = new AdmZip(fs.readFileSync(zipPath));
  if (zip.getEntryCount() > MAX_ENTRIES) throw new Error("插件 ZIP 超过 10000 项限制");
  const seen = new Set<string>();
  let total = 0;
  const checked = zip.getEntries().map(entry => {
    const relative = checkedName(entry);
    const key = relative.normalize("NFC").toLowerCase();
    if (seen.has(key)) throw new Error("zip 包含重复路径");
    seen.add(key);
    if (entry.header.encrypted) throw new Error("不支持加密插件 ZIP");
    const size = entry.header.size;
    if (!Number.isSafeInteger(size) || size < 0 || (total += size) > MAX_EXPANDED_BYTES) {
      throw new Error("插件 ZIP 解压后超过 200 MiB 限制");
    }
    return { entry, relative, size };
  });

  const temporary = fs.mkdtempSync(path.join(parent, ".ocira-plugin-"));
  const cleanup = () => fs.rmSync(temporary, { recursive: true, force: true });
  try {
    const root = fs.realpathSync(temporary);
    for (const { entry, relative, size } of checked) {
      const file = path.resolve(root, relative);
      if (!isLexicalPathWithinRoot(root, file)) throw new Error("zip 包含不安全路径");
      const folder = entry.isDirectory ? file : path.dirname(file);
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!isLexicalPathWithinRoot(root, fs.realpathSync(folder))) throw new Error("zip 解压目录越界");
      if (entry.isDirectory) continue;
      const data = entry.getData();
      if (data.length !== size) throw new Error("插件 ZIP 条目长度不符");
      fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    }
    const names = fs.readdirSync(root).filter(name => !name.startsWith(".") && name !== "__MACOSX");
    const single = names.length === 1 ? path.join(root, names[0]) : undefined;
    return { root: single && fs.lstatSync(single).isDirectory() ? single : root, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
