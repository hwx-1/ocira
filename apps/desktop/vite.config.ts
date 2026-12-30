import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      {
        find: /^@myagent\/protocol-sdk\/plugin-kernel$/,
        replacement: path.resolve(__dirname, "../../packages/protocol-sdk/src/plugin-kernel.ts")
      },
      {
        find: /^@myagent\/protocol-sdk$/,
        replacement: path.resolve(__dirname, "../../packages/protocol-sdk/src/index.ts")
      }
    ]
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"]
    }
  }
});
