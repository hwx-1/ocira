import { afterEach, expect, it, vi } from "vitest";
import { remoteStream } from "./remote-stream.js";

afterEach(() => remoteStream.dropPairing("p"));

it("reports events held back between reading a short page and unpausing the connection", () => {
  const { streamToken } = remoteStream.mint("p", null, 2);
  const sink = { send: vi.fn() };
  for (let seq = 3; seq <= 2002; seq++) remoteStream.deliver("p", sink, "sent", seq);
  expect(sink.send).toHaveBeenCalledTimes(2000);
  sink.send.mockClear();
  remoteStream.deliver("p", sink, "missed", 2100);
  remoteStream.deliver("p", sink, "arrived while reading", 2101);
  expect(sink.send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sink.send.mock.calls[0][0]).params).toMatchObject({fromSeq: 3, toSeq: 2100});
  expect(remoteStream.ack(streamToken, 2100)).toMatchObject({lastAckedSeq: 2100, catchUpTo: 2101});
  expect(remoteStream.ack(streamToken, 2100)).toMatchObject({catchUpTo: 2101});
  expect(remoteStream.ack(streamToken, 2101)).toEqual({streamToken, lastAckedSeq: 2101});
  remoteStream.deliver("p", sink, "live", 2102);
  expect(sink.send).toHaveBeenLastCalledWith("live");
});

it("rejects invalid cursors and bounds a resumed subscription by the current head", () => {
  const { streamToken } = remoteStream.mint("p", null, 2);
  expect(remoteStream.ack(streamToken, NaN)).toBeNull();
  expect(remoteStream.ack(streamToken, 9000, "p", 10)).toBeNull();
  expect(remoteStream.resume("p", streamToken, 500, 12)?.resumedFromSeq).toBe(12);
  expect(remoteStream.resume("other", streamToken, 12, 12)).toBeNull();
});

it("counts sparse sends, filters the task subscription and binds unsubscribe to the pairing", () => {
  const { streamToken } = remoteStream.mint("p", "a", 0);
  const sink = { send: vi.fn() };
  remoteStream.deliver("p", sink, "unrelated", 20000, "b");
  remoteStream.deliver("p", sink, "first", 40000, "a");
  remoteStream.deliver("p", sink, "second", 90000, "a");
  expect(sink.send.mock.calls).toEqual([["first"], ["second"]]);
  expect(remoteStream.unsubscribe(streamToken, "another")).toBe(false);
  expect(remoteStream.unsubscribe(streamToken, "p")).toBe(true);
});
