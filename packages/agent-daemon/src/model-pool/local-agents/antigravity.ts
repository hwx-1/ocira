import path from "node:path";
import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";
import type { ProbeResult } from "./types.js";
import { HOME, macAppPaths } from "./platform.js";
import { AGENT_SPECS } from "./catalog.js";
import { findBinary } from "./discovery.js";
import { execCapture } from "./system-io.js";

export function findAntigravityAgentApi(): string | undefined {
  return findBinary({
    binName: "agentapi",
    extraLocations: [
      path.join(HOME, ".gemini", "antigravity", "bin", "agentapi"),
      path.join(HOME, ".gemini", "bin", "agentapi"),
      ...macAppPaths("Antigravity.app").map((app) => path.join(app, "Contents", "Resources", "bin", "language_server"))
    ]
  });
}

/** agy models 每行返回 ID 和展示名。只解析表格行，保留型号中的推理档位。 */
export function parseAntigravityModels(stdout: string): LocalDiscoveredModel[] {
  const models: LocalDiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const fields = line.split("\t");
    if (fields.length !== 2) continue;
    const [id, label] = fields.map((s) => s.trim());
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(id) || !label || seen.has(id)) continue;
    if (/^(id|model|auto|default|MODEL_PLACEHOLDER_.*)$/i.test(id)) continue;
    seen.add(id);
    models.push({ id, label, origin: "cli" });
  }
  return models;
}

// 同时打开多个选择器只启动一次查询。刷新、导入时重新核对账号，不读取过去的会话。
export const pendingAgyLists = new Map<string, Promise<LocalDiscoveredModel[]>>();

export function listAntigravityModels(cli: string): Promise<LocalDiscoveredModel[]> {
  const pending = pendingAgyLists.get(cli);
  if (pending) return pending;
  const query = execCapture(cli, ["models"], 8_000)
    .then(({ ok, stdout }) => ok ? parseAntigravityModels(stdout) : [])
    .finally(() => pendingAgyLists.delete(cli));
  pendingAgyLists.set(cli, query);
  return query;
}

export async function validateAntigravityModel(binPath: string, model: string): Promise<void> {
  const cli = findBinary(AGENT_SPECS.find((spec) => spec.kind === "antigravity")!);
  if (!cli || cli !== binPath) throw new Error("Antigravity CLI 路径已变更，请重新扫描本机应用");
  const models = await listAntigravityModels(cli);
  if (!models.length) throw new Error("无法获取 Antigravity 账号模型，请检查 agy 登录状态和网络后重新扫描");
  if (!models.some((m) => m.id === model)) {
    throw new Error("当前 Antigravity 账号未列出该模型，请重新扫描并选择其他型号");
  }
}

export async function probeAntigravity(cli?: string, binPath?: string): Promise<ProbeResult> {
  const discoveredModels = cli ? await listAntigravityModels(cli) : [];
  const hint = !cli
    ? binPath ? "仅支持桌面端默认模型。安装并登录 agy 后可选择具体型号" : "请安装并登录 Antigravity CLI（agy）后重新扫描"
    : "无法获取账号模型，请检查 agy 登录状态和网络后重新扫描";
  return {
    authStatus: discoveredModels.length ? "logged_in" : "unknown",
    authHint: discoveredModels.length ? "已通过 agy models 读取账号模型" : hint,
    overrideImportHint: discoveredModels.length ? undefined : hint,
    configPaths: [],
    discoveredModels
  };
}
