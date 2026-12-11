import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { startIsolatedDaemon, type IsolatedDaemon } from "./isolated-daemon.js";

const instances: IsolatedDaemon[] = [];

afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.stop()));
});

describe("隔离 Daemon 测试环境", () => {
  it(
    "在临时 HOME 和随机端口启动，设置与 RPC 不落在真实用户目录",
    async () => {
      const daemon = await startIsolatedDaemon();
      instances.push(daemon);

      const health = await fetch(`http://127.0.0.1:${daemon.port}/health`);
      expect(health.ok).toBe(true);
      const body = await health.json() as { service: string };
      expect(body.service).toBe("agent-daemon");

      const result = await daemon.rpc<{ path: string; settings: { plugins: { allowAll: boolean } } }>("settings.get");
      expect(path.resolve(result.path).startsWith(path.resolve(daemon.home) + path.sep)).toBe(true);
      expect(result.settings.plugins.allowAll).toBe(true);

      const auth = await daemon.rpc<{ initialized: boolean }>("auth.status");
      expect(auth.initialized).toBe(false);
      expect(daemon.home).not.toContain("/Users/");
    },
    30_000
  );
});
