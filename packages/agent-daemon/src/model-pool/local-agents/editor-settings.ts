import path from "node:path";
import type { LocalDiscoveredModel } from "@myagent/protocol-sdk";
import type { ProbeResult } from "./types.js";
import { HOME, appSupport } from "./platform.js";
import { pathExists } from "./discovery.js";
import { readJsonSafe } from "./system-io.js";
import { extractEditorSettingsModels } from "./model-config.js";

export function probeTrae(appPath?: string): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  const isCn = Boolean(appPath?.includes("Trae CN")) || pathExists(appSupport("Trae CN"));
  const roots = [appSupport("Trae"), appSupport("Trae CN"), path.join(HOME, ".trae")];
  let hasStorage = false;

  for (const root of roots) {
    const settingsPath = path.join(root, "User", "settings.json");
    const settings = readJsonSafe(settingsPath);
    if (settings) {
      configPaths.push(settingsPath);
      for (const id of extractEditorSettingsModels(settings)) {
        discoveredModels.push({ id, origin: "config" });
      }
    }
    const storagePath = path.join(root, "User", "globalStorage", "storage.json");
    if (pathExists(storagePath)) {
      configPaths.push(storagePath);
      hasStorage = true;
    }
  }

  return {
    authStatus: hasStorage ? "logged_in" : "unknown",
    authHint: hasStorage
      ? isCn
        ? "检测到 Trae 国内版用户配置"
        : "检测到 Trae 国际版用户配置"
      : undefined,
    defaultModel: discoveredModels[0]?.id,
    configPaths,
    discoveredModels
  };
}

export function probeDoubao(): ProbeResult {
  const configPaths: string[] = [];
  let hasData = false;
  for (const dir of [appSupport("Doubao"), appSupport("豆包")]) {
    if (pathExists(dir)) {
      configPaths.push(dir);
      hasData = true;
    }
  }
  return {
    authStatus: hasData ? "logged_in" : "unknown",
    authHint: hasData ? "检测到豆包本地应用数据" : undefined,
    configPaths,
    discoveredModels: []
  };
}

export function probeCursor(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let hasStorage = false;

  const settingsPath = path.join(appSupport("Cursor"), "User", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    for (const id of extractEditorSettingsModels(settings)) {
      discoveredModels.push({ id, origin: "config" });
    }
  }
  const cliCfgPath = path.join(HOME, ".cursor", "cli-config.json");
  const cliCfg = readJsonSafe(cliCfgPath);
  if (cliCfg) {
    configPaths.push(cliCfgPath);
    if (typeof cliCfg.model === "string") discoveredModels.push({ id: cliCfg.model, origin: "config", isDefault: true });
  }
  const dbPath = path.join(appSupport("Cursor"), "User", "globalStorage", "state.vscdb");
  if (pathExists(dbPath)) {
    configPaths.push(dbPath);
    hasStorage = true;
  }

  return {
    authStatus: hasStorage ? "logged_in" : "unknown",
    authHint: hasStorage ? "检测到 Cursor 本机工作区与用户状态" : undefined,
    defaultModel: discoveredModels[0]?.id,
    configPaths,
    discoveredModels
  };
}

export function probeWindsurf(): ProbeResult {
  const configPaths: string[] = [];
  const discoveredModels: LocalDiscoveredModel[] = [];
  let hasState = false;

  const settingsPath = path.join(appSupport("Windsurf"), "User", "settings.json");
  const settings = readJsonSafe(settingsPath);
  if (settings) {
    configPaths.push(settingsPath);
    hasState = true;
    for (const id of extractEditorSettingsModels(settings)) {
      discoveredModels.push({ id, origin: "config" });
    }
  }
  const codeiumDir = path.join(HOME, ".codeium", "windsurf");
  if (pathExists(codeiumDir)) {
    configPaths.push(codeiumDir);
    hasState = true;
  }

  return {
    authStatus: hasState ? "logged_in" : "unknown",
    authHint: hasState ? "检测到 Windsurf 本机配置" : undefined,
    defaultModel: discoveredModels[0]?.id,
    configPaths,
    discoveredModels
  };
}
