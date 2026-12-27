import { createRequire } from "node:module";
import { resolve } from "node:path";

const shared = createRequire(import.meta.url);
const app = createRequire(resolve("package.json"));

// Native adapters and shared code each have an npm installation. Mock both,
// and reload the channel singleton for every permission scenario.
export function loadWith<T>(file: string, mocks: Record<string, unknown>): T {
  const cache = shared.cache;
  const modules = [file];
  if (file === "@/notifications/push") modules.push("@/notifications/push-platform", "@/notifications/expo-push");
  const previous = new Map<string, NodeModule | undefined>();
  try {
    for (const name of modules) {
      const key = app.resolve(name);
      previous.set(key, cache[key]);
      delete cache[key];
    }
    for (const [name, exports] of Object.entries(mocks)) {
      for (const key of new Set([app.resolve(name), shared.resolve(name)])) {
        previous.set(key, cache[key]);
        cache[key] = { id: key, filename: key, loaded: true, exports } as NodeModule;
      }
    }
    return app(file) as T;
  } finally {
    for (const [key, old] of previous) {
      if (old) cache[key] = old;
      else delete cache[key];
    }
  }
}

export function loadPush(os: string, extra = {}, granted = false) {
  const calls: string[] = [];
  const content: unknown[] = [];
  const adapter = loadWith<typeof import("@/notifications/push")>("@/notifications/push", {
    "react-native": { Platform: { OS: os } },
    "expo-constants": { expoConfig: { extra: { eas: { projectId: "fixture" }, ...extra } } },
    "expo-notifications": {
      AndroidImportance: { HIGH: 6 },
      AndroidNotificationVisibility: { PRIVATE: 2 },
      async setNotificationChannelAsync(id: string) { calls.push("channel:" + id); },
      async getPermissionsAsync() { calls.push("read"); return { granted, canAskAgain: true }; },
      async requestPermissionsAsync() { calls.push("ask"); return { granted: true }; },
      async getExpoPushTokenAsync() { calls.push("token"); return { data: "test-token" }; },
      async scheduleNotificationAsync(request: unknown) { content.push(request); }
    }
  });
  return { ...adapter, calls, content };
}
