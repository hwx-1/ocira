type Frame = { screenY?: number; height: number; width?: number };

// On iOS onStart already reports the destination. Wait for the movement
// frames, and always settle onEnd, including a zero-duration keyboard change.
export function keyboardMovement(height: { value: number }) {
  const track = (event: { height: number }) => {
    "worklet";
    height.value = Math.max(0, event.height);
  };
  return { onMove: track, onInteractive: track, onEnd: track };
}

// iOS also sends frames for undocked iPad keyboards. The controller supplies
// the live offset, so use the destination frame only to classify the keyboard.
export function coversBottom(width: number, height: number, frame?: Frame) {
  if (!frame || frame.height <= 0) return true;
  if (frame.width && frame.width < width * .8) return false;
  return frame.screenY == null || frame.screenY + frame.height >= height - 1;
}

// Native movement events report the visible height in points, positive upwards.
export function keyboardPadding(height: number, reserved: number) {
  "worklet";
  return Math.max(0, height - reserved);
}

export function dockDisplacement(height: number, dockHeight: number) {
  "worklet";
  return Math.min(dockHeight, Math.max(0, height));
}
