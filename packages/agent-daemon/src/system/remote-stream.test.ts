import { afterEach, expect, it, vi } from "vitest";
import { remoteStream } from "./remote-stream.js";

afterEach(() => remoteStream.dropPairing("p"));

it("reports events held back between reading a short page and unpausing the connection", () => {
  const { streamToken } = remoteStream.mint("p", null, 2);
  const sink = { send: vi.fn() };
  remoteStream.deliver("p", sink, "missed", 2100);
  remoteStream.deliver("p", sink, "arrived while reading", 2101);
  expect(sink.send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sink.send.mock.calls[0][0]).params).toMatchObject({fromSeq: 3, toSeq: 2100});
  expect(remoteStream.ack(streamToken, 2100)).toMatchObject({lastAckedSeq: 2100, catchUpTo: 2101});
  expect(remoteStream.ack(streamToken, 2101)).toEqual({streamToken, lastAckedSeq: 2101});
  remoteStream.deliver("p", sink, "live", 2102);
  expect(sink.send).toHaveBeenLastCalledWith("live");
});

it("rejects invalid cursors and bounds a resumed subscription by the current head", () => {
  const { streamToken } = remoteStream.mint("p", null, 2);
  expect(remoteStream.ack(streamToken, NaN)).toBeNull();
  expect(remoteStream.resume("p", streamToken, 500, 12)?.resumedFromSeq).toBe(12);
  expect(remoteStream.resume("other", streamToken, 12, 12)).toBeNull();
});
