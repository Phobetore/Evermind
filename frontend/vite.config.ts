import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/** Anna's shell sets the viewport and the colours of the page around the app, describes the app
 *  itself and shows its icon: the page's own tags would fight it, and the frame has no tab to show
 *  an icon in. */
const withoutShellTags: Plugin = {
  name: "evermind-without-shell-tags",
  transformIndexHtml: (html) =>
    html
      .replace(/[ \t]*<meta\s+name="(?:viewport|theme-color|description)"[^>]*>\r?\n?/g, "")
      .replace(/[ \t]*<link\s+rel="(?:icon|apple-touch-icon)"[^>]*>\r?\n?/g, ""),
};

/** What public/ brings that only the icon links named: the first screen still draws the mark and
 *  its sheet, so the folder is copied, then this is taken out of the package. */
const ICON_ONLY = ["apple-touch-icon.png"];

function withoutIconFiles(): Plugin {
  let outDir = "";
  return {
    name: "evermind-without-icon-files",
    apply: "build",
    configResolved: (config) => {
      outDir = resolve(config.root, config.build.outDir);
    },
    // Once public/ is copied in.
    closeBundle: () => {
      for (const name of ICON_ONLY) rmSync(join(outDir, name), { force: true });
    },
  };
}

/** The platform's security policy, as one header: Anna serves the edition's page under it. */
function platformPolicy(): string {
  const platform = JSON.parse(readFileSync(new URL("../integrations/anna/platform.json", import.meta.url), "utf8")) as {
    csp: { directives: Record<string, string[]> };
  };
  return Object.entries(platform.csp.directives)
    .map(([directive, sources]) => `${directive} ${sources.join(" ")}`)
    .join("; ");
}

/** The browser tests preview the edition under the platform's policy, so that what it would refuse
 *  there fails here. All but frame.html, the stand-in of the platform's own page around the app's
 *  frame, which has a policy of its own on the platform and must be free to frame it. Read for this
 *  edition only: the self-hosted image is built from frontend/ alone. */
function underPlatformPolicy(): Plugin {
  const policy = platformPolicy();
  return {
    name: "evermind-under-platform-policy",
    configurePreviewServer: (server) => {
      server.middlewares.use((request, response, next) => {
        if (new URL(request.url ?? "/", "http://preview").pathname !== "/frame.html") {
          response.setHeader("Content-Security-Policy", policy);
        }
        next();
      });
    },
  };
}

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

type Words = { [key: string]: string | Words };

/** Words without the sentences the browser edition says in its own (`<key>@anna`), each other as it is. */
const withoutVariants = (words: Words): Words => Object.fromEntries(Object.entries(words)
  .filter(([key]) => !key.endsWith("@anna"))
  .map(([key, said]) => [key, typeof said === "object" ? withoutVariants(said) : said]));

/** A language file without what the browser edition alone says: those, and the block `anna` at its head, whose
 *  sentences have no common one beside them. */
export function withoutAnnaWords<T extends object>(words: T): T {
  const { anna: itsOwn, ...common } = words as Words;
  void itsOwn;
  return withoutVariants(common) as T;
}

/** The language files of the self-hosted edition, which never reads a sentence of the browser edition's own
 *  (src/i18n/variant.ts): they are left out of its bundle as each file is read. */
const LANGUAGE_FILE = /[\\/]src[\\/]i18n[\\/]locales[\\/][a-z]+\.json$/;
const annaWordsLeftOut: Plugin = {
  name: "evermind-anna-words-left-out",
  // Before the file is a module: Vite's own JSON plugin comes after.
  enforce: "pre",
  transform: (code, id) => (LANGUAGE_FILE.test(id) ? { code: JSON.stringify(withoutAnnaWords(JSON.parse(code) as Words)), map: null } : null),
};

/** What each edition adds to the build beyond React and Tailwind. Both open on the same first screen. */
export function editionPlugins(anna: boolean): Plugin[] {
  return [firstScreenFirst, ...(anna ? [withoutShellTags, withoutIconFiles(), underPlatformPolicy()] : [brotliCopies(), annaWordsLeftOut])];
}

export default defineConfig(({ mode }) => {
  const { PORT, EVERMIND_BACKEND_PORT } = loadEnv(mode, repoRoot, "");
  // Two editions from one source: where the data lives is chosen here, once, and the other
  // edition's code never reaches the bundle.
  // The probe is the Anna edition whole, and its page beside it: built as the edition is.
  const probe = mode === "anna-probe";
  const anna = mode === "anna" || probe;
  return {
    // Relative asset paths: the same build works at the root of the server
    // and under a path prefix, such as a reverse proxy's /evermind/.
    base: "./",
    plugins: [react(), tailwindcss(), ...editionPlugins(anna)],
    resolve: {
      // The precise entry first: "@" would otherwise claim it.
      alias: [
        { find: "@/data/edition", replacement: src(anna ? "/data/anna/index.ts" : "/data/http/index.ts") },
        // The probe's page, in its own build only: in every other, a list of no routes.
        { find: /^@\/probe$/, replacement: probe ? fileURLToPath(new URL("./probe/index.tsx", import.meta.url)) : src("/probeOff.ts") },
        { find: "@", replacement: src() },
      ],
    },
    // The app is one file, but for what draws a card's presentation, fetched when one is shown:
    // nothing else can go missing on a weak link, or after an update while a page is still open.
    // A browser fetches it once for a version, since the server calls it immutable. Vite advises
    // splitting past 500 kB; this is the size at which the question is asked again. At 3.14.0, with
    // Spending in the browser edition, the file weighs 1,253 kB here, 1,595 kB in the browser edition
    // and 1,630 kB in its probe, which adds a page of its own; 363 kB of each are the four languages.
    // The edition and its probe are asked again at 1,700 kB: Spending took the probe past 1,600, and
    // a second file is one more that a phone on a weak link can fail to fetch.
    build: { chunkSizeWarningLimit: anna ? 1700 : 1300 },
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
