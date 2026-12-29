type KeyboardRect = { screenY?: number; height: number; width?: number };

// The home indicator may already be reserved by the screen. A floating iPad
// keyboard doesn't cover the full bottom edge and shouldn't shrink the page.
export function keyboardOverlap(windowHeight: number, width: number, inset: number, rect?: KeyboardRect) {
  if (!rect || rect.height <= 0 || (rect.width && rect.width < width * .8)) return 0;
  const top = rect.screenY ?? windowHeight - rect.height;
  if (top + rect.height < windowHeight - 1) return 0;
  return Math.max(0, Math.min(rect.height, windowHeight - top) - inset);
}

export function nearEnd(content: number, viewport: number, offset: number, threshold: number) {
  return content - viewport - offset < threshold;
}
