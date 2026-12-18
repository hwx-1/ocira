import { expect, test } from "vitest";
import { computeTransferProgress, formatBytes, formatDuration } from "./update-progress";

test("formats transfer sizes and duration", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(121.5 * 1024 * 1024)).toBe("122 MB");
  expect(formatDuration(0)).toBe("0s");
  expect(formatDuration(5.2)).toBe("6s");
  expect(formatDuration(90)).toBe("1m 30s");
  expect(formatDuration(120)).toBe("2m");
});

test("computes percent, speed and remaining time", () => {
  const progress = computeTransferProgress(50 * 1024 * 1024, 100 * 1024 * 1024, 100_000);
  expect(progress.percent).toBe(50);
  expect(progress.speedBytesPerSecond).toBeCloseTo(512 * 1024, 0);
  expect(progress.etaSeconds).toBeCloseTo(100, 0);
});

test("omits remaining time when the server did not report a length", () => {
  expect(computeTransferProgress(1024, 0, 1000)).toEqual({
    percent: 0,
    speedBytesPerSecond: 1024,
    etaSeconds: null
  });
});
