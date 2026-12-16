// Execute the actual ArkTS RPC, vault and lifecycle code with SDK calls
// replaced at the module boundary. Device builds must still verify Huawei's
// implementations, prompts, ArkWeb origins and the ArkUI display lifecycle.
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { setTimeout as wait } from "node:timers/promises";
import { buildSync } from "esbuild";

const code = buildSync({
  stdin: {
    contents: `
      export { Bridge, ENTRY, isEntry } from "../entry/src/main/ets/bridge/Bridge.ets";
      export { inbox, lifecycle, navigationPath } from "../entry/src/main/ets/bridge/System.ets";
      export { invoke, listen } from "./src/bridge.ts";
    `,
    resolveDir: fileURLToPath(new URL("..", import.meta.url))
  },
  bundle: true, loader: { ".ets": "ts" }, resolveExtensions: [".ets", ".ts", ".js"],
  platform: "node", format: "cjs", external: ["@kit.*"], write: false
}).outputFiles[0].text;

function harness(t) {
  const module = { exports: {} };
  const window = {};
  const records = new Map();
  const published = [];
  let root;
  const preferences = {
    MAX_KEY_LENGTH: 1024,
    getPreferencesSync: () => ({
      getSync: (key, fallback) => records.get(key) ?? fallback,
      putSync: (key, value) => records.set(key, value),
      deleteSync: key => records.delete(key),
      hasSync: key => records.has(key),
      flush: async () => {}
    })
  };
  const cryptoFramework = {
    createRandom: () => ({ generateRandom: async n => ({ data: new Uint8Array(randomBytes(n)) }) }),
    createSymKeyGenerator: () => ({
      convertKey: async ({ data }) => ({ key: data.slice(), clearMem() { this.key.fill(0); } })
    }),
    CryptoMode: { ENCRYPT_MODE: true, DECRYPT_MODE: false },
    createCipher: () => ({
      async init(encrypt, key, { iv, aad, authTag }) {
        this.cipher = (encrypt ? createCipheriv : createDecipheriv)("aes-256-gcm", key.key, iv.data);
        this.cipher.setAAD(aad.data);
        if (!encrypt) this.cipher.setAuthTag(authTag.data);
        this.encrypt = encrypt;
      },
      async doFinal({ data }) {
        const parts = [this.cipher.update(data), this.cipher.final()];
        if (this.encrypt) parts.push(this.cipher.getAuthTag());
        return { data: new Uint8Array(Buffer.concat(parts)) };
      }
    })
  };
  const asset = {
    Tag: { ALIAS: 1, SECRET: 2, RETURN_TYPE: 3, ACCESSIBILITY: 4, CONFLICT_RESOLUTION: 5 },
    Accessibility: { DEVICE_FIRST_UNLOCKED: 1 }, ReturnType: { ALL: 1 },
    ConflictResolution: { THROW_ERROR: 1 }, ErrorCode: { NOT_FOUND: 1, DUPLICATED: 2 },
    async query() { return root ? [new Map([[2, root.slice()]])] : []; },
    async add(fields) {
      if (root) throw Object.assign(new Error("duplicate"), { code: 2 });
      root = fields.get(2).slice();
    }
  };
  const util = {
    generateRandomUUID: randomUUID,
    TextEncoder: { create: () => ({ encodeInto: text => new TextEncoder().encode(text) }) },
    TextDecoder: { create: () => ({ decodeToString: bytes => new TextDecoder().decode(bytes) }) },
    Base64Helper: class {
      async encodeToString(bytes) { return Buffer.from(bytes).toString("base64"); }
      decodeSync(text) { return new Uint8Array(Buffer.from(text, "base64")); }
    }
  };
  const kits = {
    "@kit.ArkTS": { url: { URL: { parseURL: s => new URL(s) } }, util },
    "@kit.ArkData": { preferences },
    "@kit.BasicServicesKit": { deviceInfo: { sdkApiVersion: 18 } },
    "@kit.CoreSpeechKit": {},
    "@kit.CoreFileKit": {},
    "@kit.MediaLibraryKit": {},
    "@kit.ImageKit": {},
    "@kit.ScanKit": {},
    "@kit.AssetStoreKit": { asset },
    "@kit.CryptoArchitectureKit": { cryptoFramework },
    "@kit.NotificationKit": { notificationManager: {
      isNotificationEnabled: async () => true,
      ContentType: { NOTIFICATION_CONTENT_BASIC_TEXT: 0 },
      publish: async data => published.push(data)
    } },
    "@kit.AbilityKit": { wantAgent: {
      getWantAgent: async payload => payload, OperationType: { START_ABILITY: 1 },
      WantAgentFlags: { CONSTANT_FLAG: 1, ONE_TIME_FLAG: 2 }
    } },
    "@kit.PushKit": { pushService: { async getToken() { throw new Error("TOKEN_SECRET"); } } }
  };
  new Function("module", "window", "require", code)(module, window, name => kits[name] ?? {});
  const { Bridge, ENTRY, invoke, ...rest } = module.exports;
  const controller = {
    current: ENTRY,
    getUrl() { return this.current; },
    async runJavaScript(js) { runInNewContext(js, { window }); return ""; }
  };
  const context = { abilityInfo: { bundleName: "com.ocira.harmony" } };
  window.ociraNative = new Bridge(context, controller, async () => "ocira-test");
  t.after(() => window.ociraNative.close());
  return { window, context, controller, invoke: (method, params) => invoke(method, params, 1500),
    published, records, kits, ...rest };
}

test("vault and proxy round-trip: oversized Unicode messages, no plaintext, AAD binds ciphertext to its key", async t => {
  const { invoke, records, window } = harness(t);
  const key = "myagent.cloud-session";
  const pair = "myagent.pairing.123";
  const value = "token-Π-\u2028-\u2029-💻".repeat(11000) + '");window.leak=true;//';
  await invoke("secure.set", { key, value });
  assert.equal(JSON.stringify(records.get(key)).includes("token-"), false);
  assert.equal(await invoke("secure.get", { key }), value);
  assert.equal(window.leak, undefined);
  assert.equal(window.__ociraParts, undefined);
  records.set("myagent.pref.server-url", '"https://elsewhere.invalid"');
  await assert.rejects(invoke("secure.get", { key }));
  records.delete("myagent.pref.server-url");
  records.set(pair, records.get(key));
  await assert.rejects(invoke("secure.get", { key: pair }));
  await assert.rejects(invoke("prefs.get", { key }));
  await invoke("secure.remove", { key });
  assert.equal(await invoke("secure.get", { key }), null);
});

test("arbitrary navigations and network capabilities cannot inherit the bridge", async t => {
  const { invoke, controller, records, isEntry, navigationPath } = harness(t);
  assert.equal(isEntry("https://ocira.invalid/web/index.html#tasks"), true);
  assert.equal(isEntry("https://evil.invalid/https://ocira.invalid/web/index.html"), false);
  assert.equal(navigationPath("ocira://task/abc-123?do=delete"), "/task/abc-123");
  assert.equal(navigationPath("ocira:///computer"), "/computer");
  for (const link of ["https://tasks", "ocira://task/../admin", "ocira://task/a%2Fb", "ocira://terminal/run/x",
    "ocira://javascript:alert(1)", "ocira://claim/secret"]) assert.equal(navigationPath(link), null, link);
  await assert.rejects(invoke("prefs.set", { key: "myagent.pref.server-url", value: '"http://example.org"' }));
  await assert.rejects(invoke("browser.open", { url: "javascript:alert(1)" }));
  await assert.rejects(invoke("files.read", { path: "/etc/passwd" }));
  controller.current = "https://example.org/";
  const pending = invoke("prefs.set", { key: "myagent.pref.any", value: "bad" });
  await wait(8);
  assert.equal(records.has("myagent.pref.any"), false);
  await assert.rejects(pending, /超时/);
});

test("Push Kit failure leaves local notifications working; cold and warm tap delivery is single-use", async t => {
  const { inbox, context, listen, invoke, published } = harness(t);
  const seen = [];
  listen("notification", data => seen.push(data));
  listen("deeplink", data => seen.push(data));
  await assert.rejects(invoke("notification.token"), error => !error.message.includes("TOKEN_SECRET"));
  await invoke("notification.publish", { title: "Ocira", body: "任务完成", data: { taskId: "task-a" } });
  const tap = published[0].wantAgent.wants[0];
  inbox.receive(context, tap);
  assert.equal(seen.length, 0);
  await invoke("ready");
  inbox.receive(context, tap);
  inbox.receive(context, { parameters: { type: "approval.required", taskId: "task-b", approvalId: "confirm", run: "bad" } });
  inbox.receive(context, { uri: "ocira://terminals" });
  inbox.receive(context, { parameters: { type: "task.finished", taskId: "test/../injected" } });
  await wait(8);
  assert.deepEqual(structuredClone(seen), [{ taskId: "task-a" }, { type: "approval.required", taskId: "task-b", approvalId: "confirm" }, "/terminals"]);
});

test("voice abort during engine creation releases the microphone and suppresses stale transcript", async t => {
  const { kits, listen, invoke, lifecycle } = harness(t);
  const events = [];
  let resolveEngine;
  let shutdown = 0;
  const speechKit = kits["@kit.CoreSpeechKit"];
  speechKit.speechRecognizer = { createEngine: () => new Promise(resolve => { resolveEngine = resolve; }) };
  listen("speech.end", () => events.push("end"));
  listen("speech.result", () => events.push("result"));
  const pending = invoke("speech.start", { lang: "zh-CN" });
  await wait(10);
  lifecycle.update(false);
  resolveEngine({ shutdown() { shutdown++; } });
  await pending;
  assert.equal(shutdown, 1);
  assert.deepEqual(events, ["end"]);
});

test("system pickers only return granted files; caps, EXIF orientation, scale and resource release", async t => {
  const { kits, invoke } = harness(t);
  const bytes = new TextEncoder().encode("中文文档".repeat(30000));
  const calls = [];
  let size = bytes.length;
  let cursor = 0;
  let reads = 0;
  const fs = {
    OpenMode: { READ_ONLY: 0 },
    async open(uri) {
      assert.equal(uri, "file://granted");
      return { fd: 47 };
    },
    async read(fd, buffer, options) {
      cursor += options?.offset || 0;
      const piece = bytes.slice(cursor, cursor + Math.min(4001, buffer.byteLength));
      new Uint8Array(buffer).set(piece);
      cursor += piece.length;
      reads++;
      return piece.length;
    },
    async close() { calls.push("close"); },
    async stat() { return { size }; }
  };
  const select = async opts => {
    assert.equal(opts.maxSelectNumber, 4);
    return ["file://granted"];
  };
  Object.assign(kits["@kit.CoreFileKit"], {
    fileIo: fs, fileUri: { FileUri: class { name = "example.md"; } },
    picker: { DocumentViewPicker: class { select = select; } }
  });
  const [doc] = await invoke("pick.files", { limit: 200, path: "/etc/passwd" });
  assert.equal(doc.size, bytes.length);
  assert.ok(reads > 1, "simulated provider split the UTF-8 file across short reads");
  const preview = Buffer.from(doc.base64, "base64");
  assert.ok(preview.length <= 96_008);
  assert.equal(preview.toString().slice(0, 32_000), "中文文档".repeat(8000));
  assert.ok(preview.toString().length > 32_000, "shared truncation label still applies");
  assert.equal(doc.mimeType, "text/plain");
  assert.equal(Object.hasOwn(doc, "uri"), false);
  size = 10 * 1024 * 1024 + 1;
  await assert.rejects(invoke("pick.files", { limit: 4 }), /10 MB/);
  kits["@kit.MediaLibraryKit"].photoAccessHelper = {
    PhotoViewMIMETypes: { IMAGE_TYPE: 1 },
    PhotoViewPicker: class { async select() { return { photoUris: ["file://granted"] }; } }
  };
  kits["@kit.ImageKit"].image = {
    PropertyKey: { ORIENTATION: "orientation" },
    createImageSource: () => ({
      getImageInfo: async () => ({ size: { width: 6144, height: 4096 } }),
      getImageProperty: async () => "Right-top",
      createPixelMap: async ({ desiredSize }) => {
        assert.deepEqual(desiredSize, { width: 3072, height: 2048 });
        return { async rotate(angle) { calls.push(angle); }, async release() { calls.push("map"); } };
      },
      async release() { calls.push("source"); }
    }),
    createImagePacker: () => ({
      async packToData(map, options) {
        assert.deepEqual(options, { format: "image/jpeg", quality: 72 });
        return new Uint8Array([255, 216, 255, 217]).buffer;
      },
      async release() { calls.push("packer"); }
    })
  };
  const [photo] = await invoke("pick.images");
  assert.equal(photo.mimeType, "image/jpeg");
  assert.deepEqual(calls, ["close", "close", 90, "packer", "map", "source", "close"]);
});

test("dismissed Scan Kit request is not confused with a pairing link; real errors are sanitized", async t => {
  const { kits, invoke } = harness(t);
  const scan = kits["@kit.ScanKit"];
  scan.scanCore = { ScanType: { QR_CODE: 11 } };
  scan.scanBarcode = { startScanForResult: async () => { throw { code: 1000500002 }; } };
  assert.equal(await invoke("scan"), null);
  scan.scanBarcode.startScanForResult = async () => { throw new Error("device-private-data"); };
  await assert.rejects(invoke("scan"), error => !error.message.includes("device-private-data"));
  scan.scanBarcode.startScanForResult = async () => ({ originalValue: "pairing-link" });
  assert.equal(await invoke("scan"), "pairing-link");
});


test("ready restores foreground, keyboard has a single subscription, theme follows app and close detaches", async t => {
  const { context, window, invoke, lifecycle, listen } = harness(t);
  const events = [];
  const themes = [];
  let subscriptions = 0;
  let keyboard;
  const mainWindow = {
    on(name, listener) {
      assert.equal(name, "keyboardHeightChange");
      subscriptions++;
      keyboard = listener;
    },
    off(name, listener) {
      assert.equal(name, "keyboardHeightChange");
      assert.equal(listener, keyboard);
      subscriptions--;
    },
    async setWindowSystemBarProperties(data) { themes.push(data); }
  };
  context.windowStage = { getMainWindowSync: () => mainWindow };
  lifecycle.update(false);
  await wait(4);
  listen("app.state", state => events.push(state));
  listen("keyboard.visible", shown => events.push(shown));
  await invoke("ready");
  assert.deepEqual(events, ["background"]);
  await assert.rejects(invoke("speech.start"), /前台/);
  lifecycle.update(true);
  keyboard(560);
  keyboard(0);
  await invoke("app.theme", { value: "dark" });
  await invoke("app.theme", { value: "light" });
  assert.deepEqual(events, ["background", "active", true, false]);
  assert.deepEqual(themes.map(x => [x.statusBarColor, x.statusBarContentColor]), [
    ["#212121", "#ffffff"], ["#ffffff", "#000000"]
  ]);
  await invoke("ready");
  assert.equal(subscriptions, 1);
  window.ociraNative.close();
  assert.equal(subscriptions, 0);
});

test("binary documents only cross as metadata and all selected handles close", async t => {
  const { kits, invoke } = harness(t);
  let reads = 0;
  let closes = 0;
  Object.assign(kits["@kit.CoreFileKit"], {
    fileIo: {
      OpenMode: { READ_ONLY: 0 }, open: async () => ({ fd: 47 }),
      read() { reads++; throw new Error("unexpected binary read"); },
      stat: async () => ({ size: 10 * 1024 * 1024 }), close: async () => { closes++; }
    },
    fileUri: { FileUri: class { name = "project.pdf"; } },
    picker: { DocumentViewPicker: class { async select() { return Array(4).fill("file://granted"); } } }
  });
  const docs = await invoke("pick.files");
  assert.equal(docs.length, 4);
  assert.equal(closes, 4);
  assert.equal(reads, 0);
  assert.equal(docs.every(d => d.size === 10 * 1024 * 1024 && d.base64 === "" && d.mimeType === "application/pdf"), true);
});

test("camera denial survives refresh on 18; 20+ recognizes system-only and reset permission states", async t => {
  const { invoke, context, kits } = harness(t);
  let granted = false;
  let prompts = 0;
  let status = -1;
  context.applicationInfo = { accessTokenId: 12 };
  kits["@kit.AbilityKit"].abilityAccessCtrl = {
    GrantStatus: { PERMISSION_GRANTED: 0 },
    PermissionStatus: { DENIED: -1, GRANTED: 0, NOT_DETERMINED: 1, RESTRICTED: 3 },
    createAtManager: () => ({
      async checkAccessToken() { return granted ? 0 : -1; },
      getSelfPermissionStatus: () => status,
      async requestPermissionsFromUser() { prompts++; return { authResults: [-1] }; }
    })
  };
  const check = () => invoke("permissions.check", { name: "camera" });
  assert.equal((await check()).canAskAgain, true);
  await invoke("permissions.request", { name: "camera" });
  assert.equal((await check()).canAskAgain, false);
  assert.equal(prompts, 1);
  granted = true;
  assert.equal((await check()).granted, true);
  granted = false;
  kits["@kit.BasicServicesKit"].deviceInfo.sdkApiVersion = 20;
  assert.equal((await check()).canAskAgain, false);
  status = 1;
  assert.equal((await check()).canAskAgain, true);
  assert.equal(prompts, 1);
});
