import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

/** What the edges of a phone take is said in two ways, by the browser and by the shell of the browser
 *  edition: a place that asked for one of them alone would be drawn under the notch in the other. */
const src = new URL("../", import.meta.url);
const files = readdirSync(src, { recursive: true, encoding: "utf8" })
  .map((name) => name.replaceAll("\\", "/"))
  .filter((name) => /\.(css|tsx?)$/.test(name) && !name.endsWith(".test.ts"));
const read = (name: string) => readFileSync(new URL(name, src), "utf8");

test("each edge is the larger of what the browser and the shell say of it", () => {
  const sheet = read("styles.css");
  for (const side of ["top", "right", "bottom", "left"]) {
    expect(sheet).toContain(`--edge-${side}: max(env(safe-area-inset-${side}, 0px), var(--anna-safe-area-${side}, 0px));`);
  }
});

test("nothing asks for either of them by its own name", () => {
  expect(files.length, "the source read").toBeGreaterThan(100);
  const direct = files.flatMap((name) => read(name).split("\n")
    .filter((line) => /safe-area/.test(line) && !(name === "styles.css" && /^\s*--edge-/.test(line)))
    .map((line) => `${name}: ${line.trim()}`));
  expect(direct).toEqual([]);
});
