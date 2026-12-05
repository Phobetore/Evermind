import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants } from "node:zlib";
import { defineConfig, loadEnv, type Plugin } from "vite";

// The repository's .env is where people set their ports, and the configuration
// takes only those from it. What Vite itself hands to the page is VITE_ names
// alone (`envPrefix` keeps its default), from the environment and the .env files
// in frontend/, never from this one, so nothing in the repository's file, the
// access password included, can end up in the built interface.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const src = (path = "") => fileURLToPath(new URL("./src" + path, import.meta.url));

/** Anna's shell sets the viewport and the colours of the page around the app, and describes the
 *  app itself: the page's own tags would fight it. */
const withoutShellTags: Plugin = {
  name: "evermind-without-shell-tags",
  transformIndexHtml: (html) =>
    html.replace(/[ \t]*<meta\s+name="(?:viewport|theme-color|description)"[^>]*>\r?\n?/g, ""),
};

/** The built page's main stylesheet, which Vite links in the head. */
const MAIN_SHEET = /[ \t]*<link rel="stylesheet"[^>]*href="[^"]*assets\/[^"]+\.css"[^>]*>\r?\n?/;

/** The main sheet moved to the end of the body: in the head, it would hold the first screen back
 *  until its own kilobytes had come, over a link they share with the script. There, it holds
 *  nothing above it, and the script, which waits for it, still never draws without it. */
export function mainSheetLast(html: string): string {
  const sheet = html.match(MAIN_SHEET);
  if (!sheet) return html;
  return html.replace(MAIN_SHEET, "").replace("</body>", `  ${sheet[0].trim()}\n  </body>`);
}

const firstScreenFirst: Plugin = {
  name: "evermind-first-screen-first",
  apply: "build",
  // After Vite has linked the sheet.
  transformIndexHtml: { order: "post", handler: mainSheetLast },
};

/** What is worth a Brotli copy: text, past a kilobyte. Fonts and pictures are compressed already. */
const BROTLI_WORTH = /\.(js|css|svg|html)$/;
const BROTLI_FROM_BYTES = 1024;

/** Beside each such file of the build, its Brotli copy at the strongest setting, which the server
 *  sends as it is to a browser that takes it (backend/app/ui.py): done once here, where the time
 *  costs nothing, rather than on each request. */
export function writeBrotliCopies(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) writeBrotliCopies(path);
    else if (BROTLI_WORTH.test(entry.name) && statSync(path).size > BROTLI_FROM_BYTES) {
      const body = readFileSync(path);
      writeFileSync(`${path}.br`, brotliCompressSync(body, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
        },
      }));
    }
  }
}

/** The self-hosted build only: Anna's platform serves the edition its own way. */
function brotliCopies(): Plugin {
  let outDir = "";
  return {
    name: "evermind-brotli-copies",
    apply: "build",
    configResolved: (config) => {
      outDir = resolve(config.root, config.build.outDir);
    },
    // Once everything is written, public/ included.
    closeBundle: () => writeBrotliCopies(outDir),
  };
}

/** What each edition adds to the build beyond React and Tailwind. Both open on the same first screen. */
export function editionPlugins(anna: boolean): Plugin[] {
  return [firstScreenFirst, ...(anna ? [withoutShellTags] : [brotliCopies()])];
}

export default defineConfig(({ mode }) => {
  const { PORT, EVERMIND_BACKEND_PORT } = loadEnv(mode, repoRoot, "");
  // Two editions from one source: where the data lives is chosen here, once, and the other
  // edition's code never reaches the bundle.
  const anna = mode === "anna";
  return {
    // Relative asset paths: the same build works at the root of the server
    // and under a path prefix, such as a reverse proxy's /evermind/.
    base: "./",
    plugins: [react(), tailwindcss(), ...editionPlugins(anna)],
    resolve: {
      // The precise entry first: "@" would otherwise claim it.
      alias: [
        { find: "@/data/edition", replacement: src(anna ? "/data/anna/index.ts" : "/data/http/index.ts") },
        { find: "@", replacement: src() },
      ],
    },
    // The app is one file, but for what draws a card's presentation, fetched when one is shown:
    // nothing else can go missing on a weak link, or after an update while a page is still open.
    // A browser fetches it once for a version, since the server calls it immutable. Vite advises
    // splitting past 500 kB; this is the size at which the question is asked again (822 kB at
    // 3.6.0, of which the four languages are a quarter).
    build: { chunkSizeWarningLimit: 1200 },
    // Development only: the interface on PORT, and the API it calls on the
    // backend's own port behind it, so the browser still sees a single origin.
    server: {
      port: Number(PORT || 3000),
      proxy: {
        "/api": {
          target: "http://127.0.0.1:" + (EVERMIND_BACKEND_PORT || 8000),
          // Keep the browser's Host: the API compares a write's Origin with it.
          changeOrigin: false,
        },
      },
    },
  };
});
