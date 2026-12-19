import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { data } from "./index";

const index = readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8");

/** The names `index.ts` imports, by the module it takes each from. The sweep is started by
 *  `startSweep`, and counts under its space's name. */
function imported(): Map<string, string> {
  const names = new Map<string, string>();
  for (const [, list, from] of index.matchAll(/^import\s+(?!type\b)\{([^}]*)\}\s+from\s+"([^"]+)"/gm)) {
    for (const name of list.split(",").map((part) => part.trim()).filter(Boolean)) {
      names.set(name === "startSweep" ? "sweep" : name, from);
    }
  }
  return names;
}

const spaces = [
  ...Object.keys(data).filter((key) => key !== "edition" && key !== "remoteImages" && key !== "patience"),
  "sweep",
];

test("every space comes from its own module, and nothing is taken from the stubs", () => {
  const names = imported();
  const loose = spaces.filter((space) => names.get(space) === undefined || names.get(space) === "./pending");
  expect(loose).toEqual([]);
  expect([...names.values()]).not.toContain("./pending");
});
