import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// The API serves this build at /app/, so every asset URL must carry that base. Vercel serves it at
// the root, so the build takes UI_BASE=/ there and the links follow import.meta.env.BASE_URL.
export default defineConfig({
  plugins: [svelte()],
  base: process.env.UI_BASE || "/app/",
  server: { port: 5173 },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    // One CSS file and one JS file per entry: no waterfall on a cold cache.
    cssCodeSplit: false,
  },
});
