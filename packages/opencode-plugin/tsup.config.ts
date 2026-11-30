import { defineConfig } from "tsup"

export default defineConfig({
  entry: ["src/index.ts", "src/presence.ts", "src/tui.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: false,
  noExternal: [/@repo\/protocol/, /@repo\/core/],
  external: [
    "@opencode-ai/plugin",
    "@opencode-ai/sdk",
    "@opencode-ai/sdk/v2",
    "@opencode/plugin",
    "@opencode/plugin/tui",
    "@opencode/client",
    "@opencode/client/service",
    "node-notifier",
  ],
  outDir: "dist",
})
