import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const native = createRequire(import.meta.url);

// Exercise the real JS adapters with the same method shapes as the native
// modules. Keep the cache local to module loading, including on assertion errors.
function loadWith<T>(file: string, mocks: Record<string, unknown>): T {
  const cache = native.cache;
  const files = [file, ...Object.keys(mocks)].map((name) => native.resolve(name));
  const previous = files.map((key) => cache[key]);
  try {
    delete cache[files[0]];
    for (const [name, exports] of Object.entries(mocks)) {
      const key = native.resolve(name);
      cache[key] = { id: key, filename: key, loaded: true, exports } as NodeModule;
    }
    return native(file) as T;
  } finally {
    files.forEach((key, index) => {
      if (previous[index]) cache[key] = previous[index];
      else delete cache[key];
    });
  }
}

function loadPush(os: string, extra = {}, granted = false) {
  const calls: string[] = [];
  const content: unknown[] = [];
  const adapter = loadWith<typeof import("../push")>("../push.ts", {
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

test("Android: create the same channel before permission, local-only build never contacts FCM", async () => {
  const push = loadPush("android");
  const probe = await push.getPushState();
  assert.equal(probe.permission, "undetermined");
  assert.deepEqual(push.calls, ["channel:ocira-tasks", "read"]);
  const enabled = await push.setupPush();
  assert.equal(enabled.permission, "granted");
  assert.equal(enabled.remote, false);
  assert.match(enabled.remoteMessage!, /FCM/);
  assert.deepEqual(push.calls, ["channel:ocira-tasks", "read", "read", "ask"]);
  await push.notifyLocal("完成", "任务", { taskId: "abc" });
  assert.deepEqual(push.content, [{
    content: { title: "完成", body: "任务", data: { taskId: "abc" } },
    trigger: { channelId: "ocira-tasks" }
  }]);
});

test("Android: FCM registration does not require iOS APNs", async () => {
  const push = loadPush("android", { androidRemoteNotifications: true }, true);
  const result = await push.getPushState();
  assert.equal(result.remote, true);
  assert.equal(result.token, "test-token");
  assert.deepEqual(push.calls, ["channel:ocira-tasks", "read", "token"]);
});

test("iOS: Android FCM configuration never opts into APNs or an Android channel", async () => {
  const push = loadPush("ios", { androidRemoteNotifications: true }, true);
  const result = await push.getPushState();
  assert.equal(result.remote, false);
  assert.match(result.remoteMessage!, /APNs/);
  await push.notifyLocal("完成", "任务");
  assert.deepEqual(push.calls, ["read"]);
  assert.deepEqual(push.content, [{ content: { title: "完成", body: "任务", data: {} }, trigger: null }]);
});

test("Android: use the system picker without reading the entire photo library; enforce the last slot", async () => {
  const attachments = loadWith<typeof import("../attachments")>("../attachments.ts", {
    "react-native": { Platform: { OS: "android" } },
    "expo-image-picker": {
      requestMediaLibraryPermissionsAsync() { throw new Error("Must not request broad storage access"); },
      async launchImageLibraryAsync(options: { selectionLimit: number }) {
        assert.equal(options.selectionLimit, 1);
        return { canceled: false, assets: [
          { uri: "content://photos/1", base64: "YQ==" }, { uri: "content://photos/2", base64: "Yg==" }
        ] };
      }
    }
  });
  const images = await attachments.pickTaskImages(3);
  assert.equal(images.length, 1);
  assert.equal(images[0].uri, "content://photos/1");
  assert.equal(images[0].size, 1);
  await assert.rejects(attachments.pickTaskImages(4), /最多/);
});

function voiceFixture(version: number, permission: Promise<{ granted: boolean }>) {
  let lifecycle = (_state: string) => {};
  let currentState = "active";
  let aborts = 0;
  const starts: { continuous: boolean; addsPunctuation: boolean }[] = [];
  const cleanups: (() => void)[] = [];
  const { useVoiceInput } = loadWith<typeof import("../use-voice-input")>("../use-voice-input.ts", {
    "react-native": {
      Platform: { OS: "android", Version: version },
      AppState: {
        get currentState() { return currentState; },
        addEventListener(_: string, onState: (state: string) => void) {
          lifecycle = onState;
          return { remove: () => { lifecycle = () => {}; } };
        }
      }
    },
    "expo-speech-recognition": {
      ExpoSpeechRecognitionModule: {
        requestPermissionsAsync: () => permission,
        isRecognitionAvailable: () => true,
        start: (options: typeof starts[number]) => starts.push(options),
        abort: () => { aborts++; }
      },
      useSpeechRecognitionEvent() {}
    },
    "expo-haptics": { ImpactFeedbackStyle: { Light: "light" }, async impactAsync() {} },
    react: {
      useState: (value: unknown) => [value, () => {}],
      useRef: (current: unknown) => ({ current }),
      useCallback: (fn: unknown) => fn,
      useEffect(fn: () => void | (() => void)) {
        const cleanup = fn();
        if (cleanup) cleanups.push(cleanup);
      }
    }
  });
  const input = useVoiceInput({ value: "", onChangeText() {} });
  return {
    input, starts,
    aborts: () => aborts,
    background: () => { currentState = "background"; lifecycle(currentState); },
    resume: () => { currentState = "active"; lifecycle(currentState); },
    unmount: () => cleanups.forEach((fn) => fn())
  };
}

test("Android: pending microphone permission cannot open a recorder after leaving the activity", async () => {
  let allow!: () => void;
  const voice = voiceFixture(35, new Promise((resolve) => { allow = () => resolve({ granted: true }); }));
  const pending = voice.input.start();
  voice.background();
  allow();
  await pending;
  assert.equal(voice.starts.length, 0);
  voice.unmount();
});

test("Android: a permission dialog can pause the activity before the onResume permission callback", async () => {
  let allow!: () => void;
  const voice = voiceFixture(35, new Promise((resolve) => { allow = () => resolve({ granted: true }); }));
  const pending = voice.input.start();
  voice.background();
  voice.resume();
  allow();
  await pending;
  assert.equal(voice.starts.length, 1);
  voice.unmount();
  assert.equal(voice.aborts(), 1);
});

test("Android: segmented dictation starts once on Android 13+, stops on background, degrades on 12", async () => {
  for (const version of [32, 33]) {
    const voice = voiceFixture(version, Promise.resolve({ granted: true }));
    await Promise.all([voice.input.start(), voice.input.start()]);
    assert.equal(voice.starts.length, 1);
    assert.equal(voice.starts[0].continuous, version >= 33);
    assert.equal(voice.starts[0].addsPunctuation, version >= 33);
    voice.background();
    voice.unmount();
    assert.equal(voice.aborts(), 1);
  }
});

function notificationFixture(api: number) {
  const state = { importance: 2, attempts: 0, fallback: 0, failIntent: false, granted: true };
  const intents: unknown[] = [];
  const adapter = loadWith<typeof import("../push")>("../push.ts", {
    "react-native": {
      Platform: { OS: "android", Version: api },
      Linking: {
        async sendIntent(action: string, extras: unknown[]) {
          if (state.failIntent) throw new Error("Missing OEM intent");
          intents.push({ action, extras });
        },
        async openSettings() { state.fallback++; }
      }
    },
    "expo-constants": { expoConfig: { android: { package: "com.ocira.android" },
      extra: { androidRemoteNotifications: true, eas: { projectId: "fixture" } } } },
    "expo-notifications": {
      AndroidImportance: { HIGH: 6, NONE: 2 },
      AndroidNotificationVisibility: { PRIVATE: 2 },
      async setNotificationChannelAsync() {},
      async getNotificationChannelAsync(id: string) {
        assert.equal(id, "ocira-tasks");
        return { importance: state.importance };
      },
      async getPermissionsAsync() { return { granted: state.granted, canAskAgain: false }; },
      async requestPermissionsAsync() { throw new Error("Must not prompt for a system switch"); },
      async getExpoPushTokenAsync() {
        state.attempts++;
        return new Promise<never>(() => {});
      }
    }
  });
  return { ...adapter, state, intents };
}

test("Android: independently disabled task channel is not mistaken for permission or FCM success", async () => {
  const push = notificationFixture(33);
  assert.equal((await push.setupPush()).permission, "channel-blocked");
  assert.equal(push.state.attempts, 0);
  await push.openPushSettings("channel-blocked");
  assert.deepEqual(push.intents, [{
    action: "android.settings.CHANNEL_NOTIFICATION_SETTINGS",
    extras: [{ key: "android.provider.extra.APP_PACKAGE", value: "com.ocira.android" },
      { key: "android.provider.extra.CHANNEL_ID", value: "ocira-tasks" }]
  }]);
  push.state.importance = 5;
  assert.equal(await push.readPushPermission(), "granted");
  push.state.granted = false;
  assert.equal((await push.setupPush()).permission, "denied");
  push.state.failIntent = true;
  await push.openPushSettings("denied");
  assert.equal(push.state.fallback, 1);
  const legacy = notificationFixture(25);
  assert.equal(await legacy.readPushPermission(), "granted");
  await legacy.openPushSettings("granted");
  assert.equal(legacy.state.fallback, 1);
});

test("Android: FCM timeout falls back to online notifications and closes the spinner", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const push = notificationFixture(33);
  push.state.importance = 6;
  const pending = push.setupPush();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(push.state.attempts, 1);
  t.mock.timers.tick(8_000);
  const state = await pending;
  assert.equal(state.remote, false);
  assert.equal(state.permission, "granted");
  assert.match(state.remoteMessage!, /超时/);
});

test("Android: only explicitly selected content URIs reach the native reader; unknown sizes use actual bytes", async () => {
  const calls: unknown[] = [];
  const adapter = loadWith<typeof import("../picked-document.android")>("../picked-document.android.ts", {
    expo: { requireOptionalNativeModule: () => ({
      async preview(uri: string, text: boolean) {
        calls.push({ uri, text });
        if (uri.endsWith("offline")) throw new Error("provider disconnected");
        if (uri.endsWith("large")) throw { code: "ERR_DOCUMENT_TOO_LARGE" };
        return { size: 6, text: text ? "源码" : null };
      }
    }) }
  });
  assert.equal(adapter.copyPickedDocuments, false);
  const asset = { name: "main.ts", uri: "content://docs/document/selected" };
  assert.deepEqual(await adapter.readPickedDocument(asset, true), { size: 6, textContent: "源码" });
  assert.equal((await adapter.readPickedDocument(asset, false)).textContent, undefined);
  await assert.rejects(adapter.readPickedDocument({ ...asset, uri: "file:///other" }, true), /系统文件选择器/);
  await assert.rejects(adapter.readPickedDocument({ ...asset, size: 12 * 1024 * 1024 }, true), /10 MiB/);
  assert.equal(calls.length, 2);
  await assert.rejects(adapter.readPickedDocument({ ...asset, uri: "content://docs/document/offline" }, true), /无法读取/);
  await assert.rejects(adapter.readPickedDocument({ ...asset, uri: "content://docs/document/large", size: 2 }, true), /10 MiB/);
});

test("Android: chooser does not copy assets before checking limits or silently discard unreadable images", async () => {
  const nativeReader = {
    copyPickedDocuments: false,
    async readPickedDocument(asset: { uri: string }, text: boolean) {
      assert.equal(asset.uri, "content://docs/document/1");
      assert.equal(text, true);
      return { size: 6, textContent: "文档" };
    }
  };
  const media = loadWith<typeof import("../voice")>("../voice.ts", {
    "react-native": { Platform: { OS: "android", Version: 28 } },
    "../picked-document": nativeReader,
    "../attachments": { photoPickerPermission: async () => ({ granted: true }), imageBytesFromBase64: () => 1 },
    "expo-document-picker": { async getDocumentAsync(options: { multiple: boolean; copyToCacheDirectory: boolean }) {
      assert.equal(options.copyToCacheDirectory, false);
      return { canceled: false, assets: options.multiple
        ? [{}, {}, {}, {}] : [{ name: "test.md", uri: "content://docs/document/1" }] };
    } },
    "expo-image-picker": {
      async requestCameraPermissionsAsync() { return { granted: true }; },
      async launchCameraAsync() { throw { code: "ERR_USER_REJECTED_PERMISSIONS" }; },
      async launchImageLibraryAsync() { return { canceled: false, assets: [
        { uri: "file:///1.jpg", base64: "YQ==" }, { uri: "file:///2.jpg", base64: null }
      ] }; }
    }
  });
  assert.equal((await media.pickFilesFromDevice(3))[0].textContent, "文档");
  await assert.rejects(media.pickFilesFromDevice(2), /还能选择 2 个/);
  await assert.rejects(media.captureImageFromCamera(0), /相机与存储权限/);
  await assert.rejects(media.pickImagesFromLibrary(1), /本次未添加/);
});

test("Harmony and iOS: preserve text preview and metadata-only binary behavior", async () => {
  const { readPickedDocument, copyPickedDocuments } = await import("../picked-document");
  assert.equal(copyPickedDocuments, true);
  const asset = { name: "test.md", size: 6, uri: "data:text/plain;charset=utf-8,%E6%96%87%E6%A1%A3" };
  assert.equal((await readPickedDocument(asset, true)).textContent, "文档");
  assert.equal((await readPickedDocument(asset, false)).textContent, undefined);
});

test("Bot cue rechecks system permission and current pairing, without prompting or fetching tokens", async () => {
  const denied = loadPush("ios", {}, false);
  await denied.notifyLocal("Bot", "检查", {}, () => true);
  assert.deepEqual(denied.calls, ["read"]);
  assert.equal(denied.content.length, 0);
  const enabled = loadPush("android", {}, true);
  await enabled.notifyLocal("Bot", "检查", {}, () => false);
  assert.equal(enabled.content.length, 0);
  await enabled.notifyLocal("Bot", "检查", {}, () => true);
  assert.deepEqual(enabled.calls, ["channel:ocira-tasks", "read", "read"]);
  assert.equal(enabled.content.length, 1);
});
