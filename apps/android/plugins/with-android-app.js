const { withAndroidManifest } = require("expo/config-plugins");

// CAMERA and RECORD_AUDIO imply hardware requirements on Google Play. The rest
// of Ocira still works on tablets with no rear camera or microphone.
function withHardware(config) {
  const manifest = config.modResults.manifest;
  const features = manifest["uses-feature"] ??= [];
  for (const name of ["android.hardware.camera", "android.hardware.camera.autofocus", "android.hardware.microphone"]) {
    const existing = features.find((item) => item.$["android:name"] === name);
    if (existing) existing.$["android:required"] = "false";
    else features.push({ $: { "android:name": name, "android:required": "false" } });
  }

  // expo-image-picker only requests this for camera intents before Android 10.
  const write = manifest["uses-permission"]?.find((entry) =>
    entry.$["android:name"] === "android.permission.WRITE_EXTERNAL_STORAGE"
  );
  if (write) {
    write.$["android:maxSdkVersion"] = "28";
    write.$["tools:replace"] = "android:maxSdkVersion";
  }
  return config;
}

// expo-splash-screen owns the launch theme and night resources on both platforms.
module.exports = function withAndroidApp(config) {
  return withAndroidManifest(config, withHardware);
};
