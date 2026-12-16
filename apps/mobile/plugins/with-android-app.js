const { AndroidConfig, withAndroidManifest, withAndroidStyles, withAndroidColors, withAndroidColorsNight } = require("expo/config-plugins");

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

// Use the app icon instead of the template's placeholder while JS hydrates.
// The full-screen welcome transition still runs only after authentication.
module.exports = function withAndroidApp(config) {
  config = withAndroidManifest(config, withHardware);
  for (const [withColors, value] of [[withAndroidColors, "#FFFFFF"], [withAndroidColorsNight, "#212121"]]) {
    config = withColors(config, (config) => {
      config.modResults = AndroidConfig.Colors.assignColorValue(config.modResults, {
        name: "ocira_launch_background", value
      });
      return config;
    });
  }
  return withAndroidStyles(config, (config) => {
    const parent = { name: "Theme.App.SplashScreen" };
    const items = {
      "android:windowBackground": "@color/ocira_launch_background",
      "android:windowSplashScreenBackground": "@color/ocira_launch_background",
      "android:windowSplashScreenAnimatedIcon": "@mipmap/ic_launcher_foreground"
    };
    for (const [name, value] of Object.entries(items)) {
      config.modResults = AndroidConfig.Styles.assignStylesValue(config.modResults, {
        add: true, name, value, parent
      });
    }
    return config;
  });
};
