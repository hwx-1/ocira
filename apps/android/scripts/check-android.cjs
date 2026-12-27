// Check the generated native project, not just the Expo configuration. This
// catches plugins silently dropping an option during a future SDK upgrade.
const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { execFileSync } = require("node:child_process");
const { AndroidConfig, XML } = require("expo/config-plugins");
const app = resolve(__dirname, "../android/app");
const main = resolve(app, "src/main");
const config = require("../app.config.js")({ config: require("../app.json").expo });

async function check() {
  const autolinking = JSON.parse(execFileSync(process.execPath, [
    require.resolve("expo-modules-autolinking/bin/expo-modules-autolinking"), "resolve", "--platform", "android", "--json"
  ], { cwd: resolve(__dirname, ".."), encoding: "utf8" }));
  assert.ok(autolinking.modules.some((module) => module.packageName === "ocira-documents" &&
    module.projects?.some((project) => project.modules?.some(({ classifier }) =>
      classifier === "com.ocira.documents.OciraDocumentsModule"))), "Android document reader is not linked");
  const gradle = readFileSync(resolve(app, "build.gradle"), "utf8");
  const { Manifest } = AndroidConfig;
  const xml = await Manifest.readAndroidManifestAsync(resolve(main, "AndroidManifest.xml"));
  const application = Manifest.getMainApplicationOrThrow(xml);
  const activity = Manifest.getMainActivityOrThrow(xml);
  assert.equal(config.android.package, "com.ocira.android");
  assert.match(gradle, /applicationId\s+['"]com\.ocira\.android['"]/);
  assert.equal(application.$["android:allowBackup"], "false");
  assert.equal(application.$["android:enableOnBackInvokedCallback"], "true");
  assert.equal(application.$["android:dataExtractionRules"], "@xml/secure_store_data_extraction_rules");
  assert.equal(activity.$["android:windowSoftInputMode"], "adjustResize");
  assert.equal(activity.$["android:launchMode"], "singleTask");
  assert.ok(activity["intent-filter"].some((filter) =>
    filter.data?.some((entry) => entry.$["android:scheme"] === "ocira")
  ), "Missing ocira:// intent");
  const permissions = new Map(xml.manifest["uses-permission"]
    .filter((entry) => entry.$["tools:node"] !== "remove")
    .map(({ $ }) => [$["android:name"].replace(/^android\.permission\./, ""), $]));
  for (const name of ["INTERNET", "RECORD_AUDIO", "CAMERA", "POST_NOTIFICATIONS"]) {
    assert.ok(permissions.has(name), "Missing permission " + name);
  }
  for (const name of ["SYSTEM_ALERT_WINDOW", "READ_EXTERNAL_STORAGE", "READ_MEDIA_IMAGES", "MANAGE_EXTERNAL_STORAGE"]) {
    assert.ok(!permissions.has(name), "Unexpected permission " + name);
  }
  assert.equal(permissions.get("WRITE_EXTERNAL_STORAGE")?.["android:maxSdkVersion"], "28");
  for (const feature of ["camera", "camera.autofocus", "microphone"]) {
    const match = xml.manifest["uses-feature"].find(({ $ }) => $["android:name"] === "android.hardware." + feature);
    assert.equal(match?.$["android:required"], "false", feature + " must be optional");
  }
  assert.ok(xml.manifest.queries.some((query) => query.intent?.some((intent) =>
    intent.action?.some(({ $ }) => $["android:name"] === "android.speech.RecognitionService")
  )), "Speech recognition package visibility");
  const styles = await XML.readXMLAsync({ path: resolve(main, "res/values/styles.xml") });
  const launch = AndroidConfig.Styles.getStylesGroupAsObject(styles, { name: "Theme.App.SplashScreen" });
  assert.equal(launch?.windowSplashScreenAnimatedIcon, "@drawable/splashscreen_logo");
  assert.equal(launch?.windowSplashScreenBackground, "@color/splashscreen_background");
  for (const density of ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
    assert.ok(existsSync(resolve(main, "res/drawable-" + density + "/splashscreen_logo.png")));
  }
  for (const [folder, expected] of [["values", "#FCFCFF"], ["values-night", "#131421"]]) {
    const colors = await XML.readXMLAsync({ path: resolve(main, "res", folder, "colors.xml") });
    assert.equal(colors.resources.color.find(({ $ }) => $.name === "splashscreen_background")?._, expected);
  }
  const strings = await XML.readXMLAsync({ path: resolve(main, "res/values/strings.xml") });
  assert.equal(strings.resources.string.find(({ $ }) => $.name === "expo_system_ui_user_interface_style")?._, "automatic");
  assert.equal(Manifest.getMainApplicationMetaDataValue(xml,
    "com.google.firebase.messaging.default_notification_channel_id"), "ocira-tasks");
  const services = resolve(app, "google-services.json");
  if (config.extra.androidRemoteNotifications) {
    const clients = JSON.parse(readFileSync(services, "utf8")).client;
    assert.ok(clients?.some(({ client_info }) =>
      client_info?.android_client_info?.package_name === config.android.package
    ), "FCM has no Android client for " + config.android.package);
    assert.match(gradle, /apply plugin: ['"]com\.google\.gms\.google-services['"]/);
  } else {
    assert.ok(!existsSync(services) && !gradle.includes("com.google.gms.google-services"),
      "Stale FCM setup: regenerate android/ from a clean checkout");
  }
  console.log("Android native configuration verified: " + config.android.package +
    (config.extra.androidRemoteNotifications ? " (FCM enabled)" : " (local notifications)"));
}

check().catch((error) => { console.error(error); process.exitCode = 1; });
