import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { data } from "./index";
import * as pending from "./pending";

// The spaces whose task has not wired them yet. Each task that wires one takes its name out of
// this list in the same commit, and changes nothing else in this file: one name per line, each
// followed by an empty line, so that tasks on different tracks never touch the same lines. A task
// removes only the line of its own name and leaves the empty line under it: removing both would
// touch the line next to another track's name, and the merge of the two tracks would conflict.
const TO_COME: string[] = [
  "ways",











];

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
  ...Object.keys(data).filter((key) => key !== "edition" && key !== "remoteImages"),
  "sweep",
];

test("every space is wired, or listed as still to come", () => {
  const names = imported();
  const loose = spaces.filter((space) => {
    const from = names.get(space);
    return !TO_COME.includes(space) && (from === undefined || from === "./pending");
  });
  expect(loose).toEqual([]);
});

test("nothing but the spaces still to come is taken from the stubs", () => {
  const stubbed = [...imported()].filter(([, from]) => from === "./pending").map(([name]) => name);
  expect(stubbed.sort()).toEqual([...TO_COME].sort());
});

test("a space still to come is still the stub", () => {
  const stubs = pending as unknown as Record<string, unknown>;
  const spacesOfData = data as unknown as Record<string, unknown>;
  for (const name of TO_COME.filter((name) => name !== "sweep")) {
    expect(spacesOfData[name], name).toBe(stubs[name]);
  }
});
