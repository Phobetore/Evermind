import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const frontend = fileURLToPath(new URL("..", import.meta.url));

// Each folder is listed and each file read once for all the tests: the first two read every file
// of src/, and their reads passed five seconds while the rest of the suite kept the disk busy.
const listed = new Map<string, string[]>();
const texts = new Map<string, string>();

/** Every file under a folder of frontend/, by its path from frontend/, with forward slashes. */
function filesOf(folder: string, pattern = /\.(tsx?|css|html|json)$/): string[] {
  const root = join(frontend, folder);
  let all = listed.get(folder);
  if (all === undefined) {
    all = readdirSync(root, { recursive: true, encoding: "utf8" });
    listed.set(folder, all);
  }
  return all
    .filter((path) => pattern.test(path))
    .map((path) => relative(frontend, join(root, path)).split(sep).join("/"));
}

function read(path: string): string {
  let text = texts.get(path);
  if (text === undefined) texts.set(path, (text = readFileSync(join(frontend, path), "utf8")));
  return text;
}
const isTest = (path: string) => path.endsWith(".test.ts");

const MARK = "evermind-platform-probe";

// The probe measures the platform with a few clicks, some of which spend the person's Energy or
// empty the app's storage: it must never reach anyone through the edition's own build. Its mark is
// what the build checks look for, so it must be in the probe, and nowhere the other builds read.
test("the probe is in no build but its own", () => {
  expect(filesOf("src").filter((path) => read(path).includes(MARK))).toEqual([]);
  expect(filesOf("probe").filter((path) => !isTest(path) && read(path).includes(MARK))).toEqual(["probe/index.tsx"]);
  // What every other build is given in its place: no route at all.
  expect(read("src/probeOff.ts")).toMatch(/export const probeRoutes: RouteObject\[\] = \[\];/);
  expect(read("src/router.tsx")).toMatch(/from "@\/probe"/);
});

/** Every class the probe's pages name, in their `className` strings. */
const probeClasses = (): string[] => {
  const pages = filesOf("probe", /\.tsx$/).filter((path) => !isTest(path));
  const named = pages.flatMap((path) => [...read(path).matchAll(/className="([^"]*)"/g)].map((match) => match[1]));
  return [...new Set(named.flatMap((classes) => classes.split(/\s+/).filter(Boolean)))];
};

// Tailwind reads every file of frontend/ for the classes it writes into the stylesheet: the probe's
// own would change the sheet of both editions. It is left out of what is read, and its pages use
// only classes the edition already uses, which every build's sheet then holds.
test("the probe adds nothing to any build's stylesheet", () => {
  expect(read("src/styles.css")).toMatch(/^@source not "\.\.\/probe";\r?$/m);
  const code = filesOf("src", /\.tsx?$/).filter((path) => !isTest(path)).map(read).join("\n");
  const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const classes = probeClasses();
  expect(classes.length).toBeGreaterThan(5);
  expect(classes.filter((name) => !new RegExp(`(^|[\\s"'\`])${escaped(name)}($|[\\s"'\`])`).test(code))).toEqual([]);
});

// The platform stays behind host.ts for the probe as for the edition: what the probe asks of the
// host goes through the same door, and a change of the platform's address stays a change in one file.
test("the probe never names the SDK nor anna.", () => {
  const code = filesOf("probe", /\.tsx?$/).filter((path) => !isTest(path));
  expect(code.length).toBeGreaterThan(3);
  expect(code.filter((path) => /anna-apps|AnnaAppRuntime/.test(read(path)))).toEqual([]);
  expect(code.filter((path) => /\banna\./.test(read(path)))).toEqual([]);
  // The door is connect(): a host made by hand, or one put in place, would step around it.
  expect(code.filter((path) => /\b(hostOf|useHost)\b/.test(read(path)))).toEqual([]);
});
