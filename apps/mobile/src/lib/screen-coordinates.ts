/**
 * 手机截图点击 → 桌面逻辑坐标。
 * 截图可能按 aspectFit 显示，四周存在留白；必须先求实际图片矩形，再做归一化。
 */
export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function aspectFitRect(container: Size, image: Size): Rect | null {
  if (
    !Number.isFinite(container.width) ||
    !Number.isFinite(container.height) ||
    !Number.isFinite(image.width) ||
    !Number.isFinite(image.height) ||
    container.width <= 0 ||
    container.height <= 0 ||
    image.width <= 0 ||
    image.height <= 0
  ) {
    return null;
  }
  const scale = Math.min(container.width / image.width, container.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  return {
    x: (container.width - width) / 2,
    y: (container.height - height) / 2,
    width,
    height
  };
}

export function screenPointToDesktop(
  point: { x: number; y: number },
  container: Size,
  screenshot: { width: number; height: number; logicalWidth: number; logicalHeight: number }
): { x: number; y: number } | null {
  const rect = aspectFitRect(container, screenshot);
  if (!rect) return null;
  if (point.x < rect.x || point.y < rect.y || point.x > rect.x + rect.width || point.y > rect.y + rect.height) {
    return null;
  }
  const u = Math.min(1, Math.max(0, (point.x - rect.x) / rect.width));
  const v = Math.min(1, Math.max(0, (point.y - rect.y) / rect.height));
  const x = Math.min(screenshot.logicalWidth - 1, Math.max(0, Math.round(u * screenshot.logicalWidth)));
  const y = Math.min(screenshot.logicalHeight - 1, Math.max(0, Math.round(v * screenshot.logicalHeight)));
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) return null;
  return { x, y };
}
