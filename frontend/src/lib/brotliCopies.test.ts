import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { expect, test } from "vitest";
import { writeBrotliCopies } from "../../vite.config";

test("the build writes a Brotli copy beside each script, sheet, picture and page worth it", () => {
  const built = mkdtempSync(join(tmpdir(), "evermind-build-"));
  mkdirSync(join(built, "assets"));
  const long = "console.log('a long line of the interface');\n".repeat(60);
  writeFileSync(join(built, "assets", "index-1a2b.js"), long);
  writeFileSync(join(built, "assets", "index-1a2b.css"), "body{color:red}\n".repeat(80));
  writeFileSync(join(built, "index.html"), `<!doctype html>${"<p>page</p>".repeat(120)}`);
  writeFileSync(join(built, "favicon.svg"), `<svg>${"<g/>".repeat(300)}</svg>`);
  writeFileSync(join(built, "assets", "small-3c4d.js"), "console.log(1)");
  writeFileSync(join(built, "assets", "font-5e6f.woff2"), "x".repeat(4000));

  writeBrotliCopies(built);

  for (const name of ["assets/index-1a2b.js", "assets/index-1a2b.css", "index.html", "favicon.svg"]) {
    const copy = join(built, `${name}.br`);
    expect(existsSync(copy), name).toBe(true);
    expect(brotliDecompressSync(readFileSync(copy)).equals(readFileSync(join(built, name))), name).toBe(true);
  }
  expect(existsSync(join(built, "assets", "small-3c4d.js.br")), "under a kilobyte: nothing to gain").toBe(false);
  expect(existsSync(join(built, "assets", "font-5e6f.woff2.br")), "a font is compressed already").toBe(false);
});
