import { expect, it, vi } from "vitest";
import { LineProtocolParser } from "./line-protocol.js";

it("跨字节拆分的中文、表情和粘在一起的多条帧不丢数据", () => {
  const events: unknown[] = [];
  const parser = new LineProtocolParser(frame => events.push(frame));
  const wire = Buffer.from('{"value":"中文🌏"}\r\n{}\n');
  for (let i = 0; i < 15; i++) parser.push(wire.subarray(i, i + 1));
  parser.push(wire.subarray(15));
  expect(events).toEqual([{ value: "中文🌏" }, {}]);
});

it("整帧和碎片都按字节限长，丢弃超限行的全部余片再恢复", () => {
  const receive = vi.fn();
  const parser = new LineProtocolParser(receive, 5);
  parser.onProtocolError = vi.fn();
  parser.push('"中文"\n123456');
  parser.push('{}\n{"x"\ntrue\n');
  expect(parser.onProtocolError).toHaveBeenCalledTimes(3);
  expect(receive).toHaveBeenCalledExactlyOnceWith(true);
});
