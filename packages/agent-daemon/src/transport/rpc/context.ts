import type { RpcRequest } from "@myagent/protocol-sdk";
import type { WebSocket } from "ws";

/** Connection identity and response callbacks are provided by the server. */
export interface RpcContext {
  method: RpcRequest["method"];
  params: Record<string, unknown>;
  admission?: import("../../db/command-receipts.js").Admission;
  ws: WebSocket;
  stdio: boolean;
  remote: boolean;
  pairingId?: string;
  localClient: boolean;
  clientOwner(): string | undefined;
  reply(result: unknown): void;
  fail(error: { code: number; message: string; data?: unknown }): void;
  notify(event: unknown): void;
}

export type RpcHandler = (context: RpcContext) => void | Promise<void>;
type BusinessMethod = Exclude<RpcRequest["method"], `auth.${string}`>;
export type RpcRoutes = Partial<Record<BusinessMethod, RpcHandler>>;

/** Apply a domain's visibility check before executing any of its handlers. */
export function guardRoutes(check: (context: RpcContext) => void, routes: RpcRoutes): RpcRoutes {
  return Object.fromEntries(Object.entries(routes).map(([method, handle]) => [
    method, (context: RpcContext) => {
      check(context);
      return handle(context);
    }
  ]));
}

/** A shared handler receives the registered method, narrowed to this family. */
export function routeGroup<M extends BusinessMethod>(
  methods: readonly M[],
  handle: (context: RpcContext & { method: M }) => void | Promise<void>
): RpcRoutes {
  const routes: RpcRoutes = {};
  for (const method of methods) routes[method] = context => handle({ ...context, method });
  return routes;
}
