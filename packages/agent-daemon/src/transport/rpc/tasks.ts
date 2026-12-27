import { mobileReviewRows, reviewFromPhone } from "../task-bot-review.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcHandler, RpcRoutes } from "./context.js";

/** Adapt the transport identity and mobile review policy to the task runtime. */
export function taskRoutes(runtime: Pick<DaemonRuntime, "tasks" | "botRuns">): RpcRoutes {
  const routes: Record<string, RpcHandler> = {};
  for (const [method, handle] of runtime.tasks.routes) {
    routes[method] = ({ ws, params, admission, stdio, remote, pairingId, clientOwner, reply }) => handle({
      method, params, admission, connection: ws, stdio, remote, clientOwner, reply,
      mobileReviewRows: pairingId ? (rows, limit) => mobileReviewRows(rows, pairingId, ws, limit) : undefined,
      reviewBotResult: () => reviewFromPhone(runtime.botRuns.botRuntime, pairingId, ws, params)
    });
  }
  return routes;
}
