/** App copy for a permission that can only be enabled from device settings. */
export type PermissionNotice = "photos" | "camera" | "voice";

const listeners = new Set<(notice: PermissionNotice) => void>();

export function showPermissionNotice(notice: PermissionNotice) {
  for (const listener of listeners) listener(notice);
}

export function subscribePermissionNotice(listener: (notice: PermissionNotice) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
