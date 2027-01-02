import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const src = fileURLToPath(new URL("../..", import.meta.url));

// Each file is read once for all the tests: every test reads them all, some with three patterns,
// and a thousand reads passed five seconds while the rest of the suite kept the disk busy.
let listed: string[] | undefined;
const texts = new Map<string, string>();

/** Every source file under `src/`, by its path from there, with forward slashes. */
function sources(): string[] {
  listed ??= readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => relative(src, join(src, path)).split(sep).join("/"));
  return listed;
}

function read(path: string): string {
  let text = texts.get(path);
  if (text === undefined) texts.set(path, (text = readFileSync(join(src, path), "utf8")));
  return text;
}

// The host's SDK is a moving address on its platform: one file reaching for it keeps a change
// there a change in one place, and keeps it out of the self-hosted build.
test("nothing outside host.ts names the host's SDK", () => {
  const naming = sources()
    .filter((path) => path !== "data/anna/host.ts" && !path.startsWith("data/anna/fake/"))
    .filter((path) => path !== "data/anna/build.test.ts")
    .filter((path) => /anna-apps|AnnaAppRuntime/.test(read(path)));
  expect(naming).toEqual([]);
});

// One door to the platform, and one to its models behind it: every model call is then made whole,
// watched and named by its failure in one place, which no other file can step around.
test("only host.ts speaks to the platform, only model.ts to its models, and only catalog.ts reads their list", () => {
  const code = sources().filter((path) => !path.endsWith(".test.ts") && !path.startsWith("data/anna/fake/"));
  const naming = (pattern: RegExp, allowed: string[]) =>
    code.filter((path) => !allowed.includes(path)).filter((path) => pattern.test(read(path)));
  // Not in quotes, where it is the name of a sentence this edition alone says (`t("anna.slow")`).
  const platform = /(?<!")\banna\./;
  expect(["anna.storage.get(a)", "await anna.llm", "(anna.agent)"].every((call) => platform.test(call))).toBe(true);
  expect(naming(platform, ["data/anna/host.ts"])).toEqual([]);
  expect(naming(/\b(agent|llm)\./, ["data/anna/host.ts", "data/anna/model.ts", "data/anna/catalog.ts"])).toEqual([]);
  expect(naming(/\bllm\.catalog\b/, ["data/anna/host.ts", "data/anna/catalog.ts"])).toEqual([]);
  expect(read("data/anna/catalog.ts").match(/\b(agent|llm)\.\w+/g)).toEqual(["llm.catalog"]);
});

// A model gone from the host's list and asked for all the same is served as another, whatever that one takes: which one is
// asked for is told in one place, where the list is read.
test("only model.ts, catalog.ts and fallback.ts name our own model", () => {
  const naming = sources()
    .filter((path) => path.startsWith("data/anna/") && !path.startsWith("data/anna/fake/") && !path.endsWith(".test.ts"))
    .filter((path) => /\bDEFAULT_MODEL\b|qwen/i.test(read(path)));
  expect(naming.sort()).toEqual(["data/anna/catalog.ts", "data/anna/fallback.ts", "data/anna/model.ts"]);
});

// What one window compares with a date another wrote goes by the server's time, and what a page
// counts by itself goes through the host's two clocks, which a test can set apart: a reading of
// the device's clock anywhere else is one no test of a wrong clock would reach.
test("only host.ts reads the device's clock", () => {
  const reading = /Date\.now\(\)|performance\.now\(\)|new Date\(\s*\)/;
  // Each of these dates a value the person reads, or that the same device reads back; none is
  // compared with a date another window wrote.
  const allowed: Record<string, RegExp[]> = {
    // The date written on a card when it is saved.
    "data/anna/characters.ts": [/^export const stamp = /],
    // The date written on a fact when it is kept.
    "data/anna/memories.ts": [/^const stamp = /],
    // When this device last saw a setting, compared only with its own later readings.
    "data/anna/device.ts": [/stamps\.get\(name\) \?\? Date\.now\(\)/, /stamps\.set\(name, Date\.now\(\)\)/],
  };
  const readers = sources()
    .filter((path) => path.startsWith("data/anna/") && path !== "data/anna/host.ts")
    .filter((path) => !path.startsWith("data/anna/fake/") && !path.endsWith(".test.ts"))
    .flatMap((path) =>
      read(path)
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => reading.test(line) && !(allowed[path] ?? []).some((rule) => rule.test(line)))
        .map((line) => `${path}: ${line}`),
    );
  expect(readers).toEqual([]);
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
