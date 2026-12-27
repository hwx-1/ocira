import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteEventRecovery, RpcError, REMOTE_ERRORS } from "@myagent/protocol-sdk";
import { remoteStream } from "./remote-stream.js";

type Frame = { type: string; seq?: number; streamToken?: string; toSeq?: number };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { remoteStream.dropPairing("phone"); vi.useRealTimers(); });

function setup() {
  const delivered: number[] = [];
  const interrupted = vi.fn();
  const pruned = vi.fn();
  let head = 0;
  let token = "";
  const real = async (method: string, params: Record<string, unknown>) => {
    if (method === "remote.subscribe") {
      const resume = params.resume as { streamToken: string; lastSeq: number } | undefined;
      const result = resume ? remoteStream.resume("phone", resume.streamToken, resume.lastSeq, head)
        : remoteStream.mint("phone", null, head);
      if (!result) throw new RpcError(REMOTE_ERRORS.STREAM_TOKEN_INVALID, "invalid");
      token = result.streamToken;
      return result;
    }
    if (method === "task.events") {
      const start = Number(params.sinceSeq);
      const end = Math.min(start + Number(params.limit), head);
      const events = Array.from({ length: end - start }, (_, i) => ({ seq: start + i + 1, event: { type: "item" } }));
      return { events, nextSinceSeq: end, hasMore: end < head };
    }
    const ack = remoteStream.ack(String(params.streamToken), Number(params.seq), "phone");
    if (!ack) throw new RpcError(REMOTE_ERRORS.STREAM_TOKEN_INVALID, "invalid");
    return ack;
  };
  const request = vi.fn(real);
  const client = new RemoteEventRecovery<Frame>({
    request: async <R>(method: string, params: Record<string, unknown>) => await request(method, params) as R,
    onRecovered: vi.fn(), onPruned: pruned, onInterrupted: interrupted,
    apply: event => delivered.push(event.seq!)
  });
  const send = () => {
    const seq = ++head;
    remoteStream.deliver("phone", { send: data => client.receive(JSON.parse(data).params) },
      JSON.stringify({ params: { type: "item", seq } }), seq);
  };
  return { client, send, delivered, request, real, pruned, interrupted, token: () => token };
}

it.each(["page", "ack-request", "ack-response"])("recovers a lost %s in the same connection and delivers the next live event", async failure => {
  const { client, send, delivered, request, real, interrupted } = setup();
  await client.connect();
  let injected = false;
  request.mockImplementation(async (method, args) => {
    // Delay the first ACK until the burst has filled the host window.
    if (method === "remote.ack" && args.seq === 20) await Promise.resolve();
    if (method === "task.events" && !injected && failure === "page") {
      injected = true;
      throw Error("503");
    }
    if (method === "remote.ack" && args.seq === 2001 && !injected) {
      injected = true;
      send(); // 2002 withheld while the short page was in flight
      if (failure === "ack-response") await real(method, args);
      throw Error("lost");
    }
    return real(method, args);
  });
  for (let i = 1; i <= 2001; i++) send();
  await vi.advanceTimersByTimeAsync(1);
  expect(client.progress.interrupted).toBe(true);
  expect(client.progress.confirmed).toBeLessThan(2001);
  expect(client.progress.target).toBeGreaterThanOrEqual(2001);
  send();
  await vi.advanceTimersByTimeAsync(300);
  expect(client.progress.interrupted).toBe(false);
  expect(client.progress.confirmed).toBe(failure === "page" ? 2002 : 2003);
  expect(interrupted.mock.calls).toEqual([[true], [false]]);
  send();
  expect(delivered).toEqual(Array.from({ length: failure === "page" ? 2003 : 2004 }, (_, i) => i + 1));
  client.disconnect();
});

it("recovers a restarted host without losing the previous applied cursor", async () => {
  const { client, send, delivered, token } = setup();
  await client.connect();
  send();
  const old = token();
  client.disconnect();
  remoteStream.dropPairing("phone");
  send();
  send();
  await client.connect();
  await vi.advanceTimersByTimeAsync(300);
  expect(old).not.toBe(token());
  expect(client.progress.confirmed).toBe(3);
  send();
  expect(delivered).toEqual([1, 2, 3, 4]);
  client.disconnect();
});

it("invalidates a stale page on pairing change and never acknowledges its contents", async () => {
  const { client, send, delivered, request, real } = setup();
  await client.connect();
  client.disconnect();
  send();
  request.mockImplementation(async (method, args) => {
    const result = await real(method, args);
    if (method === "task.events") client.disconnect();
    return result;
  });
  const calls = request.mock.calls.length;
  await client.connect();
  await vi.advanceTimersByTimeAsync(30000);
  expect(delivered).toEqual([]);
  expect(request.mock.calls.slice(calls).map(([method]) => method)).toEqual(["remote.subscribe", "task.events"]);
});

it("keeps the event that overtakes the subscription response", async () => {
  const { client, send, request, real, delivered, pruned } = setup();
  request.mockImplementation(async (method, params) => {
    const response = await real(method, params);
    if (method === "remote.subscribe") send();
    return response;
  });
  await client.connect();
  expect(delivered).toEqual([1]);
  expect(client.progress).toMatchObject({ applied: 1, confirmed: 1, recovering: false });
  expect(pruned).not.toHaveBeenCalled();
  client.disconnect();
});
