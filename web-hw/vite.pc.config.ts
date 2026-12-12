import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  build: {
    lib: {
      entry: "src/pcBridge.ts",
      name: "BeatCutDualHW",
      formats: ["iife"],
      fileName: () => "dual_hw_bridge.js",
    },
    outDir: "../webui/static",
    emptyOutDir: false,
    sourcemap: false,
    target: "es2022",
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
