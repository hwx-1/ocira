import { it, expect, vi } from "vitest";
import { WebSocket } from "ws";
import { DaemonEvents } from "./daemon-events.js";

it("sends only a local invalidation, never the private fields or thread hint, via the shared event bus", () => {
  const mock = () => ({ readyState: WebSocket.OPEN, send: vi.fn() });
  const desktop = mock(), socket = mock(), paired = mock(), anonymous = mock();
  const connections = {
    clients: [desktop, socket, paired, anonymous],
    sendTo: (client: ReturnType<typeof mock>, params: unknown) => client.send(JSON.stringify({ params })),
    isStdio: (client: unknown) => client !== socket,
    isAuthed: (client: unknown) => client !== anonymous,
    remotePairingIds: new Map([[paired, "remote"]])
  };
  const events = new DaemonEvents({ connections } as unknown as ConstructorParameters<typeof DaemonEvents>[0]);
  events.emit({ type: "memory.updated", memoryContext: "private" });
  // Thread hints are sent only by the authenticated RPC directly to its caller.
  events.emit({ type: "memory.thread_updated", kind: "task", id: "hidden" });
  expect(socket.send).not.toHaveBeenCalled();
  expect(paired.send).not.toHaveBeenCalled();
  expect(anonymous.send).not.toHaveBeenCalled();
  expect(desktop.send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(desktop.send.mock.calls[0][0]).params).toEqual({ type: "memory.updated" });
  events.broadcast({ type: "memory.updated", taskId: "private-task" });
  expect(JSON.parse(desktop.send.mock.calls[1][0]).params).toEqual({ type: "memory.updated" });
  events.emit({ type: "ordinary.event", progress: 1 });
  expect(socket.send).toHaveBeenCalledTimes(1);
});
