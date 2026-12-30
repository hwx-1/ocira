import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_ENGINE_SETTINGS,
  EngineSettingsSchema,
  resolveEngineSettings,
  stricterSandboxMode,
  type EngineSettings,
  type EngineSettingsOverrides,
  type SandboxMode
} from "@myagent/protocol-sdk";
import { taskSandbox } from "../context/task-sandbox.js";
import type { MemoryPolicyState, MemoryPolicyStore } from "../memory/storage/policy.js";
import { daemonConfig } from "../config.js";

const SETTINGS_FILE = path.join(daemonConfig.homeDir, "settings.json");
const MAX_SETTINGS_BYTES = 1024 * 1024;
const INVALID_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function boundedInteger(input: number, min: number, max: number, fallback: number): number {
  return Number.isSafeInteger(input) && input >= min && input <= max ? input : fallback;
}

/** 磁盘未覆盖时沿用有效的配置环境变量；错误的环境变量不应阻止引擎启动。 */
function envDefaults(): EngineSettings {
  const base = DEFAULT_ENGINE_SETTINGS;
  const maxConcurrentTasks = boundedInteger(daemonConfig.maxConcurrentTasks, 1, 16, base.execution.maxConcurrentTasks);
  const speed = maxConcurrentTasks <= 1 ? "slow" : maxConcurrentTasks >= 6 ? "fast" : "standard";
  return {
    ...base,
    sandbox: { ...base.sandbox, mode: daemonConfig.sandboxMode, allowNetwork: daemonConfig.sandboxAllowNetwork },
    approval: {
      ...base.approval,
      timeoutMs: boundedInteger(daemonConfig.approvalTimeoutMs, 0, 2_147_483_647, base.approval.timeoutMs)
    },
    execution: {
      ...base.execution,
      speed,
      maxConcurrentTasks,
      maxNodesPerTask: boundedInteger(daemonConfig.maxNodesPerTask, 1, 16, base.execution.maxNodesPerTask),
      queueAutoDispatch: daemonConfig.queueAutoDispatch,
      groupChatAutoDispatch: daemonConfig.groupChatAutoDispatch
    }
  };
}

function plain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const own = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

/** Zod validates values; verify field names first so unknown/typo keys cannot silently persist. */
function assertSettingsKeys(
  patch: Record<string, unknown>,
  shape: Record<string, unknown> = DEFAULT_ENGINE_SETTINGS,
  at = ""
): void {
  for (const [key, value] of Object.entries(patch)) {
    const field = at ? `${at}.${key}` : key;
    if (INVALID_KEYS.has(key)) throw new Error("无效的设置字段");
    if (at === "environment.projects") {
      if (!path.isAbsolute(key) || key.includes("\0")) throw new Error("项目环境设置必须指定有效的绝对路径");
      if (plain(value)) assertSettingsKeys(value, { setup: "", timeoutMs: 120_000 }, "environment.projects.<path>");
      continue;
    }
    // Optional schema keys (notably networkMode) are absent from the parsed defaults.
    const fields = at === "sandbox" ? EngineSettingsSchema.shape.sandbox.removeDefault().shape : shape;
    if (!own(fields, key)) throw new Error(`未知的设置字段：${field}`);
    if (plain(value) && plain(shape[key])) assertSettingsKeys(value, shape[key], field);
    if (field === "hooks.events" && Array.isArray(value)) {
      for (const rule of value) {
        if (plain(rule)) assertSettingsKeys(rule, { event: "", command: "", timeoutMs: 0 }, "hooks.events");
      }
    }
  }
}

/** 对象递归合并，数组与标量替换；null 删除键，回落至环境默认值。 */
function mergeOverrides(base: Record<string, unknown>, patch: Record<string, unknown>): EngineSettingsOverrides {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (INVALID_KEYS.has(key)) throw new Error("无效的设置字段");
    if (value === null) { delete out[key]; continue; }
    if (plain(value)) {
      const current = own(out, key) && plain(out[key]) ? out[key] : {};
      const merged = mergeOverrides(current, value);
      if (Object.keys(merged).length) out[key] = merged;
      else delete out[key];
    } else {
      out[key] = value;
    }
  }
  return out as EngineSettingsOverrides;
}

function checkedPatch(raw: unknown): Record<string, unknown> {
  if (!plain(raw)) throw new Error("设置必须是 JSON 对象");
  assertSettingsKeys(raw);
  return raw;
}

function compactFile(content: string): string {
  if (Buffer.byteLength(content, "utf8") > MAX_SETTINGS_BYTES) throw new Error("设置文件大小不能超过 1 MiB");
  return content;
}

type Stamp = string | null;
const fingerprint = (stat: fs.Stats) => [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(":");

export class EngineSettingsStore {
  private memoryPolicy?: MemoryPolicyStore;
  private policyState?: MemoryPolicyState;
  private readonly defaults: EngineSettings;
  private overrides: EngineSettingsOverrides = {};
  private effective: EngineSettings;
  private scopedCache?: { base: EngineSettings; values: Partial<Record<SandboxMode, EngineSettings>> };
  private stamp: Stamp = null;
  private rejectedStamp: Stamp = null;
  private lastError: string | null = null;
  private listeners = new Set<(settings: EngineSettings) => void>();

  constructor(public readonly filePath = SETTINGS_FILE, defaults: EngineSettings = envDefaults()) {
    // Merge overrides before resolving the preset, including when the environment defaults to full access.
    this.defaults = EngineSettingsSchema.parse(defaults);
    this.effective = resolveEngineSettings({}, this.defaults);
    this.reload();
  }

  /** Install once the daemon has migrated SQLite. Tests and standalone
   * configuration readers do not open the application database. */
  bindMemoryPolicy(store: MemoryPolicyStore) {
    this.memoryPolicy = store;
    this.reconcileMemory();
  }

  memoryState(): MemoryPolicyState | undefined {
    this.reload();
    if (this.memoryPolicy) {
      const latest = this.memoryPolicy.current();
      if (!latest) throw new Error("无法确认长期记忆授权");
      this.applyMemory(latest);
    }
    return this.policyState;
  }

  /** Observer-safe accessor. A listener must not re-enter file reconciliation. */
  memoryProjection() {
    return this.policyState?.projectionState;
  }

  private applyMemory(state: MemoryPolicyState) {
    this.policyState = state;
    const { memoryEnabled, memoryAutoGenerate, memorySemanticSearch } = state;
    const prior = this.effective.personalization;
    if (prior.memoryEnabled === memoryEnabled && prior.memoryAutoGenerate === memoryAutoGenerate
        && prior.memorySemanticSearch === memorySemanticSearch) return;
    const patch = { memoryEnabled, memoryAutoGenerate, memorySemanticSearch };
    this.overrides = mergeOverrides(this.overrides, { personalization: patch });
    this.effective = { ...this.effective, personalization: { ...prior, ...patch } };
  }

  private reconcileMemory() {
    if (!this.memoryPolicy) return;
    this.applyMemory(this.memoryPolicy.reconcile(this.effective.personalization, this.lastError !== null));
  }

  private reload(): void {
    let attempted: Stamp = null;
    const projection = this.memoryProjection();
    try {
      const stat = fs.statSync(this.filePath);
      const stamp = fingerprint(stat);
      if ((this.stamp === stamp && this.lastError === null) || this.rejectedStamp === stamp) return;
      attempted = stamp;
      if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) throw new Error("设置文件不是普通文件或超过 1 MiB");
      const text = compactFile(fs.readFileSync(this.filePath, "utf8"));
      const overrides = mergeOverrides({}, checkedPatch(JSON.parse(text.replace(/^\uFEFF/u, ""))));
      const effective = resolveEngineSettings(overrides, this.defaults);
      // 只在校验成功后整体替换，坏文件不能污染当前设置或后续更新。
      const changed = JSON.stringify(overrides) !== JSON.stringify(this.overrides);
      this.stamp = stamp;
      this.rejectedStamp = null;
      this.overrides = overrides;
      this.effective = effective;
      this.lastError = null;
      this.reconcileMemory();
      if (changed || projection !== this.memoryProjection()) this.emit();
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (this.stamp === null && this.lastError === null) return;
        const changed = Object.keys(this.overrides).length > 0;
        this.stamp = null;
        this.rejectedStamp = null;
        this.overrides = {};
        if (changed) this.effective = resolveEngineSettings({}, this.defaults);
        this.lastError = null;
        this.reconcileMemory();
        if (changed || projection !== this.memoryProjection()) this.emit();
      } else {
        this.rejectedStamp = attempted;
        this.lastError = err instanceof Error ? err.message : String(err);
        if (this.memoryPolicy) {
          const previous = this.effective.personalization;
          this.reconcileMemory();
          if (previous !== this.effective.personalization || projection !== this.memoryProjection()) this.emit();
        }
      }
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.effective);
      } catch (err) {
        console.error(`[Settings] 订阅者处理失败: ${String(err)}`);
      }
    }
  }

  private write(next: EngineSettingsOverrides): EngineSettings {
    const effective = resolveEngineSettings(next, this.defaults);
    const content = compactFile(`${JSON.stringify(next, null, 2)}\n`);
    const prior = this.policyState;
    const switches = effective.personalization;
    const pending = prior && (prior.memoryEnabled !== switches.memoryEnabled
      || prior.memoryAutoGenerate !== switches.memoryAutoGenerate || prior.memorySemanticSearch !== switches.memorySemanticSearch
      || prior.projectionState !== "in_sync")
      ? this.memoryPolicy?.begin(switches, prior.revision) : undefined;
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
      fs.renameSync(tmp, this.filePath);
      if (pending) {
        this.memoryPolicy!.projected(pending.revision, "in_sync");
        this.policyState = { ...pending, projectionState: "in_sync" };
      }
    } catch (error) {
      if (pending) {
        // Never roll a confirmed revocation back because a compatibility
        // projection failed. Other changes in this file were not confirmed.
        this.applyMemory({ ...pending, projectionState: "failed" });
        this.memoryPolicy!.projected(pending.revision, "failed");
        this.emit();
        throw new Error("记忆设置已在本机引擎生效，旧版设置尚未同步。请核对其他设置后重试。");
      }
      throw error;
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* 已替换或未创建 */ }
    }
    const changed = JSON.stringify(next) !== JSON.stringify(this.overrides);
    this.overrides = next;
    this.effective = effective;
    try { this.stamp = fingerprint(fs.statSync(this.filePath)); } catch { this.stamp = null; }
    this.rejectedStamp = null;
    this.lastError = null;
    if (changed || prior?.projectionState !== this.memoryProjection()) this.emit();
    return this.effective;
  }

  private scopedFor(requested: SandboxMode | undefined): EngineSettings {
    if (!requested) return this.effective;
    const mode = stricterSandboxMode(this.effective.sandbox.mode, requested);
    if (mode === this.effective.sandbox.mode) return this.effective;
    // 同一全局设置与档位复用同一对象，保持调用方按引用比较权限变化的行为。
    if (this.scopedCache?.base !== this.effective) {
      this.scopedCache = { base: this.effective, values: {} };
    }
    let value = this.scopedCache.values[mode];
    if (!value) {
      value = { ...this.effective, sandbox: { ...this.effective.sandbox, mode } };
      this.scopedCache.values[mode] = value;
    }
    return value;
  }

  public get(): EngineSettings {
    this.reload();
    return this.scopedFor(taskSandbox.current());
  }

  /** 任务级审批权限基准：包含全局设置与任务级 sandboxMode，但不受单次命令只读收紧（commandMode）降级影响。 */
  public getTaskAuthorization(): EngineSettings {
    this.reload();
    return this.scopedFor(taskSandbox.taskMode());
  }

  public getOverrides(): EngineSettingsOverrides {
    this.reload();
    return this.overrides;
  }

  public getDefaults(): EngineSettings {
    return this.defaults;
  }

  public getLastError(): string | null {
    this.reload();
    return this.lastError;
  }

  public snapshot() {
    this.reload();
    return {
      settings: this.effective, overrides: this.overrides, defaults: this.defaults,
      path: this.filePath, error: this.lastError, replaceSupported: true as const,
      ...(this.policyState && { memoryProjectionState: this.policyState.projectionState })
    };
  }

  public onChange(listener: (settings: EngineSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private requireCleanFile() {
    this.reload();
    if (this.lastError) throw new Error(`设置文件无效，已保留上次有效配置。请修复文件或明确替换／重置：${this.lastError}`);
  }

  public update(patch: unknown): EngineSettings {
    this.requireCleanFile();
    return this.write(mergeOverrides(this.overrides, checkedPatch(patch)));
  }

  /** 整体替换：任何错误都不落盘，不会先清空现有设置。 */
  public replace(raw: unknown): EngineSettings {
    return this.write(mergeOverrides({}, checkedPatch(raw)));
  }

  public reset(scope?: string): EngineSettings {
    if (scope === undefined) return this.write({});
    if (!own(DEFAULT_ENGINE_SETTINGS, scope)) throw new Error("未知的设置分组");
    this.requireCleanFile();
    const next: Record<string, unknown> = { ...this.overrides };
    delete next[scope];
    return this.write(next as EngineSettingsOverrides);
  }

  public export(): { path: string; content: string; overrides: EngineSettingsOverrides } {
    this.reload();
    // Export the same last-good settings in both fields, never partially edited or invalid disk content.
    return { path: this.filePath, content: `${JSON.stringify(this.overrides, null, 2)}\n`, overrides: this.overrides };
  }
}

export const engineSettings = new EngineSettingsStore();
