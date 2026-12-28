import fs from "node:fs";
import path from "node:path";
import { parseMarkdownFrontmatter, stringValue } from "../plugin-scanner/frontmatter.js";

const maxBytes = 1024 * 1024;
const manifests = ["plugin.json", "dsh-plugin.json", "SKILL.md", "package.json"] as const;

/** A directory has one primary entry. A standalone skill is data, including
 * when the same directory contains a package.json for optional helper scripts. */
export function packageIdentity(load: (name: string) => Buffer | undefined, fallbackVersion = "0.0.0") {
  for (const manifest of manifests) {
    const raw = load(manifest);
    if (!raw) continue;
    if (raw.length > maxBytes) throw new Error("插件清单超过 1 MiB 限制");
    const skill = manifest === "SKILL.md";
    let parsed: Record<string, unknown>;
    if (skill) {
      const { data, complete } = parseMarkdownFrontmatter(raw.subarray(0, 64 * 1024).toString("utf8"));
      if (!complete || !stringValue(data.name) || !stringValue(data.description) || raw.includes(0)) {
        throw new Error("SKILL.md 需要完整的 YAML 头部、名称和描述");
      }
      parsed = data;
    } else {
      try {
        parsed = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""));
      } catch (cause) {
        throw new Error(`插件清单 ${manifest} 不是有效的 JSON`, { cause });
      }
    }
    const name = stringValue(parsed?.name) ?? stringValue(parsed?.id);
    if (!name) throw new Error(`插件清单 ${manifest} 缺少 name 或 id`);
    const declaredVersion = stringValue(parsed.version);
    return { manifest, packageName: stringValue(parsed.id) ?? name, name, declaredVersion,
      description: stringValue(parsed.description), version: declaredVersion ?? fallbackVersion };
  }
  throw new Error("插件缺少清单，请选择包含 plugin.json、dsh-plugin.json、SKILL.md 或 package.json 的目录");
}

export function directoryIdentity(directory: string) {
  return packageIdentity(name => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("插件清单必须是不超过 1 MiB 的普通文件");
    return fs.readFileSync(file);
  });
}
