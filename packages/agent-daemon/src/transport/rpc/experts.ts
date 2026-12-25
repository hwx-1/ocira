import { expertRegistry, rankExperts } from "../../experts/loader.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class ExpertRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events">) {}

  readonly routes: RpcRoutes = {
    "experts.list": ({ params, pairingId, reply }) => {
      // 远控只读白名单也会进入这里：不返回绝对路径，不允许借 includeDisabled 查看管理状态。
      const includeDisabled = params.includeDisabled === true && !pairingId;
      const experts = includeDisabled ? expertRegistry.listAllExperts() : expertRegistry.listExperts();
      const result = pairingId
        ? experts.map((expert) => ({ ...expert, filePath: undefined, updatedAt: undefined }))
        : experts;
      reply(result);
    },
    "experts.get": ({ params, reply }) => {
      const expert = expertRegistry.getAnyExpert(String(params.id || ""));
      if (!expert) throw new Error(`专家不存在: ${String(params.id || "")}`);
      reply(expert);
    },
    "experts.save": ({ params, reply }) => {
      const saved = expertRegistry.saveExpert(params.expert ?? params);
      this.services.events.broadcast({ type: "experts.updated", expertId: saved.id });
      reply(saved);
    },
    "experts.delete": ({ params, reply }) => {
      const deleted = expertRegistry.deleteExpert(String(params.id || ""));
      this.services.events.broadcast({ type: "experts.updated", expertId: String(params.id || "") });
      reply(deleted);
    },
    "experts.setEnabled": ({ params, reply }) => {
      const expert = expertRegistry.setEnabled(String(params.id || ""), Boolean(params.enabled));
      this.services.events.broadcast({ type: "experts.updated", expertId: expert.id });
      reply(expert);
    },
    "experts.duplicate": ({ params, reply }) => {
      const expert = expertRegistry.duplicateExpert(
        String(params.id || ""),
        params.newId ? String(params.newId) : undefined,
        params.name ? String(params.name) : undefined
      );
      this.services.events.broadcast({ type: "experts.updated", expertId: expert.id });
      reply(expert);
    },
    "experts.resetBuiltin": ({ params, reply }) => {
      const expert = expertRegistry.resetBuiltinExpert(String(params.id || ""));
      this.services.events.broadcast({ type: "experts.updated", expertId: expert.id });
      reply(expert);
    },
    "experts.export": ({ params, reply }) => {
      const ids = Array.isArray(params.ids) ? params.ids.map(String) : undefined;
      reply({ files: expertRegistry.exportExperts(ids) });
    },
    "experts.import": ({ params, reply }) => {
      const files = Array.isArray(params.files)
        ? params.files.map((file) => ({
            fileName: String((file as Record<string, unknown>)?.fileName || "expert.md"),
            content: String((file as Record<string, unknown>)?.content || "")
          }))
        : [];
      if (files.length === 0) throw new Error("没有可导入的专家文件");
      if (files.length > 100) throw new Error("一次最多导入 100 个专家文件");
      const result = expertRegistry.importExperts(files, { rename: params.rename !== false });
      this.services.events.broadcast({ type: "experts.updated" });
      reply(result);
    },
    "experts.route": ({ params, reply }) => {
      const prompt = String(params.prompt || "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      const limit = Math.max(1, Math.min(20, Number(params.limit ?? 8)));
      reply(rankExperts(expertRegistry.listExperts(), prompt, limit));
    }
  };
}
