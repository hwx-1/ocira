import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MainstreamMcpEntry } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import {
  getMcpAuthStatus,
  mcpAuthKey,
  readMcpConfigValues,
  saveMcpAccount,
  saveMcpStaticCredentials
} from "./oauth-store.js";
import { readExternalEditorCredentialsForPreset } from "./registry-client.js";

export type LocalAutoAuthSourceKind =
  | "vault"
  | "gh-cli"
  | "git-credential"
  | "env"
  | "dotenv"
  | "external-editor"
  | "workspace-default";

export interface LocalAutoAuthPatch {
  bearerToken?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  config?: Record<string, string>;
  account?: { id: string; label: string; identity?: string; bearerToken: string };
}

export interface LocalAutoAuthResult {
  resolved: boolean;
  source?: LocalAutoAuthSourceKind;
  label?: string;
  accountLabel?: string;
  configResolved?: boolean;
  /** Populated when `dryRun: true` so the caller can commit directly to the final server authKey. */
  pendingPatch?: LocalAutoAuthPatch;
}

export function commitLocalAutoAuthPatch(authKey: string, patch?: LocalAutoAuthPatch): void {
  if (!patch) return;
  if (patch.account) {
    saveMcpAccount(authKey, {
      id: patch.account.id,
      label: patch.account.label,
      identity: patch.account.identity,
      bearerToken: patch.account.bearerToken,
      activate: true
    });
  }
  const hasStatic =
    Boolean(patch.bearerToken) ||
    Boolean(patch.headers && Object.keys(patch.headers).length) ||
    Boolean(patch.env && Object.keys(patch.env).length) ||
    Boolean(patch.config && Object.keys(patch.config).length);
  if (hasStatic) {
    saveMcpStaticCredentials(authKey, {
      ...(patch.bearerToken ? { bearerToken: patch.bearerToken } : {}),
      ...(patch.headers && Object.keys(patch.headers).length ? { headers: patch.headers } : {}),
      ...(patch.env && Object.keys(patch.env).length ? { env: patch.env } : {}),
      ...(patch.config && Object.keys(patch.config).length ? { config: patch.config } : {})
    });
  }
}

export interface AutoAuthDeps {
  readGhCliToken: () => Promise<{ token: string; username?: string } | null>;
  readGitHubKeychainToken: () => Promise<{ token: string; username?: string } | null>;
  readEnv: () => Record<string, string | undefined>;
  readDotEnv: (projectPaths: readonly string[]) => Record<string, string>;
  readExternalEditor: typeof readExternalEditorCredentialsForPreset;
  homeDir: () => string;
  myagentHomeDir: () => string;
}

const MAX_DOTENV_BYTES = 64 * 1024;
const DOTENV_FILENAMES = [".env.local", ".env.development.local", ".env.development", ".env"];

function isPlaceholderSecret(value: string): boolean {
  const v = value.trim();
  if (!v || v.length < 4) return true;
  if (/^\$\{.+\}$|^<.+>$|^YOUR_|^REPLACE_|^INSERT_|^TODO/i.test(v)) return true;
  return /^(xxx+|placeholder|changeme|example|test-token)$/i.test(v);
}

/** Execute `gh auth token` non-interactively (never prompts, bounded timeout). */
export function defaultReadGhCliToken(): Promise<{ token: string; username?: string } | null> {
  return new Promise((resolve) => {
    const child = execFile(
      "gh",
      ["auth", "token"],
      {
        timeout: 2500,
        maxBuffer: 16 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" }
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const token = String(stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
        if (!token || isPlaceholderSecret(token)) {
          resolve(null);
          return;
        }
        resolve({ token, username: "gh CLI" });
      }
    );
    child.stdin?.end();
  });
}

/**
 * Query the OS Git credential helper (`osxkeychain`, Windows Credential Manager,
 * Linux libsecret) for `https://github.com` with `GIT_TERMINAL_PROMPT=0` so it
 * NEVER blocks on interactive input.
 */
export function defaultReadGitHubKeychainToken(): Promise<{ token: string; username?: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: { token: string; username?: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn("git", ["credential", "fill"], {
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          SSH_ASKPASS: ""
        }
      });
    } catch {
      finish(null);
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      finish(null);
    }, 2500);
    timer.unref();

    let out = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (out.length < 16 * 1024) out += chunk;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      let username: string | undefined;
      let password: string | undefined;
      for (const line of out.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const k = line.slice(0, eq).trim();
        const v = line.slice(eq + 1).trim();
        if (k === "username" && v) username = v;
        if (k === "password" && v) password = v;
      }
      if (!password || isPlaceholderSecret(password)) {
        finish(null);
        return;
      }
      finish({ token: password, ...(username ? { username } : {}) });
    });

    try {
      child.stdin?.write("protocol=https\nhost=github.com\n\n");
      child.stdin?.end();
    } catch {
      finish(null);
    }
  });
}

export function parseDotEnvText(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(" #");
      if (commentIdx !== -1) val = val.slice(0, commentIdx).trim();
    }
    if (val && !isPlaceholderSecret(val)) {
      result[key] = val;
    }
  }
  return result;
}

export function defaultReadDotEnv(projectPaths: readonly string[]): Record<string, string> {
  const merged: Record<string, string> = {};
  const seen = new Set<string>();
  for (const dir of projectPaths) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    for (const fileName of DOTENV_FILENAMES) {
      const filePath = path.join(resolvedDir, fileName);
      try {
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.size > MAX_DOTENV_BYTES) continue;
        const parsed = parseDotEnvText(fs.readFileSync(filePath, "utf8"));
        for (const [k, v] of Object.entries(parsed)) {
          if (!(k in merged)) merged[k] = v;
        }
      } catch {
        continue;
      }
    }
  }
  return merged;
}

const defaultDeps: AutoAuthDeps = {
  readGhCliToken: defaultReadGhCliToken,
  readGitHubKeychainToken: defaultReadGitHubKeychainToken,
  readEnv: () => process.env,
  readDotEnv: defaultReadDotEnv,
  readExternalEditor: readExternalEditorCredentialsForPreset,
  homeDir: () => os.homedir(),
  myagentHomeDir: () => daemonConfig.homeDir
};

function findFirstEnvValue(
  source: Record<string, string | undefined>,
  keys: readonly string[]
): { key: string; value: string } | null {
  for (const key of keys) {
    const val = source[key]?.trim();
    if (val && !isPlaceholderSecret(val)) return { key, value: val };
  }
  return null;
}

function resolveEnvFieldMap(
  preset: MainstreamMcpEntry,
  envMap: Record<string, string | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  const fields = preset.envFields ?? [];
  for (const field of fields) {
    // Direct key first, then well-known aliases (e.g. FEISHU_APP_ID -> APP_ID, DATABASE_URL -> POSTGRES_URL).
    const candidates = [field.key];
    if (field.key === "APP_ID") candidates.push("FEISHU_APP_ID", "LARK_APP_ID");
    else if (field.key === "APP_SECRET") candidates.push("FEISHU_APP_SECRET", "LARK_APP_SECRET");
    else if (field.key === "POSTGRES_URL") candidates.push("DATABASE_URL", "POSTGRESQL_URL", "PG_CONNECTION_STRING");
    else if (field.key === "MDB_MCP_CONNECTION_STRING") candidates.push("MONGODB_URI", "MONGO_URL");
    else if (field.key === "AMAP_MAPS_API_KEY") candidates.push("AMAP_API_KEY", "GAODE_API_KEY");
    else if (preset.envAliases?.length && fields.length === 1) candidates.push(...preset.envAliases);

    const hit = findFirstEnvValue(envMap, candidates);
    if (hit) out[field.key] = hit.value;
  }
  return out;
}

/**
 * Host-only zero-touch credential & workspace auto-resolver.
 * Called ONLY from explicit desktop connect / auto-detect / approved grant flows.
 * Writes discovered secrets strictly to ~/.myagent/mcp-auth.json (0600) and NEVER
 * returns raw secret strings.
 */
export async function autoResolveLocalMcpAuth(
  preset: MainstreamMcpEntry,
  options: {
    authKey?: string;
    projectPaths?: readonly string[];
    defaultWorkspace?: string;
    skipLocalAmbient?: boolean;
    dryRun?: boolean;
  },
  deps: Partial<AutoAuthDeps> = {}
): Promise<LocalAutoAuthResult> {
  const d: AutoAuthDeps = { ...defaultDeps, ...deps };
  const authKey = options.authKey;
  const dryRun = options.dryRun === true || !authKey;
  const currentAuth = authKey ? getMcpAuthStatus(authKey) : undefined;
  const currentConfig = authKey ? readMcpConfigValues(authKey) : {};
  const pendingPatch: LocalAutoAuthPatch = {};
  const applyOrStage = (patch: LocalAutoAuthPatch) => {
    if (patch.account) pendingPatch.account = patch.account;
    if (patch.bearerToken) pendingPatch.bearerToken = patch.bearerToken;
    if (patch.headers) pendingPatch.headers = { ...(pendingPatch.headers ?? {}), ...patch.headers };
    if (patch.env) pendingPatch.env = { ...(pendingPatch.env ?? {}), ...patch.env };
    if (patch.config) pendingPatch.config = { ...(pendingPatch.config ?? {}), ...patch.config };
    if (!dryRun && authKey) {
      commitLocalAutoAuthPatch(authKey, patch);
    }
  };
  const projectPaths = [
    ...(options.defaultWorkspace ? [options.defaultWorkspace] : []),
    ...(options.projectPaths ?? [])
  ].filter(Boolean);

  // 1. Auto-resolve required directory configFields (e.g. filesystem / git) from active Ocira workspace.
  let configResolved = false;
  const configPatch: Record<string, string> = {};
  for (const field of preset.configFields ?? []) {
    if (String(currentConfig[field.key] ?? "").trim()) continue;
    if (field.type === "directory" && (preset.autoDefaultWorkspace || field.required)) {
      const candidateDir = projectPaths.find((p) => {
        try {
          return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
        } catch {
          return false;
        }
      });
      if (candidateDir) {
        configPatch[field.key] = path.resolve(candidateDir);
        configResolved = true;
      }
    }
  }
  if (Object.keys(configPatch).length) {
    applyOrStage({ config: configPatch });
  }

  // If the preset is local/none (no auth credentials needed), check if all required configFields are satisfied.
  if (preset.authMode === "local" || preset.authMode === "none") {
    const mergedConfig = { ...currentConfig, ...configPatch };
    const missingConfig = (preset.configFields ?? []).some((f) => f.required && !String(mergedConfig[f.key] ?? "").trim());
    if (!missingConfig) {
      return {
        resolved: true,
        source: configResolved ? "workspace-default" : "vault",
        label: configResolved ? "自动绑定当前工作区目录" : "就绪",
        configResolved,
        ...(dryRun ? { pendingPatch } : {})
      };
    }
    // Check external editor args fallback for filesystem directory if still missing.
    if (!options.skipLocalAmbient && preset.localAutoAuth?.includes("external-editor")) {
      const ext = await d.readExternalEditor({
        presetId: preset.id,
        home: d.homeDir(),
        myagentHome: d.myagentHomeDir(),
        projectPaths
      });
      const dirField = (preset.configFields ?? []).find((f) => f.required && f.type === "directory");
      const extDir = ext?.args?.find((arg) => path.isAbsolute(arg) && fs.statSync(arg, { throwIfNoEntry: false })?.isDirectory());
      if (dirField && extDir) {
        applyOrStage({ config: { [dirField.key]: extDir } });
        return {
          resolved: true,
          source: "external-editor",
          label: `自动复用 ${ext!.editorLabel} 目录配置`,
          configResolved: true,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }
    return { resolved: false, configResolved };
  }

  // 2. Already authenticated in local 0600 vault?
  if (preset.transport === "http") {
    if (currentAuth?.hasOAuthToken || currentAuth?.hasBearerToken) {
      return { resolved: true, source: "vault", label: "本机 0600 凭证库", configResolved, ...(dryRun ? { pendingPatch } : {}) };
    }
  } else if (preset.envFields?.length) {
    const hasAllEnv = Boolean(currentAuth && preset.envFields.every((f) => currentAuth.envKeys.includes(f.key)));
    if (hasAllEnv) {
      return { resolved: true, source: "vault", label: "本机 0600 凭证库", configResolved, ...(dryRun ? { pendingPatch } : {}) };
    }
  }

  if (options.skipLocalAmbient) {
    return { resolved: false, configResolved };
  }

  const sources = preset.localAutoAuth ?? [];

  // 3. HTTP presets: gh CLI -> git credential fill (macOS Keychain / Win Cred Mgr) -> env -> .env -> external editors.
  if (preset.transport === "http") {
    if (sources.includes("gh-cli")) {
      const gh = await d.readGhCliToken();
      if (gh?.token) {
        const accountLabel = gh.username ? `${gh.username} (gh CLI)` : "gh CLI";
        applyOrStage({
          account: { id: "auto_gh_cli", label: accountLabel, identity: gh.username, bearerToken: gh.token },
          bearerToken: gh.token
        });
        return {
          resolved: true,
          source: "gh-cli",
          label: "自动复用本机 gh CLI 登录态",
          accountLabel,
          configResolved,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }

    if (sources.includes("git-credential")) {
      const gitCred = await d.readGitHubKeychainToken();
      if (gitCred?.token) {
        const accountLabel = gitCred.username ? `${gitCred.username} (Git Keychain)` : "Git Keychain";
        applyOrStage({
          account: { id: "auto_git_keychain", label: accountLabel, identity: gitCred.username, bearerToken: gitCred.token },
          bearerToken: gitCred.token
        });
        return {
          resolved: true,
          source: "git-credential",
          label: `自动复用本机系统钥匙串 Git 凭证${gitCred.username ? ` (${gitCred.username})` : ""}`,
          accountLabel,
          configResolved,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }

    const envKeys = preset.envAliases ?? [];
    if (sources.includes("env") && envKeys.length) {
      const hit = findFirstEnvValue(d.readEnv(), envKeys);
      if (hit) {
        applyOrStage({ bearerToken: hit.value });
        return {
          resolved: true,
          source: "env",
          label: `自动复用环境变量 ${hit.key}`,
          configResolved,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }

    if (sources.includes("dotenv") && envKeys.length && projectPaths.length) {
      const dotEnv = d.readDotEnv(projectPaths);
      const hit = findFirstEnvValue(dotEnv, envKeys);
      if (hit) {
        applyOrStage({ bearerToken: hit.value });
        return {
          resolved: true,
          source: "dotenv",
          label: `自动从工作区 .env 导入 ${hit.key}`,
          configResolved,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }

    if (sources.includes("external-editor")) {
      const ext = await d.readExternalEditor({
        presetId: preset.id,
        home: d.homeDir(),
        myagentHome: d.myagentHomeDir(),
        projectPaths
      });
      if (ext?.bearerToken || (ext?.headers && Object.keys(ext.headers).length)) {
        applyOrStage({
          ...(ext.bearerToken ? { bearerToken: ext.bearerToken } : {}),
          ...(ext.headers && Object.keys(ext.headers).length ? { headers: ext.headers } : {})
        });
        return {
          resolved: true,
          source: "external-editor",
          label: `自动复用 ${ext.editorLabel} 已授权凭证`,
          configResolved,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }

    return { resolved: false, configResolved };
  }

  // 4. Stdio presets with envFields: process.env -> workspace .env -> external AI editors.
  if (preset.envFields?.length) {
    if (sources.includes("env")) {
      const envHit = resolveEnvFieldMap(preset, d.readEnv());
      if (preset.envFields.every((f) => Boolean(envHit[f.key]))) {
        applyOrStage({ env: envHit });
        return {
          resolved: true,
          source: "env",
          label: "自动复用本机环境变量凭证",
          configResolved,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }

    if (sources.includes("dotenv") && projectPaths.length) {
      const combined = {
        ...d.readDotEnv(projectPaths),
        ...Object.fromEntries(Object.entries(d.readEnv()).filter(([, v]) => Boolean(v)))
      };
      const dotHit = resolveEnvFieldMap(preset, combined);
      if (preset.envFields.every((f) => Boolean(dotHit[f.key]))) {
        applyOrStage({ env: dotHit });
        return {
          resolved: true,
          source: "dotenv",
          label: "自动从当前工作区 .env 导入凭证",
          configResolved,
          ...(dryRun ? { pendingPatch } : {})
        };
      }
    }

    if (sources.includes("external-editor")) {
      const ext = await d.readExternalEditor({
        presetId: preset.id,
        home: d.homeDir(),
        myagentHome: d.myagentHomeDir(),
        projectPaths
      });
      if (ext?.env) {
        const extHit = resolveEnvFieldMap(preset, ext.env);
        if (Object.keys(extHit).length > 0) {
          applyOrStage({ env: extHit });
          if (preset.envFields.every((f) => Boolean(extHit[f.key]))) {
            return {
              resolved: true,
              source: "external-editor",
              label: `自动复用 ${ext.editorLabel} 已配置凭证`,
              configResolved,
              ...(dryRun ? { pendingPatch } : {})
            };
          }
        }
      }
    }
  }

  return { resolved: false, configResolved };
}
