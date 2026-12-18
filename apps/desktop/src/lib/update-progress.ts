const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;

/** 更新下载进度里展示的体积（1024 进制，保留一位小数直到达到三位数） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 ? Math.round(value) : value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${BYTE_UNITS[unit]}`;
}

/** 剩余时间：不足一分钟显示秒，否则显示 分m 秒s */
export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "";
  const seconds = Math.ceil(totalSeconds);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

export interface TransferProgress {
  percent: number;
  speedBytesPerSecond: number;
  etaSeconds: number | null;
}

export function computeTransferProgress(done: number, total: number, elapsedMs: number): TransferProgress {
  const elapsedSeconds = Math.max(elapsedMs, 0) / 1000;
  const speedBytesPerSecond = elapsedSeconds > 0 ? done / elapsedSeconds : 0;
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((done / total) * 100))) : 0;
  const etaSeconds =
    total > 0 && speedBytesPerSecond > 0 ? Math.max(0, total - done) / speedBytesPerSecond : null;
  return { percent, speedBytesPerSecond, etaSeconds };
}
