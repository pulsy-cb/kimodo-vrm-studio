import { resolve } from "node:path";
import { defineConfig } from "vite";

/** Library build of the interaction system: `npm run build:lib` -> dist-lib/kimodo-interaction.js (+ .d.ts). */
export default defineConfig({
  publicDir: false,
  build: {
    outDir: "dist-lib",
    emptyOutDir: true,
    sourcemap: true,
    target: "es2022",
    lib: {
      entry: resolve(__dirname, "src/interactionApi.ts"),
      formats: ["es"],
      fileName: () => "kimodo-interaction.js",
    },
    rollupOptions: {
      // The host studio provides Three.js (single shared instance); @pixiv/three-vrm is bundled so hosts without it in their importmap work out of the box.
      external: ["three", /^three\//],
    },
  },
});
