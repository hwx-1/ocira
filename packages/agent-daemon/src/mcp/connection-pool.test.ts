import { afterEach, describe, expect, it, vi } from "vitest";
import { McpConnectionPool } from "./connection-pool.js";
import { McpManager } from "./registry.js";

const pools: McpConnectionPool[] = [];
afterEach(async () => {
  for (const p of pools.splice(0)) await p.shutdown();
});

function createFakePool(idleTtlMs = 60_000) {
  let starts = 0;
  let stops = 0;
  const pool = new McpConnectionPool({
    idleTtlMs,
    createManager: () =>
      new McpManager(undefined, undefined, undefined, undefined, () => {
        let running = false;
        return {
          start: async () => {
            starts += 1;
            running = true;
          },
          stop: () => {
            if (running) {
              stops += 1;
              running = false;
            }
          },
          isRunning: () => running,
          pid: () => 1000 + starts,
          listTools: async () => ({ tools: [{ name: "ping" }] }),
          callTool: async () => ({ content: [{ type: "text", text: "pong" }] })
        };
      })
  });
  pools.push(pool);
  return { pool, counts: () => ({ starts, stops }) };
}

describe("McpConnectionPool persistent daemon pool", () => {
  it("reuses warm connections across turns and deduplicates concurrent cold starts", async () => {
    const { pool, counts } = createFakePool();
    const cfg = { pluginId: "bot//srv1", serverId: "srv1", name: "Demo", command: "fake" };

    const [h1, h2] = await Promise.all([pool.acquire("srv1", cfg), pool.acquire("srv1", cfg)]);
    expect(counts().starts).toBe(1);
    expect(h1.tools.map((t) => t.name)).toEqual(["ping"]);
    expect(h2.tools.map((t) => t.name)).toEqual(["ping"]);
    h1.release();
    h2.release();

    // Subsequent turn reuses warm server with zero restarts.
    const h3 = await pool.acquire("srv1", cfg);
    expect(h3.reused).toBe(true);
    expect(counts()).toEqual({ starts: 1, stops: 0 });
    expect(pool.isWarm("srv1")).toBe(true);
    h3.release();
  });

  it("evicts immediately when config changes or server/URL is invalidated", async () => {
    const { pool, counts } = createFakePool();
    const cfgA = { pluginId: "bot//srv2", serverId: "srv2", name: "Remote", url: "https://mcp.example.test/mcp" };
    const cfgB = { ...cfgA, accountId: "acc_work" };

    const h1 = await pool.acquire("srv2", cfgA);
    h1.release();
    expect(counts()).toEqual({ starts: 1, stops: 0 });

    // Switching account produces a new pool key and stops the prior warm session.
    const h2 = await pool.acquire("srv2", cfgB);
    expect(h2.reused).toBe(false);
    expect(counts()).toEqual({ starts: 2, stops: 1 });
    h2.release();

    pool.invalidateUrl("https://mcp.example.test/mcp");
    expect(pool.size()).toBe(0);
    expect(counts()).toEqual({ starts: 2, stops: 2 });
  });

  it("automatically evicts idle connections after idleTtlMs", async () => {
    const { pool, counts } = createFakePool(40);
    const cfg = { pluginId: "bot//srv3", serverId: "srv3", name: "Idle", command: "fake" };
    const h = await pool.acquire("srv3", cfg);
    h.release();
    expect(pool.size()).toBe(1);
    await vi.waitFor(() => expect(pool.size()).toBe(0), { timeout: 1000 });
    expect(counts()).toEqual({ starts: 1, stops: 1 });
  });
});
