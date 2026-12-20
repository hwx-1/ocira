/**
 * 跨主机 Bot / Worker 落点注册表与决策引擎（对标 Orca `host list` / `project setups` / `--on <server>`）。
 *
 * 将本机（`local`）与已配对的远端宿主机统一抽象为 `RemoteHostInfo`，
 * 并提供确定性的 `resolveWorkPlacement` 选址算法：
 * 1. 用户显式指定主机 → 必须在该主机核验项目就绪，绝不私自切到另一台机器；
 * 2. 本机已就绪 → 优先本机执行；
 * 3. 本机未就绪但恰好一台在线远端主机就绪 → 自动落点该远端主机；
 * 4. 多台在线远端主机同时就绪 → 返回 `ambiguous` 候选列表交由用户拍板；
 * 5. 存在离线/未探测主机且其他主机未就绪 → 返回 `unchecked` 警告，绝不把未探测主机当成不存在。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  RemoteHostInfo,
  RemoteHostProjectSetup,
  WorkPlacementDecision
} from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { isGitRepo } from "../sandbox/git-worktree.js";

const MAX_PAIRED_HOSTS = 32;

function hostsFilePath(): string {
  fs.mkdirSync(daemonConfig.homeDir, { recursive: true, mode: 0o700 });
  return path.join(daemonConfig.homeDir, "remote-hosts.json");
}

function readPairedHosts(): RemoteHostInfo[] {
  const file = hostsFilePath();
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((h): h is RemoteHostInfo => Boolean(h && typeof h === "object" && typeof (h as RemoteHostInfo).id === "string"))
      : [];
  } catch {
    return [];
  }
}

function writePairedHosts(hosts: RemoteHostInfo[]): void {
  const file = hostsFilePath();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(hosts, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

export function buildLocalHostInfo(): RemoteHostInfo {
  const projects: RemoteHostProjectSetup[] = daemonDb.listProjects().map((proj) => {
    const exists = fs.existsSync(proj.path) && fs.statSync(proj.path).isDirectory();
    const git = exists && isGitRepo(proj.path);
    return {
      projectId: proj.name.toLowerCase(),
      path: proj.path,
      displayName: proj.name,
      kind: git ? "git" : "folder",
      setupState: !exists ? "missing" : "ready"
    };
  });
  return {
    id: "local",
    name: `${os.hostname()}（本机）`,
    kind: "local",
    online: true,
    platform: process.platform,
    endpoint: null,
    projects,
    lastSeenAt: Date.now()
  };
}

export function listRemoteHosts(): RemoteHostInfo[] {
  return [buildLocalHostInfo(), ...readPairedHosts()];
}

export function registerRemoteHost(input: {
  id: string;
  name: string;
  endpoint?: string | null;
  platform?: string;
  online?: boolean;
  projects?: RemoteHostProjectSetup[];
}): RemoteHostInfo {
  const id = input.id.trim();
  if (!id || id === "local") throw new Error("远端主机 ID 不能为空且不能为 local");
  const name = input.name.trim().slice(0, 64);
  if (!name) throw new Error("远端主机名称不能为空");

  const list = readPairedHosts();
  const idx = list.findIndex((h) => h.id === id);
  if (idx === -1 && list.length >= MAX_PAIRED_HOSTS) {
    throw new Error(`最多登记 ${MAX_PAIRED_HOSTS} 台配对远端主机`);
  }
  const host: RemoteHostInfo = {
    id,
    name,
    kind: "paired_server",
    online: input.online !== false,
    platform: input.platform?.trim() || "unknown",
    endpoint: input.endpoint?.trim() || null,
    projects: Array.isArray(input.projects) ? input.projects.slice(0, 100) : [],
    lastSeenAt: Date.now()
  };
  const next = idx >= 0 ? list.map((h, i) => (i === idx ? host : h)) : [...list, host];
  writePairedHosts(next);
  return host;
}

export function removeRemoteHost(id: string): boolean {
  if (!id || id === "local") return false;
  const list = readPairedHosts();
  const next = list.filter((h) => h.id !== id);
  if (next.length === list.length) return false;
  writePairedHosts(next);
  return true;
}

function projectMatches(project: RemoteHostProjectSetup, hint: string): boolean {
  const needle = hint.trim().toLowerCase();
  if (!needle) return false;
  return (
    project.projectId.toLowerCase() === needle ||
    project.displayName.toLowerCase() === needle ||
    path.basename(project.path).toLowerCase() === needle ||
    project.path.toLowerCase() === needle
  );
}

/**
 * Orca 风格确定性跨机选址算法（纯函数）：
 * 给定主机清单、目标项目标识与可选显式主机名，输出唯一落点、歧义候选或不可用/未探测原因。
 */
export function resolveWorkPlacement(
  hosts: readonly RemoteHostInfo[],
  projectHint: string,
  preferredHost?: string | null
): WorkPlacementDecision {
  const hint = projectHint.trim();
  if (!hint) {
    return { kind: "unavailable", reason: "未提供项目名称或路径，无法决定执行主机" };
  }

  // 1. 显式指定主机：绝不擅自替换为其他机器
  if (preferredHost?.trim()) {
    const targetKey = preferredHost.trim().toLowerCase();
    const matchedHosts = hosts.filter(
      (h) => h.id.toLowerCase() === targetKey || h.name.toLowerCase().includes(targetKey)
    );
    if (matchedHosts.length === 0) {
      return { kind: "unavailable", reason: `未找到指定主机「${preferredHost}」` };
    }
    if (matchedHosts.length > 1) {
      return {
        kind: "ambiguous",
        reason: `主机名「${preferredHost}」命中多台主机，请明确指定唯一 ID`,
        candidates: matchedHosts.map((h) => ({ hostId: h.id, hostName: h.name, projectPath: "" }))
      };
    }
    const host = matchedHosts[0];
    if (!host.online) {
      return {
        kind: "unchecked",
        reason: `指定主机「${host.name}」当前离线，无法核验项目状态`,
        uncheckedHosts: [{ hostId: host.id, hostName: host.name }]
      };
    }
    const proj = host.projects.find((p) => projectMatches(p, hint) && p.setupState === "ready");
    if (!proj) {
      return {
        kind: "unavailable",
        reason: `指定主机「${host.name}」上没有就绪的项目「${hint}」，不会私自切换到其他主机`
      };
    }
    return {
      kind: "selected",
      hostId: host.id,
      hostName: host.name,
      projectPath: proj.path,
      reason: "the user named it"
    };
  }

  // 2. 本机优先
  const localHost = hosts.find((h) => h.kind === "local");
  const localProj = localHost?.online
    ? localHost.projects.find((p) => projectMatches(p, hint) && p.setupState === "ready")
    : undefined;
  if (localHost && localProj) {
    return {
      kind: "selected",
      hostId: localHost.id,
      hostName: localHost.name,
      projectPath: localProj.path,
      reason: "set up on this machine"
    };
  }

  // 3. 在线配对远端主机
  const remoteCandidates: Array<{ hostId: string; hostName: string; projectPath: string }> = [];
  const uncheckedHosts: Array<{ hostId: string; hostName: string }> = [];
  for (const host of hosts) {
    if (host.kind === "local") continue;
    if (!host.online) {
      uncheckedHosts.push({ hostId: host.id, hostName: host.name });
      continue;
    }
    const match = host.projects.find((p) => projectMatches(p, hint) && p.setupState === "ready");
    if (match) {
      remoteCandidates.push({ hostId: host.id, hostName: host.name, projectPath: match.path });
    }
  }

  if (remoteCandidates.length === 1) {
    const chosen = remoteCandidates[0];
    return {
      kind: "selected",
      hostId: chosen.hostId,
      hostName: chosen.hostName,
      projectPath: chosen.projectPath,
      reason: uncheckedHosts.length > 0 ? "the only known ready candidate (a server was unchecked)" : "the only ready candidate",
      ...(uncheckedHosts.length > 0 ? { uncheckedHosts } : {})
    };
  }
  if (remoteCandidates.length > 1) {
    return {
      kind: "ambiguous",
      reason: `多台在线主机都具备项目「${hint}」，请由用户指定目标主机`,
      candidates: remoteCandidates
    };
  }
  if (uncheckedHosts.length > 0) {
    return {
      kind: "unchecked",
      reason: `在线主机均未发现就绪项目「${hint}」，且有 ${uncheckedHosts.length} 台配对主机离线未探测`,
      uncheckedHosts
    };
  }
  return {
    kind: "unavailable",
    reason: `所有已知主机均未配置就绪的项目「${hint}」`
  };
}
