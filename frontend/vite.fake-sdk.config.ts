import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// The browser tests of the Anna edition: the fake SDK the page imports at the platform's address,
// and the page that sets up a test's data through the edition's own store. Built into the
// edition's test build, next to it (`emptyOutDir: false`).
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  plugins: [react()],
  publicDir: here("./e2e-anna/public"),
  // A library build leaves this to the bundler that would take it: here nothing comes after.
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  resolve: {
    alias: [
      { find: "@/data/edition", replacement: here("./src/data/anna/index.ts") },
      { find: "@", replacement: here("./src") },
    ],
  },
  build: {
    outDir: "dist-anna-e2e",
    emptyOutDir: false,
    // Its exports kept: the edition reads `AnnaAppRuntime` from it.
    lib: {
      entry: { sdk: here("./e2e-anna/sdk.ts"), seed: here("./e2e-anna/seed.ts") },
      formats: ["es"],
      fileName: (_format, name) => (name === "sdk" ? "static/anna-apps/_sdk/latest/index.js" : `e2e/${name}.js`),
    },
    rollupOptions: { output: { chunkFileNames: "e2e/[name]-[hash].js" } },
    chunkSizeWarningLimit: 4000,
  },
});
