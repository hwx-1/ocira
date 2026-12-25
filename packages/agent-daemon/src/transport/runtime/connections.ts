import type { WebSocket } from "ws";

/** Live connection state. Services may inspect identity, never grant access. */
export interface DaemonConnections {
  readonly transport: "ws" | "stdio";
  readonly clients: ReadonlySet<WebSocket>;
  readonly remotePairingIds: Pick<WeakMap<WebSocket, string>, "get" | "has">;
  isAuthed(ws: WebSocket): boolean;
  isStdio(ws: WebSocket): boolean;
  agentOwner(ws: WebSocket): string | undefined;
  sendTo(ws: WebSocket, event: Record<string, unknown>): void;
  hasOnlineClients(): boolean;
}
