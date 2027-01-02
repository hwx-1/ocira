import { createHash } from "node:crypto";
import { McpManager } from "./registry.js";
import { mcpAuthKey } from "./oauth-store.js";
import type { McpServerConfig, McpToolDescriptor } from "./types.js";

/**
 * Daemon-wide persistent MCP connection pool (aligned with Codex / Antigravity / Cursor).
 *
 * Instead of spawning and tearing down `npx`/`uvx` processes and HTTP MCP sessions on
 * every chat turn or DAG step, servers are kept warm in the pool across turns and
 * evicted automatically after an idle TTL or immediately when configuration, credentials,
 * or active account changes.
 */

const DEFAULT_IDLE_TTL_MS = 10 * 60_000;

interface PooledServerEntry {
  poolKey: string;
  serverId: string;
  pluginId: string;
  urlAuthKey?: string;
  manager: McpManager;
  tools: McpToolDescriptor[];
  inFlight: number;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  starting?: Promise<McpToolDescriptor[]>;
}

export interface PooledMcpHandle {
  poolKey: string;
  pluginId: string;
  manager: McpManager;
  tools: McpToolDescriptor[];
  reused: boolean;
  release: () => void;
}

export function computeMcpPoolKey(serverId: string, config: McpServerConfig): string {
  const stable = {
    serverId,
    pluginId: config.pluginId,
    command: config.command ?? null,
    args: config.args ?? [],
    cwd: config.cwd ?? null,
    url: config.url ?? null,
    env: config.env ? Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b)) : [],
    headers: config.headers ? Object.entries(config.headers).sort(([a], [b]) => a.localeCompare(b)) : [],
    bearerTokenEnvVar: config.bearerTokenEnvVar ?? null,
    accountId: config.accountId ?? null,
    useAuthStore: config.useAuthStore ?? false,
    hostProcess: config.hostProcess ?? false,
    managedNodeRoot: config.managedNodeRoot ?? null
  };
  const digest = createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 16);
  return `${serverId}:${digest}`;
}

export class McpConnectionPool {
  private readonly entries = new Map<string, PooledServerEntry>();
  private readonly idleTtlMs: number;
  private readonly createManager: () => McpManager;

  constructor(options: { idleTtlMs?: number; createManager?: () => McpManager } = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.createManager = options.createManager ?? (() => new McpManager());
  }

  /** Acquire a warm MCP connection for `(serverId, config)`, starting it lazily on first use. */
  async acquire(serverId: string, config: McpServerConfig): Promise<PooledMcpHandle> {
    const poolKey = computeMcpPoolKey(serverId, config);
    const existing = this.entries.get(poolKey);

    // 1. Fast path: already warm and alive.
    if (existing && !existing.starting && existing.manager.status(existing.pluginId)?.running) {
      this.clearIdleTimer(existing);
      existing.inFlight += 1;
      existing.lastUsedAt = Date.now();
      return this.makeHandle(existing, true);
    }

    // 2. Join concurrent cold start for the exact same poolKey.
    if (existing?.starting) {
      const tools = await existing.starting;
      if (this.entries.get(poolKey) !== existing || !existing.manager.status(existing.pluginId)?.running) {
        throw new Error("MCP 服务在连接期间已重置，请重试");
      }
      this.clearIdleTimer(existing);
      existing.inFlight += 1;
      existing.lastUsedAt = Date.now();
      return this.makeHandle(existing, true, tools);
    }

    // 3. Evict any dead entry or stale config version for this serverId.
    this.invalidateServer(serverId);

    const manager = this.createManager();
    const urlAuthKey = config.url ? mcpAuthKey({ url: config.url }) : undefined;
    const entry: PooledServerEntry = {
      poolKey,
      serverId,
      pluginId: config.pluginId,
      urlAuthKey,
      manager,
      tools: [],
      inFlight: 1,
      lastUsedAt: Date.now()
    };
    manager.onUnexpectedExit = () => {
      if (this.entries.get(poolKey) === entry) {
        this.evictEntry(entry);
      }
    };
    manager.onToolsUpdated = (_pluginId, updatedTools) => {
      if (this.entries.get(poolKey) === entry) {
        entry.tools = [...updatedTools];
      }
    };
    const startPromise = manager.startServer(config);
    entry.starting = startPromise;
    this.entries.set(poolKey, entry);

    try {
      const tools = await startPromise;
      entry.starting = undefined;
      if (this.entries.get(poolKey) !== entry) {
        manager.stopServer(config.pluginId);
        throw new Error("MCP 服务配置在连接期间已更新，请重试");
      }
      entry.tools = tools;
      entry.lastUsedAt = Date.now();
      return this.makeHandle(entry, false, tools);
    } catch (error) {
      entry.starting = undefined;
      if (this.entries.get(poolKey) === entry) {
        this.evictEntry(entry);
      } else {
        manager.stopServer(config.pluginId);
      }
      throw error;
    }
  }

  /** Check whether a live warm connection currently exists for `serverId`. */
  isWarm(serverId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.serverId === serverId && !entry.starting && entry.manager.status(entry.pluginId)?.running) {
        return true;
      }
    }
    return false;
  }

  /** Inspect cached tool descriptors of a currently warm server without network/process overhead. */
  peekTools(serverId: string): McpToolDescriptor[] | undefined {
    for (const entry of this.entries.values()) {
      if (entry.serverId === serverId && !entry.starting && entry.manager.status(entry.pluginId)?.running) {
        return [...entry.tools];
      }
    }
    return undefined;
  }

  /** Number of currently pooled connections (for diagnostics/tests). */
  size(): number {
    return this.entries.size;
  }

  /** Immediately terminate and evict all pooled connections for a server ID. */
  invalidateServer(serverId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.serverId === serverId) {
        this.evictEntry(entry);
      }
    }
  }

  /** Immediately terminate and evict all pooled HTTP connections matching an auth key or URL. */
  invalidateUrl(urlOrAuthKey: string): void {
    const key = urlOrAuthKey.startsWith("http:") || urlOrAuthKey.startsWith("https:")
      ? mcpAuthKey({ url: urlOrAuthKey })
      : urlOrAuthKey;
    for (const entry of [...this.entries.values()]) {
      if (entry.urlAuthKey === key || `server:${entry.serverId}` === key) {
        this.evictEntry(entry);
      }
    }
  }

  /** Terminate all warm connections (called on daemon shutdown). */
  async shutdown(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.allSettled(
      all.map(async (entry) => {
        this.clearIdleTimer(entry);
        await entry.manager.shutdown();
      })
    );
  }

  private makeHandle(entry: PooledServerEntry, reused: boolean, tools = entry.tools): PooledMcpHandle {
    let released = false;
    return {
      poolKey: entry.poolKey,
      pluginId: entry.pluginId,
      manager: entry.manager,
      tools: [...tools],
      reused,
      release: () => {
        if (released) return;
        released = true;
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        entry.lastUsedAt = Date.now();
        if (entry.inFlight === 0 && this.entries.get(entry.poolKey) === entry) {
          this.scheduleIdleEviction(entry);
        }
      }
    };
  }

  private clearIdleTimer(entry: PooledServerEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private scheduleIdleEviction(entry: PooledServerEntry): void {
    this.clearIdleTimer(entry);
    if (this.idleTtlMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      if (this.entries.get(entry.poolKey) === entry && entry.inFlight === 0) {
        this.evictEntry(entry);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref();
  }

  private evictEntry(entry: PooledServerEntry): void {
    this.clearIdleTimer(entry);
    this.entries.delete(entry.poolKey);
    entry.manager.stopServer(entry.pluginId);
  }
}

export const sharedMcpPool = new McpConnectionPool();
