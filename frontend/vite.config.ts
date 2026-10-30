import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5193,
    strictPort: true,
    fs: {
      strict: true,
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 5192,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    target: "es2022",
  },
});
