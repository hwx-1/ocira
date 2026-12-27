import { build } from "esbuild";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const outdir = join(root, "../entry/src/main/resources/rawfile/web");
const manifest = JSON.parse(await readFile(join(root, "../AppScope/app.json5"), "utf8"));
// Resolve the shared sources against this lockfile, even if Metro's native
// dependencies also exist in packages/mobile-shared/node_modules. Never bundle two Reacts.
const alias = {
  "@shared": "../../../packages/mobile-shared",
  "@/notifications/push-platform": "./src/notifications/push-platform.ts",
  "@/theme/mono-font": "./src/theme/mono-font.ts",
  "@": "../../../packages/mobile-shared/src",
  "react": "./node_modules/react",
  "react-dom": "./node_modules/react-dom",
  "@noble/ciphers": "./node_modules/@noble/ciphers",
  "@noble/curves": "./node_modules/@noble/curves",
  "@noble/hashes": "./node_modules/@noble/hashes",
  "react-native": "./src/native.tsx",
  "react-native-safe-area-context": "./src/native.tsx",
  "react-native-svg": "./src/svg.tsx",
  "lucide-react-native": "lucide-react",
  "@react-native-async-storage/async-storage": "./src/preferences.ts",
  "expo-router": "./src/router.tsx",
  "expo-router/js-tabs": "./src/router.tsx",
  "expo/fetch": "./src/transport.ts",
  "expo-camera": "./src/media.tsx",
  "expo-document-picker": "./src/media.tsx",
  "expo-image-picker": "./src/media.tsx",
  "expo-speech-recognition": "./src/media.tsx",
  "expo-notifications": "./src/notifications/adapter.ts",
  "expo-status-bar": "./src/device.ts",
  "expo-clipboard": "./src/device.ts",
  "expo-constants": "./src/device.ts",
  "expo-crypto": "./src/device.ts",
  "expo-haptics": "./src/device.ts",
  "expo-secure-store": "./src/device.ts",
  "expo-web-browser": "./src/device.ts"
};

const result = await build({
  absWorkingDir: root,
  entryPoints: { app: "src/main.tsx" },
  outdir,
  alias,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome105",
  jsx: "automatic",
  tsconfigRaw: { compilerOptions: { jsx: "react-jsx" } },
  loader: { ".png": "dataurl", ".jpg": "dataurl" },
  minify: true,
  logOverride: { "import-is-undefined": "error" },
  legalComments: "eof",
  define: {
    "__DEV__": "false",
    "global": "globalThis",
    "__HARMONY_VERSION__": JSON.stringify(manifest.app.versionName),
    "__HARMONY_PUSH__": JSON.stringify(process.env.OCIRA_HARMONY_PUSH === "1"),
    "process.env.NODE_ENV": '"production"',
    // Gateway must match the native transport policy. Users can change it in Settings.
    "process.env.EXPO_PUBLIC_CLOUD_API_URL": "undefined",
    "process.env.EXPO_PUBLIC_EAS_PROJECT_ID": "undefined"
  },
  metafile: true,
  logLevel: "info"
});
await copyFile(join(root, "src/index.html"), join(outdir, "index.html"));
if (process.env.OCIRA_HARMONY_METAFILE) {
  await writeFile(process.env.OCIRA_HARMONY_METAFILE, JSON.stringify(result.metafile));
}
