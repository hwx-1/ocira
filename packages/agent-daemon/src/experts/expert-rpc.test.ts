import { describe, expect, it } from "vitest";
import type { ExpertConfig, ExpertRouteMatch } from "@myagent/protocol-sdk";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

describe("experts RPC（隔离 Daemon）", () => {
  it("列表、路由、保存、启停、复制、导出导入与删除可用", async () => {
    const daemon = await startIsolatedDaemon();
    try {
      const all = await daemon.rpc<ExpertConfig[]>("experts.list", { includeDisabled: true });
      expect(all.length).toBeGreaterThanOrEqual(26);
      expect(all.every((expert) => expert.systemPrompt.length > 0)).toBe(true);

      const routes = await daemon.rpc<ExpertRouteMatch[]>("experts.route", {
        prompt: "审查 React 页面的无障碍和首屏性能",
        limit: 3
      });
      expect(routes[0].expert.domain).toBe("engineering");

      const saved = await daemon.rpc<ExpertConfig>("experts.save", {
        expert: {
          id: "expert-rpc-smoke",
          name: "RPC 冒烟专家",
          description: "仅用于隔离测试",
          domain: "general",
          skills: ["冒烟"],
          capabilities: ["read"],
          verification: ["返回成功"],
          systemPrompt: "你是 RPC 冒烟测试专家。"
        }
      });
      expect(saved.enabled).toBe(true);

      const disabled = await daemon.rpc<ExpertConfig>("experts.setEnabled", { id: saved.id, enabled: false });
      expect(disabled.enabled).toBe(false);
      const enabledList = await daemon.rpc<ExpertConfig[]>("experts.list");
      expect(enabledList.some((expert) => expert.id === saved.id)).toBe(false);

      const copy = await daemon.rpc<ExpertConfig>("experts.duplicate", { id: saved.id });
      expect(copy.id).not.toBe(saved.id);
      const exported = await daemon.rpc<{ files: Array<{ fileName: string; content: string }> }>("experts.export", {
        ids: [saved.id]
      });
      expect(exported.files).toHaveLength(1);
      const imported = await daemon.rpc<{ imported: string[]; skipped: unknown[] }>("experts.import", {
        files: exported.files
      });
      expect(imported.imported).toHaveLength(1);
      expect(imported.skipped).toHaveLength(0);

      for (const id of [copy.id, ...imported.imported, saved.id]) {
        await daemon.rpc("experts.delete", { id });
      }
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});
