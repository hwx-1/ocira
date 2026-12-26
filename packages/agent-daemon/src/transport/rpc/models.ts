import { modelPool } from "../../model-pool/gateway.js";
import { scanLocalAgents } from "../../model-pool/local-agents.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class ModelRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events">) {
    modelPool.platform.onChange = () => this.services.events.broadcast({ type: "models.updated" });
  }

  readonly routes: RpcRoutes = {
    ...routeGroup(["platform.status", "platform.configure", "platform.forget", "platform.connectKey", "platform.rename", "platform.begin", "platform.complete", "platform.refresh", "platform.logout"],
      async ({ method, params, reply, stdio, remote }) => {
        if (!stdio || remote) throw new Error("仅允许本机桌面端管理平台账号");
        const connection = modelPool.platform;
        const accountId = typeof params.accountId === "string" && params.accountId.trim() ? params.accountId.trim() : undefined;
        if (method === "platform.configure") return reply(connection.configure(params));
        if (method === "platform.forget") return reply(await connection.forget(accountId));
        if (method === "platform.connectKey") return reply(await connection.connectKey(params));
        if (method === "platform.rename") return reply(await connection.rename(params.platformName, accountId));
        if (method === "platform.begin") return reply(await connection.begin(params));
        if (method === "platform.complete") return reply(await connection.complete(params.callback));
        if (method === "platform.refresh") return reply(await connection.refresh(
          typeof params.corpId === "string" ? params.corpId : undefined,
          accountId
        ));
        if (method === "platform.logout") await connection.logout(undefined, undefined, accountId);
        if (method === "platform.status") await connection.restore();
        reply(connection.status());
      }),
    "models.snapshot": async ({ reply }) => {
      await modelPool.syncOfficialModels();
      reply(modelPool.getSnapshot());
    },
    ...routeGroup(["models.addPersonal", "models.updatePersonal"], async ({ method, params, reply }) => {
      const snap = method === "models.updatePersonal"
        ? await modelPool.updatePersonalModel(params)
        : await modelPool.addPersonalModel(params);
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    }),
    "models.addEndpoint": ({ params, reply }) => {
      const snap = modelPool.addAndPersistEndpoint(params);
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    },
    "models.toggleEndpoint": ({ params, reply }) => {
      const snap = modelPool.toggleEndpoint(String(params.endpointId), Boolean(params.enabled));
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    },
    "models.deleteEndpoint": ({ params, reply }) => {
      const snap = modelPool.deleteEndpoint(String(params.endpointId));
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    },
    "models.probeEndpoint": async ({ params, reply }) => {
      const res = await modelPool.probeEndpoint(String(params.endpointId));
      reply(res);
    },
    "models.createLogicalModel": ({ params, reply }) => {
      const snap = modelPool.createLogicalModel(params);
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    },
    "models.deleteLogicalModel": ({ params, reply }) => {
      const snap = modelPool.deleteLogicalModel(String(params.logicalModelId));
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    },
    "models.fetchRemoteModels": async ({ params, reply }) => {
      const res = await modelPool.fetchRemoteModels(params as any);
      reply(res);
    },
    "local.scanAgents": async ({ reply }) => {
      const res = await scanLocalAgents(modelPool.getImportedLocalEndpoints());
      reply(res);
    },
    "local.importAgent": async ({ params, reply }) => {
      const snap = await modelPool.importLocalAgent(params);
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    },
    "local.unimportAgent": ({ params, reply }) => {
      const snap = modelPool.unimportLocalAgent(params);
      reply(snap);
      this.services.events.broadcast({ type: "models.updated" });
    }
  };
}
