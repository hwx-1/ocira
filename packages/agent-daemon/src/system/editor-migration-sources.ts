import { createHash } from "node:crypto";
import { constants, promises as fs, type Stats } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import {
  isEditorMigrationDeviceValue,
  type EditorMigrationSourceRequest, type EditorMigrationSourceResult,
  type EditorMigrationItemKind, type ProjectConversation, type ProjectConversationMessage
} from "@myagent/protocol-sdk";

/**
 * Read-only, local adapters. Only an explicit preview/apply request calls these.
 * Do not reuse the legacy session/plugin importers here: they can register live
 * chats, load provider credentials or install executable skills.
 */
export type EditorSourceRequest = EditorMigrationSourceRequest;
export interface EditorSourceItem {
  kind: EditorMigrationItemKind;
  title: string;
  profile?: string;
  key?: string;
  value?: string | number | boolean;
  projectPath?: string;
  text?: string;
  conversation?: ProjectConversation;
  unsupported?: string;
}
export interface EditorSourceScan extends EditorMigrationSourceResult {
  items: EditorSourceItem[];
  fingerprint: string;
}

const KiB = 1024, MiB = 1024 * KiB;
const LIMIT = { files: 600, bytes: 32 * MiB, workspace: 120, items: 320, rows: 5000, output: 4 * MiB };
const unsafe = "已跳过链接、非本地路径或不安全的文件。";
const limit = "部分来源超过扫描上限，已跳过。可选择单独的配置目录重试。";
const unsupported = "部分文件格式不兼容，已跳过。";
const sensitive = "已跳过疑似含密钥、令牌或登录凭据的内容。";
const nodeRequire = createRequire(import.meta.url);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const secret = /(?:\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+|eyJ[\w-]{8,}\.[\w-]{6,}\.[\w-]+)|(?:authorization|api[-_]?key|password|(?:access|refresh|auth)[-_]?token|client[-_]?secret|cookie|token)["']?\s*[:=]\s*["']?\S+|\bBearer\s+[\w.-]{6,}|-----BEGIN [\w ]*PRIVATE KEY-----|:\/\/[^/\s:@]+:[^/\s@]+@)/i;
const unsafeText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const validName = (name: string) => !!name && name.length <= 180 && !name.startsWith(".")
  && !/[\x00-\x1f/\\:]/.test(name) && !unsafeText.test(name) && !secret.test(name);

function rootOf(source: EditorSourceRequest["source"]) {
  const home = os.homedir();
  if (source === "codex") return process.env.CODEX_HOME || path.join(home, ".codex");
  const base = process.platform === "darwin" ? path.join(home, "Library", "Application Support")
    : process.platform === "win32" ? process.env.APPDATA || path.join(home, "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(base, source === "vscode" ? "Code" : "Cursor");
}

function localPath(input: unknown): string | undefined {
  if (typeof input !== "string" || !input || input.length > 2048 || secret.test(input)) return;
  let value = input;
  if (/^file:/i.test(value)) {
    if (!/^file:\/\/\//i.test(value)) return;
    try {
      const url = new URL(value);
      if (url.host || url.search || url.hash || url.username || url.password) return;
      value = fileURLToPath(url);
    } catch { return; }
  }
  if (!path.isAbsolute(value) || /^[\\/]{2}/.test(value) || unsafeText.test(value)
    || /[\t\r\n]/.test(value) || secret.test(value) || value.split(/[\\/]/).includes("..")) return;
  if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(":"))) return;
  const full = path.normalize(value);
  if (path.parse(full).root === full || /^\/(?:dev|sys|proc|etc|boot|usr|bin|sbin|run|net)(?:\/|$)/.test(full)) return;
  return full;
}

/** Strip JSONC comments and trailing commas outside strings only. Never eval. */
function parseJsonc(raw: string): unknown {
  const chars = raw.split("");
  let quoted = false, previous = -1;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') { quoted = false; previous = i; }
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === "/" && chars[i + 1] === "/") {
      while (i < chars.length && !/[\r\n]/.test(chars[i])) chars[i++] = " ";
      continue;
    }
    if (c === "/" && chars[i + 1] === "*") {
      chars[i] = chars[i + 1] = " "; i++;
      while (++i < chars.length && !(chars[i] === "*" && chars[i + 1] === "/")) chars[i] = " ";
      if (i >= chars.length) throw new Error(unsupported);
      chars[i] = chars[i + 1] = " "; i++;
      continue;
    }
    if (/\s/.test(c)) continue;
    if ((c === "}" || c === "]") && chars[previous] === ",") chars[previous] = " ";
    previous = i;
  }
  return JSON.parse(chars.join(""));
}

const commands = new Map([
  ["workbench.action.quickOpen", "editor.quickOpen"],
  ["workbench.action.openSettings", "app.settings"],
  ["workbench.action.toggleSidebarVisibility", "editor.toggleTree"],
  ["workbench.action.terminal.new", "workspace.newTerminal"]
]);

function binding(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 45 || /\s/.test(value)) return;
  const parts = value.toLowerCase().split("+");
  const key = parts.pop();
  if (!key || !/^(?:[a-z0-9,.;/'=\[\]\\-]|f(?:[1-9]|1\d|2[0-4])|space|enter|backspace|delete|home|end|pageup|pagedown|left|right|up|down)$/.test(key)) return;
  const mods = new Set<string>();
  for (const part of parts) {
    const mod = part === "cmd" || part === "meta" ? "Mod"
      : part === "ctrl" ? (process.platform === "darwin" ? "Control" : "Mod")
      : part === "alt" ? "Alt" : part === "shift" ? "Shift" : "";
    if (!mod || mods.has(mod)) return;
    mods.add(mod);
  }
  if (![...mods].some(m => m !== "Shift") && !/^f\d+$/.test(key)) return;
  const normalized = /^(left|right|up|down)$/.test(key) ? "Arrow" + key[0].toUpperCase() + key.slice(1)
    : key.length === 1 || /^f\d+$/.test(key) ? key.toUpperCase()
      : key === "pageup" ? "PageUp" : key === "pagedown" ? "PageDown" : key[0].toUpperCase() + key.slice(1);
  return [...["Mod", "Control", "Alt", "Shift"].filter(mod => mods.has(mod)), normalized].join("+");
}

const time = (value: unknown) => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : 0;
  return Number.isSafeInteger(n) && n >= 0 && n <= 8_640_000_000_000_000 ? n : 0;
};

function message(role: unknown, raw: unknown, at: unknown): ProjectConversationMessage | undefined {
  if (role !== "user" && role !== "assistant") return;
  const text = (typeof raw === "string" ? raw : Array.isArray(raw) ? raw.flatMap(part =>
    isRecord(part) && typeof part.text === "string" && ["input_text", "output_text", "text"].includes(typeof part.type === "string" ? part.type : "")
      ? [part.text] : []).join("\n") : "").trim();
  if (!text || /^(?:<environment_context>|<permissions instructions>|<collaboration_mode>|<INSTRUCTIONS>|# AGENTS\.md|<turn_aborted>)/i.test(text)) return;
  return { role, text, createdAt: time(at) };
}

class SourceReader {
  private readonly hash = createHash("sha256");
  private readonly warnings = new Set<string>();
  private readonly items: EditorSourceItem[] = [];
  private readonly projects = new Set<string>();
  private readonly known = new Set<string>();
  private bytes = 0;
  private output = 0;
  private files = 0;
  private rows = 0;
  private checks = 0;
  private denied = false;
  private failed = false;

  constructor(private readonly req: EditorSourceRequest) {}

  private add(item: EditorSourceItem) {
    const raw = JSON.stringify(item);
    const id = createHash("sha256").update(raw).digest("hex");
    if (this.known.has(id)) return;
    if (this.items.length >= LIMIT.items || this.output + Buffer.byteLength(raw) > LIMIT.output) {
      this.warnings.add(limit); return;
    }
    this.output += Buffer.byteLength(raw);
    this.items.push(item);
    this.known.add(id);
  }

  private error(error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return;
    if (code === "EACCES" || code === "EPERM") {
      this.denied = true;
      this.warnings.add("无权限读取部分来源。请检查所选目录的访问权限。");
    } else if (code === "ELOOP" || code === "ENOTDIR") this.warnings.add(unsafe);
    else {
      this.failed = true;
      this.warnings.add("无法读取部分来源，请关闭原编辑器后重试。");
    }
  }

  /** Reject links at every path component, including custom roots and linked parents.
   * No project/URI gets treated as a relative path against the daemon's cwd. */
  private async stat(file: string, folder: boolean): Promise<Stats | undefined> {
    if (++this.checks > 2500) { this.warnings.add(limit); return; }
    if (!localPath(file)) { this.warnings.add(unsafe); return; }
    const root = path.parse(file).root;
    const parts = file.slice(root.length).split(path.sep).filter(Boolean);
    if (parts.length > 60) { this.warnings.add(limit); return; }
    try {
      let current = root;
      for (const [index, part] of parts.entries()) {
        current = path.join(current, part);
        const stat = await fs.lstat(current);
        const dir = folder || index !== parts.length - 1;
        if (stat.isSymbolicLink() || (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
          this.warnings.add(unsafe); return;
        }
        if (index === parts.length - 1) return stat;
      }
    } catch (error) { this.error(error); }
  }

  private async list(dir: string, cap: number, folders: boolean): Promise<string[]> {
    if (!await this.stat(dir, true)) return [];
    const out: string[] = [];
    try {
      const entries = await fs.opendir(dir);
      let visited = 0;
      for await (const entry of entries) {
        if (++visited > 1000 || out.length >= cap) { this.warnings.add(limit); break; }
        if (entry.isSymbolicLink()) { this.warnings.add(unsafe); continue; }
        if ((folders ? entry.isDirectory() : entry.isFile()) && validName(entry.name)) out.push(entry.name);
      }
    } catch (error) { this.error(error); }
    return out.sort();
  }

  /** Bounded read from the checked descriptor. No stat-then-readFile, no raw errors. */
  private async bytesOf(file: string, max: number, budget = LIMIT.bytes): Promise<Buffer | undefined> {
    if (++this.files > LIMIT.files) { this.warnings.add(limit); return; }
    const before = await this.stat(file, false);
    if (!before) return;
    if (before.size > max || this.bytes + before.size > budget) { this.warnings.add(limit); return; }
    this.bytes += before.size;
    try {
      const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size || stat.nlink !== 1) {
          this.warnings.add(unsafe); return;
        }
        const bytes = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== stat.size) { this.warnings.add(unsupported); return; }
        if ((await handle.stat()).mtimeMs !== stat.mtimeMs) { this.warnings.add(unsupported); return; }
        const content = bytes.subarray(0, offset);
        this.hash.update(JSON.stringify([file, offset])).update(content);
        return content;
      } finally { await handle.close(); }
    } catch (error) { this.error(error); }
  }

  private async read(file: string, max = MiB): Promise<string | undefined> {
    const content = await this.bytesOf(file, max);
    if (!content) return;
    const text = content.toString("utf8").replace(/^\uFEFF/, "");
    if (text.includes("\0") || text.includes("\uFFFD")) { this.warnings.add(unsupported); return; }
    return text;
  }

  private async json(file: string): Promise<unknown> {
    const raw = await this.read(file);
    if (raw === undefined) return;
    try { return parseJsonc(raw); }
    catch { this.warnings.add(unsupported); }
  }

  private async project(input: unknown, show = this.req.projects !== false) {
    const dir = localPath(input);
    if (!dir || dir === os.homedir() || dir.split(path.sep).some(p => p.startsWith(".")) || !validName(path.basename(dir))) return;
    if (this.projects.has(dir)) return dir;
    if (path.dirname(dir) === path.parse(dir).root) return;
    if (this.projects.size >= LIMIT.workspace) { this.warnings.add(limit); return; }
    if (!await this.stat(dir, true)) return;
    let canonical: string;
    try { canonical = await fs.realpath(dir); }
    catch (error) { this.error(error); return; }
    if (path.relative(dir, canonical)) { this.warnings.add(unsafe); return; }
    if (!this.projects.has(canonical)) {
      this.projects.add(canonical);
      if (show) this.add({ kind: "project", title: path.basename(canonical), projectPath: canonical });
    }
    return canonical;
  }

  private async profile(dir: string, profile: string) {
    const settings = await this.json(path.join(dir, "settings.json"));
    if (settings !== undefined && !isRecord(settings)) this.warnings.add(unsupported);
    if (isRecord(settings)) {
      const map = (name: string, key: string, value: unknown = settings[name]) => {
        if (!Object.hasOwn(settings, name)) return;
        if (typeof value === "string" && secret.test(value)) { this.warnings.add(sensitive); return; }
        const valid = value !== null && value !== "" && isEditorMigrationDeviceValue(key, value);
        this.add({ kind: "preference", profile, key, title: name,
          ...(valid ? { value } : { unsupported: "设置值与 Ocira 不兼容" }) });
      };
      map("editor.fontSize", "codeFontSize");
      map("editor.fontFamily", "codeFontFamily");
      map("workbench.panel.defaultLocation", "terminalPosition");
      const theme = settings["workbench.colorTheme"];
      const match = typeof theme === "string" && theme.length <= 128 && /\b(dark|light)\b/i.exec(theme);
      map("workbench.colorTheme", "theme", match ? match[1].toLowerCase() : null);
    }
    const keys = await this.json(path.join(dir, "keybindings.json"));
    if (keys === undefined) return;
    if (!Array.isArray(keys)) { this.warnings.add(unsupported); return; }
    if (keys.length > 500) this.warnings.add(limit);
    for (const row of keys.slice(0, 500)) {
      const id = isRecord(row) && typeof row.command === "string" ? commands.get(row.command) : undefined;
      if (!id || !isRecord(row)) {
        this.warnings.add("已跳过没有对应操作的快捷键。"); continue;
      }
      const key = "shortcut:" + id;
      const value = row.when === undefined && row.args === undefined && binding(row.key);
      this.add({ kind: "shortcut", title: String(row.command), profile, key,
        ...(value && isEditorMigrationDeviceValue(key, value) ? { value } : { unsupported: "不支持条件、带参数或多段快捷键" }) });
    }
  }

  private async workspaces(user: string) {
    const storage = path.join(user, "workspaceStorage");
    for (const id of await this.list(storage, LIMIT.workspace, true)) {
      const ref = await this.json(path.join(storage, id, "workspace.json"));
      if (ref === undefined) continue;
      if (!isRecord(ref)) { this.warnings.add(unsupported); continue; }
      if (ref.folder) {
        if (!await this.project(ref.folder)) this.warnings.add("部分工作区不是可用的本机目录，已跳过。");
      } else {
        const file = localPath(ref.workspace);
        if (!file?.endsWith(".code-workspace")) { this.warnings.add(unsupported); continue; }
        const data = await this.json(file);
        if (!isRecord(data) || !Array.isArray(data.folders)) { this.warnings.add(unsupported); continue; }
        for (const folder of data.folders.slice(0, LIMIT.workspace)) {
          if (!isRecord(folder) || typeof folder.path !== "string" || !folder.path || /^[\\/]{2}/.test(folder.path)) continue;
          if (!await this.project(path.resolve(path.dirname(file), folder.path))) this.warnings.add("部分工作区不是可用的本机目录，已跳过。");
        }
      }
    }
  }

  private async code(root: string) {
    const single = path.basename(path.dirname(root)) === "profiles";
    const user = single || path.basename(root).toLowerCase() === "user"
      || (this.req.root && !await this.stat(path.join(root, "User"), true)) ? root : path.join(root, "User");
    if (this.req.preferences !== false) {
      await this.profile(user, single && validName(path.basename(user)) ? path.basename(user) : "Default");
      if (!single) {
        const profiles = path.join(user, "profiles");
        for (const id of await this.list(profiles, 24, true)) await this.profile(path.join(profiles, id), id);
      }
    }
    if (single) return;
    const cursor = this.req.source === "cursor";
    if (this.req.projects !== false || (cursor && this.req.rules)) await this.workspaces(user);
    if (cursor && this.req.rules) {
      if (!this.req.root) await this.rules(path.join(os.homedir(), ".cursor"));
      for (const project of this.projects) await this.rules(path.join(project, ".cursor"), project);
    }
    if (cursor && this.req.history) await this.cursor(path.join(user, "globalStorage", "state.vscdb"));
  }

  private async review(file: string, title: string, kind: "rule" | "skill", projectPath?: string) {
    const text = await this.read(file, 128 * KiB);
    if (!text?.trim()) return;
    if (secret.test(text) || unsafeText.test(text)) { this.warnings.add(sensitive); return; }
    this.add({ kind, title, text, projectPath });
  }

  private async rules(base: string, projectPath?: string) {
    const skills = path.join(base, "skills");
    for (const id of await this.list(skills, 50, true)) {
      await this.review(path.join(skills, id, "SKILL.md"), id + " / SKILL.md", "skill", projectPath);
    }
    if (this.req.source === "cursor") {
      const rules = path.join(base, "rules");
      for (const id of await this.list(rules, 50, false)) {
        if (/\.(?:mdc|md)$/i.test(id)) await this.review(path.join(rules, id), id, "rule", projectPath);
      }
      if (projectPath) await this.review(path.join(projectPath, ".cursorrules"), ".cursorrules", "rule", projectPath);
    } else {
      await this.review(path.join(projectPath ?? base, "AGENTS.md"), "AGENTS.md", "rule", projectPath);
    }
  }

  private async history(cwd: unknown, messages: ProjectConversationMessage[], archived = false) {
    if (!messages.length) return;
    if (this.rows + messages.length > LIMIT.rows || messages.some(m => Buffer.byteLength(m.text) > 256 * KiB)) {
      this.warnings.add(limit); return;
    }
    if (messages.some(m => secret.test(m.text) || unsafeText.test(m.text))) { this.warnings.add(sensitive); return; }
    const projectPath = await this.project(cwd) ?? await this.project(this.req.historyProjectPath);
    if (!projectPath) { this.warnings.add("部分历史缺少有效项目，请为未归属记录指定本机项目目录。"); return; }
    const createdAt = messages.find(m => m.createdAt)?.createdAt ?? 0;
    const updatedAt = Math.max(...messages.map(m => m.createdAt));
    const title = messages.find(m => m.role === "user")?.text.replace(/\s+/g, " ").slice(0, 72)
      || (this.req.source === "cursor" ? "Cursor" : "Codex");
    this.add({ kind: "history", projectPath, title,
      conversation: { kind: "chat", title, createdAt, updatedAt, archived, messages } });
    this.rows += messages.length;
  }

  private async session(file: string, archived: boolean) {
    const raw = await this.read(file, 8 * MiB);
    if (!raw) return;
    const responses: ProjectConversationMessage[] = [], events: ProjectConversationMessage[] = [];
    let cwd: unknown, meta = false, lines = 0;
    try {
      for (const line of raw.split("\n", 50_001)) {
        if (++lines > 50_000 || responses.length > LIMIT.rows || events.length > LIMIT.rows) {
          this.warnings.add(limit); return;
        }
        if (!line.trim()) continue;
        const row: unknown = JSON.parse(line);
        if (!isRecord(row) || !isRecord(row.payload)) continue;
        const data = row.payload;
        if (data.isHidden || data.hidden || data.phase === "analysis" || data.channel === "analysis") continue;
        if (row.type === "session_meta") {
          if (meta && cwd !== data.cwd) { this.warnings.add(unsupported); return; }
          cwd = data.cwd; meta = true;
        } else if (row.type === "response_item" && data.type === "message") {
          const item = message(data.role, data.content, row.timestamp);
          if (item) responses.push(item);
        } else if (row.type === "event_msg") {
          const role = data.type === "user_message" ? "user" : data.type === "agent_message" ? "assistant" : undefined;
          const item = message(role, data.message, row.timestamp);
          if (item) events.push(item);
        }
      }
    } catch { this.warnings.add(unsupported); return; }
    // Newer rollouts mirror the same messages as event_msg and response_item.
    // Prefer a single complete representation, never interleave two copies.
    const messages = responses.length >= events.length ? responses : events;
    if (!messages.length) { this.warnings.add(unsupported); return; }
    await this.history(cwd, messages, archived);
  }

  private async sessions(dir: string, archived: boolean, depth = 0) {
    if (this.files >= LIMIT.files || this.output >= LIMIT.output || this.bytes >= LIMIT.bytes) {
      this.warnings.add(limit); return;
    }
    // Only known date-sharded session layouts. Never recurse outside the source.
    const files = await this.list(dir, 100, false);
    for (const name of files.reverse()) {
      if (/^rollout-[\w.-]+\.jsonl$/i.test(name)) await this.session(path.join(dir, name), archived);
    }
    if (depth >= 3) return;
    for (const name of (await this.list(dir, 40, true)).reverse()) {
      if ((depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(name)) await this.sessions(path.join(dir, name), archived, depth + 1);
    }
  }

  private async codex(root: string) {
    const prefs = this.req.preferences !== false;
    const projects = this.req.projects !== false || this.req.rules;
    const config = prefs || projects ? await this.read(path.join(root, "config.toml")) : undefined;
    // Intentionally small TOML subset: only exact top-level string preferences
    // and quoted project table keys. Do not interpret auth, env or approval tables.
    if (config) {
      let top = true, lineCount = 0;
      if (config.includes('"""') || config.includes("'''")) this.warnings.add("不支持含多行字符串的 Codex 配置，已跳过配置文件。");
      else for (const line of config.split(/\r?\n/, 50_001)) {
        if (++lineCount > 50_000 || line.length > 8192) { this.warnings.add(limit); continue; }
        const trimmed = line.trim();
        if (trimmed.startsWith("[")) top = false;
        if (projects) {
          const project = /^\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]\s*(?:#.*)?$/.exec(trimmed);
          if (project) {
            let dir: string;
            try { dir = project[2] ?? JSON.parse('"' + project[1] + '"'); }
            catch { this.warnings.add(unsupported); continue; }
            if (!await this.project(dir)) this.warnings.add("部分 Codex 项目路径不可用，已跳过。");
          }
        }
        if (top && prefs) {
          const pair = /^(model|model_reasoning_effort)\s*=\s*(["'])([a-zA-Z0-9][\w./:-]{0,127})\2\s*(?:#.*)?$/.exec(trimmed);
          if (!pair) {
            if (/^(?:model|model_reasoning_effort)\s*=/.test(trimmed)) this.warnings.add(unsupported);
            continue;
          }
          if (secret.test(pair[3])) { this.warnings.add(sensitive); continue; }
          if (pair[1] === "model_reasoning_effort" && !/^(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(pair[3])) {
            this.warnings.add(unsupported); continue;
          }
          this.add({ kind: "preference", title: pair[1], key: pair[1] === "model" ? "model" : "reasoningEffort", value: pair[3] });
        }
      }
    }
    if (this.req.rules) {
      await this.rules(root);
      for (const project of this.projects) await this.rules(path.join(project, ".agents"), project);
    }
    if (this.req.history) {
      await this.sessions(path.join(root, "sessions"), false);
      await this.sessions(path.join(root, "archived_sessions"), true);
    }
  }

  private async cursor(file: string) {
    if (!await this.stat(file, false)) return;
    // An active journal could mean that the main database alone is incomplete.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        await fs.lstat(file + suffix);
        this.warnings.add("Cursor 历史数据库正在使用，请退出 Cursor 后重新扫描。"); return;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { this.error(error); return; } }
    }
    // Never ask SQLite to reopen the source path: deserializing checked bytes in
    // memory avoids a path race or creating WAL/SHM sidecars on the source.
    const raw = await this.bytesOf(file, 64 * MiB, LIMIT.bytes + 64 * MiB);
    if (!raw) return;
    this.bytes -= raw.length; // independent budget for returned SQL rows
    if (raw.toString("ascii", 0, 16) !== "SQLite format 3\0" || raw[18] !== 1 || raw[19] !== 1) {
      this.warnings.add("仅支持已关闭且非 WAL 格式的 Cursor 会话数据库。"); return;
    }
    let db: Database.Database | undefined;
    try {
      const Driver = process.versions.bun ? nodeRequire("bun:sqlite").Database : nodeRequire("better-sqlite3");
      const sql: Database.Database = db = new Driver(raw, { readonly: true });
      sql.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA busy_timeout = 100;");
      const tables = sql.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name IN ('composerHeaders','cursorDiskKV')").all() as {sql:string}[];
      if (tables.length !== 2 || !tables.every(row => /^CREATE TABLE /i.test(row.sql))) {
        this.warnings.add("Cursor 历史版本不兼容，未找到支持的会话表。"); return;
      }
      const headers = sql.prepare(
        "SELECT composerId, isArchived, CASE WHEN length(CAST(value AS BLOB)) <= 65536 THEN value END AS value " +
        "FROM composerHeaders WHERE length(composerId) <= 128 AND composerId <> 'empty-state-draft' ORDER BY lastUpdatedAt DESC, composerId LIMIT 61"
      ).all() as { composerId: string; isArchived: number; value?: string | Uint8Array }[];
      const bubbles = sql.prepare<[string], { value?: string | Uint8Array }>(
        "SELECT CASE WHEN length(CAST(value AS BLOB)) <= 262144 THEN value END AS value " +
        "FROM cursorDiskKV WHERE key GLOB ? ORDER BY key LIMIT 501"
      );
      if (headers.length > 60) this.warnings.add(limit);
      for (const head of headers.slice(0, 60)) {
        if (typeof head.composerId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(head.composerId)) continue;
        const messages: ProjectConversationMessage[] = [];
        try {
          const parse = (value?: string | Uint8Array) => {
            if (!value) throw new Error(unsupported);
            this.bytes += Buffer.byteLength(value);
            if (this.bytes > LIMIT.bytes) throw new Error(limit);
            return JSON.parse(typeof value === "string" ? value : Buffer.from(value).toString("utf8")) as unknown;
          };
          const header = head.value ? parse(head.value) : {};
          if (!isRecord(header)) throw new Error(unsupported);
          let index = 0;
          for (const row of bubbles.iterate("bubbleId:" + head.composerId + ":*")) {
            if (++index > 500) throw new Error(limit);
            const data = parse(row.value);
            if (!isRecord(data) || data.isHidden || data.isToolResult || data.toolFormerData || data.isThinking) continue;
            const item = message(data.type === 1 ? "user" : data.type === 2 ? "assistant" : undefined, data.text, data.createdAt);
            if (item) messages.push(item);
          }
          messages.sort((a, b) => a.createdAt - b.createdAt);
          await this.history(header.projectPath ?? header.workspacePath ?? header.workspaceUri, messages, Boolean(head.isArchived));
        } catch {
          this.warnings.add(this.bytes > LIMIT.bytes ? limit : unsupported);
          if (this.bytes > LIMIT.bytes) break;
        }
      }
    } catch { this.warnings.add("Cursor 历史表不兼容或数据库繁忙，请关闭编辑器后重试。"); }
    finally { db?.close(); }
  }

  async scan(): Promise<EditorSourceScan> {
    const { source } = this.req;
    const root = localPath(this.req.root || rootOf(source));
    this.hash.update(JSON.stringify([this.req, root]));
    let found = false;
    try {
      if (!root || root === os.homedir()) this.warnings.add(unsafe);
      else if (await this.stat(root, true)) {
        found = true;
        if (source === "codex") await this.codex(root);
        else await this.code(root);
      }
    } catch (error) { this.error(error); }
    const items = this.items;
    const status = items.length ? "ok" : this.denied ? "denied" : this.failed ? "error"
      : this.warnings.size ? "unsupported" : found ? "empty" : "missing";
    const warnings = [...this.warnings];
    const fingerprint = this.hash.update(JSON.stringify([status, warnings, items])).digest("hex");
    return { source, status, warnings, items, fingerprint };
  }
}

export async function scanEditorSources(sources: EditorSourceRequest[]): Promise<EditorSourceScan[]> {
  const scans: EditorSourceScan[] = [];
  for (const req of sources) scans.push(await new SourceReader(req).scan());
  return scans;
}
