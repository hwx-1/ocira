import { useEffect } from "react";
import { invoke } from "./bridge";

declare const __HARMONY_PUSH__: boolean;
declare const __HARMONY_VERSION__: string;
export default { deviceName: "HarmonyOS", expoConfig: { version: __HARMONY_VERSION__, extra: { enforceHttps: true, harmonyRemoteNotifications: __HARMONY_PUSH__ } } };

export const getItemAsync = (key: string) => invoke<string | null>("secure.get", { key });
export const setItemAsync = (key: string, value: string) => invoke("secure.set", { key, value });
export const deleteItemAsync = (key: string) => invoke("secure.remove", { key });

export const getStringAsync = () => invoke<string | null>("clipboard.get");
export async function setStringAsync(value: string): Promise<boolean> {
  await invoke("clipboard.set", { value });
  return true;
}
export const ImpactFeedbackStyle = { Light: "light" };
export const NotificationFeedbackType = { Success: "success" };
export const selectionAsync = () => invoke("haptic").catch(() => undefined);
export const impactAsync = selectionAsync;
export const notificationAsync = selectionAsync;

export function getRandomBytes(length: number) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function randomUUID() {
  // crypto.randomUUID may be unavailable under a rawfile scheme.
  const bytes = getRandomBytes(16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (b, i) =>
    ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0")
  ).join("");
}

export async function openBrowserAsync(url: string) {
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw new Error("不支持此链接");
  await invoke("browser.open", { url: parsed.href });
  return { type: "opened" };
}

// OAuth runs in the external browser. Only its owner can dismiss that window.
export const dismissBrowser = async () => {};

export function StatusBar({ style }: { style: "light" | "dark" }) {
  useEffect(() => {
    const mode = style === "light" ? "dark" : "light";
    document.documentElement.style.colorScheme = mode;
    void invoke("app.theme", { value: mode }).catch(() => {});
  }, [style]);
  return null;
}
