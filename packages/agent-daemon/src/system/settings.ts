import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_ENGINE_SETTINGS,
  resolveEngineSettings,
  type EngineSettings,
  type EngineSettingsOverrides
} from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";

/**
 * 引擎设置（设置页落到引擎侧的项）：
 * - 只落「用户改过的键」到 ~/.myagent/settings.json（可手改，支撑「打开配置文件」）；
 * - 有效值 = 环境变量默认值（config.ts）深合并 overrides，因此服务化部署的 env 仍然生效；
 * - 读取走 mtime 缓存：外部手改文件后下一次读取即生效，无需重启。
 */

const SETTINGS_FILE = path.join(daemonConfig.homeDir, "settings.json");

/** 环境变量默认值：settings.json 未覆盖时沿用 config.ts 的启动配置 */
function envDefaults(): EngineSettings {
  const speed =
    daemonConfig.maxConcurrentTasks <= 1 ? "slow" : daemonConfig.maxConcurrentTasks >= 6 ? "fast" : "standard";
  return {
    ...DEFAULT_ENGINE_SETTINGS,
    sandbox: {
      mode: daemonConfig.sandboxMode,
      allowNetwork: daemonConfig.sandboxAllowNetwork
    },
    approval: {
      ...DEFAULT_ENGINE_SETTINGS.approval,
      timeoutMs: daemonConfig.approvalTimeoutMs
    },
    execution: {
      speed,
      maxConcurrentTasks: daemonConfig.maxConcurrentTasks,
      maxNodesPerTask: daemonConfig.maxNodesPerTask,
      queueAutoDispatch: daemonConfig.queueAutoDispatch
    }
  };
}

class EngineSettingsStore {
  private overrides: EngineSettingsOverrides = {};
  private effective: EngineSettings = resolveEngineSettings({}, envDefaults());
  private mtimeMs = -1;
  private lastError: string | null = null;
  /** 有效设置变化时的订阅者（并发上限等需要即时生效的地方） */
  private listeners = new Set<(settings: EngineSettings) => void>();

  constructor() {
    this.reload();
  }

  public get filePath(): string {
    return SETTINGS_FILE;
  }

  private reload(): boolean {
    try {
      const stat = fs.statSync(SETTINGS_FILE);
      if (stat.mtimeMs === this.mtimeMs) return false;
      this.mtimeMs = stat.mtimeMs;
      const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) as unknown;
      this.overrides = (raw && typeof raw === "object" ? raw : {}) as EngineSettingsOverrides;
      this.effective = resolveEngineSettings(this.overrides, envDefaults());
      this.lastError = null;
      this.emit();
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        // 文件不存在 = 全部沿用默认值
        const changed = Object.keys(this.overrides).length > 0;
        this.mtimeMs = -1;
        this.overrides = {};
        this.effective = resolveEngineSettings({}, envDefaults());
        this.lastError = null;
        if (changed) this.emit();
        return changed;
      }
      this.lastError = String(err);
      return false;
    }
  }

  private emit() {
    for (const listener of this.listeners) {
      try {
        listener(this.effective);
      } catch (err) {
        console.error(`[Settings] 订阅者处理失败: ${String(err)}`);
      }
    }
  }

  private write(next: EngineSettingsOverrides) {
    // 先校验：写盘前确保合并结果合法，避免把坏值落盘
    const effective = resolveEngineSettings(next, envDefaults());
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    const tmp = `${SETTINGS_FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, SETTINGS_FILE);
    this.overrides = next;
    this.effective = effective;
    try {
      this.mtimeMs = fs.statSync(SETTINGS_FILE).mtimeMs;
    } catch {
      this.mtimeMs = -1;
    }
    this.lastError = null;
    this.emit();
  }

  /** 当前有效设置（每次调用都会检查文件是否被外部改动） */
  public get(): EngineSettings {
    this.reload();
    return this.effective;
  }

  public getOverrides(): EngineSettingsOverrides {
    this.reload();
    return this.overrides;
  }

  public getDefaults(): EngineSettings {
    return envDefaults();
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  public onChange(listener: (settings: EngineSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 深合并 patch 到 overrides；patch 非法时抛错且不落盘 */
  public update(patch: unknown): EngineSettings {
    this.reload();
    const merged = mergeOverrides(this.overrides, patch);
    this.write(merged);
    return this.effective;
  }

  /** 重置：scope 缺省 = 全部恢复默认；否则只清掉某个顶层分组 */
  public reset(scope?: string): EngineSettings {
    this.reload();
    if (!scope) {
      this.write({});
      return this.effective;
    }
    const next = { ...this.overrides } as Record<string, unknown>;
    delete next[scope];
    this.write(next as EngineSettingsOverrides);
    return this.effective;
  }

  /** 导出：返回配置文件路径与内容（供「打开配置文件 / 复制 JSON」） */
  public export(): { path: string; content: string; overrides: EngineSettingsOverrides } {
    this.reload();
    let content = "";
    try {
      content = fs.readFileSync(SETTINGS_FILE, "utf8");
    } catch {
      content = `${JSON.stringify({}, null, 2)}\n`;
    }
    return { path: SETTINGS_FILE, content, overrides: this.overrides };
  }
}

/** overrides 深合并（数组整体覆盖；null 表示删除该键，回落到默认值） */
function mergeOverrides(base: EngineSettingsOverrides, patch: unknown): EngineSettingsOverrides {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("patch 必须是对象");
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === null) {
      delete out[key];
      continue;
    }
    const current = out[key];
    if (value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)) {
      out[key] = mergeOverrides(current as EngineSettingsOverrides, value);
    } else {
      out[key] = value;
    }
  }
  return out as EngineSettingsOverrides;
}

export const engineSettings = new EngineSettingsStore();
