// Inspect the outputs of prebuild and native module resolution without signing.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const cwd = resolve(__dirname, "..");
const run = (command, args) => execFileSync(command, args, { cwd, encoding: "utf8" });
const plist = file => JSON.parse(run("plutil", ["-convert", "json", "-o", "-", "ios/ocira/" + file]));
const info = plist("Info.plist");
const project = readFileSync(resolve(cwd, "ios/ocira.xcodeproj/project.pbxproj"), "utf8");
assert.match(project, /PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?com\.ocira\.ios"?;/);
assert.equal(info.CFBundleDisplayName, "Ocira");
assert.ok(info.CFBundleURLTypes.some(entry => entry.CFBundleURLSchemes.includes("ocira")));
assert.equal(info.UIUserInterfaceStyle, "Automatic");
assert.equal(info.UILaunchStoryboardName, "SplashScreen");
assert.ok(existsSync(resolve(cwd, "ios/ocira/SplashScreen.storyboard")));
for (const permission of ["Camera", "Microphone", "SpeechRecognition", "PhotoLibrary"]) {
  assert.ok(info["NS" + permission + "UsageDescription"]?.trim(), "Missing " + permission + " usage description");
}
const entitlements = plist("ocira.entitlements");
assert.equal(Boolean(entitlements["aps-environment"]), process.env.OCIRA_IOS_APNS === "1", "APNs configuration mismatch");
const icons = resolve(cwd, "ios/ocira/Images.xcassets/AppIcon.appiconset");
const icon = JSON.parse(readFileSync(resolve(icons, "Contents.json"), "utf8")).images
  .find(image => image.platform === "ios" && image.size === "1024x1024");
assert.ok(icon?.filename, "Missing iOS app icon");
const properties = run("sips", ["-g", "pixelHeight", "-g", "pixelWidth", "-g", "hasAlpha", resolve(icons, icon.filename)]);
assert.match(properties, /pixelHeight: 1024\b/);
assert.match(properties, /pixelWidth: 1024\b/);
assert.match(properties, /hasAlpha: no\b/);
run("xcrun", ["swiftc", "-frontend", "-parse", "ios/ocira/AppDelegate.swift", "ios/ocira/SceneDelegate.swift"]);
const { modules } = JSON.parse(run(process.execPath, [
  require.resolve("expo-modules-autolinking/bin/expo-modules-autolinking"), "resolve", "--platform", "apple", "--json"
]));
for (const name of ["camera", "image-picker", "document-picker", "haptics", "secure-store",
  "notifications", "speech-recognition", "splash-screen"]) {
  assert.ok(modules.some(m => m.packageName === "expo-" + name && m.pods?.length), "Missing iOS module expo-" + name);
}
const { dependencies } = JSON.parse(run(process.execPath, [
  require.resolve("expo-modules-autolinking/bin/expo-modules-autolinking"), "react-native-config", "--platform", "ios", "--json"
]));
for (const name of ["react-native-keyboard-controller", "react-native-reanimated"]) {
  assert.ok(dependencies[name]?.platforms?.ios?.podspecPath, "Missing native iOS dependency " + name);
}
console.log("iOS project, icon, permissions, Swift syntax and Expo module resolution verified.");
