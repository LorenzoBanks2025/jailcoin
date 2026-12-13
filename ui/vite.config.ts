import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// The API serves this build at /app/, so every asset URL must carry that base.
export default defineConfig({
  plugins: [svelte()],
  base: "/app/",
  server: { port: 5173 },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    // One CSS file and one JS file per entry: no waterfall on a cold cache.
    cssCodeSplit: false,
  },
});
