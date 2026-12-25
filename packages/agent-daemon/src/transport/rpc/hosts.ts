import { listRemoteHosts, registerRemoteHost, removeRemoteHost, resolveWorkPlacement } from "../../system/remote-hosts.js";
import type { RpcRoutes } from "./context.js";

export class HostRpc {
  readonly routes: RpcRoutes = {
    "host.list": ({ reply }) => {
      reply({ hosts: listRemoteHosts() });
    },
    "host.register": ({ params, reply }) => {
      const host = registerRemoteHost({
        id: String(params.id || ""),
        name: String(params.name || ""),
        endpoint: typeof params.endpoint === "string" ? params.endpoint : null,
        platform: typeof params.platform === "string" ? params.platform : undefined,
        online: params.online !== false,
        projects: Array.isArray(params.projects) ? (params.projects as Parameters<typeof registerRemoteHost>[0]["projects"]) : []
      });
      reply(host);
    },
    "host.remove": ({ params, reply }) => {
      const removed = removeRemoteHost(String(params.id || ""));
      reply({ removed });
    },
    "host.resolvePlacement": ({ params, reply }) => {
      const decision = resolveWorkPlacement(
        listRemoteHosts(),
        String(params.projectHint || ""),
        typeof params.preferredHost === "string" ? params.preferredHost : null
      );
      reply(decision);
    }
  };
}
