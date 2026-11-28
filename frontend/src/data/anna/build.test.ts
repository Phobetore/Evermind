import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const src = fileURLToPath(new URL("../..", import.meta.url));

/** Every source file under `src/`, by its path from there, with forward slashes. */
function sources(): string[] {
  return readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => relative(src, join(src, path)).split(sep).join("/"));
}

const read = (path: string) => readFileSync(join(src, path), "utf8");

// The host's SDK is a moving address on its platform: one file reaching for it keeps a change
// there a change in one place, and keeps it out of the self-hosted build.
test("nothing outside host.ts names the host's SDK", () => {
  const naming = sources()
    .filter((path) => path !== "data/anna/host.ts" && !path.startsWith("data/anna/fake/"))
    .filter((path) => path !== "data/anna/build.test.ts")
    .filter((path) => /anna-apps|AnnaAppRuntime/.test(read(path)));
  expect(naming).toEqual([]);
});

// A module loaded on the fly is a request the platform's sandbox may refuse, at a moment
// no test of this folder would see.
test("nothing in the anna folder imports on the fly", () => {
  const dynamic = sources()
    .filter((path) => path.startsWith("data/anna/") && path !== "data/anna/host.ts")
    .filter((path) => !path.startsWith("data/anna/fake/") && !path.endsWith(".test.ts"))
    .filter((path) => /\bimport\s*\(/.test(read(path)));
  expect(dynamic).toEqual([]);
});
