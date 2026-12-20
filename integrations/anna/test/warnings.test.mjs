// warnings.mjs reads what the platform's tool said of the package. The files of validate/ are the
// tool's own outputs, word for word and both its streams as 2>&1 keeps them, at the version
// platform.json names under cli, with the folders they named (where the tool is installed, where
// the package lay) replaced by neutral ones; a newer tool's outputs replace them there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const READER = join(HERE, "..", "warnings.mjs");
const root = mkdtempSync(join(tmpdir(), "anna-warnings-"));
after(() => rmSync(root, { recursive: true, force: true }));

const output = (name) => readFileSync(join(HERE, "validate", name), "utf8");
// The package as it is: one known warning, exit 0.
const PASSED_WITH_ONE = output("passed-one-warning.txt");
// The same package with the permission declared: no warning, and the closing line counts none.
const PASSED_CLEAN = output("passed-clean.txt");
// A broken manifest: the closing line counts the errors only.
const FAILED = output("failed.txt");
// The package with its manifest at an older schema, which the platform folds into its own.
const PASSED_RETIRED = output("passed-retired-fields.txt");

const START = PASSED_WITH_ONE.split("\n")[0];
const CLIPBOARD = PASSED_WITH_ONE.split("\n").find((line) => line.startsWith("⚠"));

function read(text, { stdin = false } = {}) {
  const args = [READER];
  if (!stdin) {
    const file = join(root, `validate-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(file, text);
    args.push(file);
  }
  const run = spawnSync(process.execPath, args, { encoding: "utf8", input: stdin ? text : "" });
  return { code: run.status, all: run.stdout + run.stderr };
}

test("the package's real verdict, one known warning, passes, read from a file or from the standard input", () => {
  for (const stdin of [false, true]) {
    const run = read(PASSED_WITH_ONE, { stdin });
    assert.equal(run.code, 0, run.all);
    assert.match(run.all, /Known warning clipboard-read/);
  }
});

test("a warning line is read with one space after its mark, as the tool writes it, or two, as an older one wrote it to a file", () => {
  const run = read(PASSED_WITH_ONE.replace("⚠ ", "⚠  "));
  assert.equal(run.code, 0, run.all);
  assert.match(run.all, /Known warning clipboard-read/);
});

test("the tool's first line, whatever folder it names, or none, changes nothing", () => {
  const [, ...rest] = PASSED_WITH_ONE.split("\n");
  const elsewhere = START.replace(/\(.*\)$/, "(C:\\Program Files\\anna\\node_modules\\@anna-ai\\app-schema)");
  for (const text of [rest.join("\n"), [elsewhere, ...rest].join("\n")]) {
    const run = read(text);
    assert.equal(run.code, 0, run.all);
    assert.match(run.all, /Known warning clipboard-read/);
  }
});

test("the tool's standard output alone fails, and says its warnings and errors go to its standard error", () => {
  // The tool writes its first line and a passing closing line to the standard output; its
  // warnings, its errors and a failing closing line to the standard error. A file that kept only
  // the first has a closing line counting lines it never received, or no closing line at all.
  const stdout = (text) => text.split("\n").filter((line) => !/^[⚠✗] /.test(line)).join("\n");
  for (const text of [PASSED_WITH_ONE, FAILED]) {
    const run = read(stdout(text));
    assert.equal(run.code, 1, run.all);
    assert.match(run.all, /standard error \(2>&1\)/);
  }
});

test("lines ended as on Windows are read alike", () => {
  const run = read(PASSED_WITH_ONE.replace(/\n/g, "\r\n"));
  assert.equal(run.code, 0, run.all);
});

test("a real verdict with no warning passes, its closing line counting none", () => {
  const run = read(PASSED_CLEAN);
  assert.equal(run.code, 0, run.all);
  assert.match(run.all, /validate passed/);
});

test("the real verdict on a broken manifest fails, and names each error", () => {
  const run = read(FAILED);
  assert.equal(run.code, 1, run.all);
  assert.match(run.all, /error: schema \/ui\/form_factors\/0/);
  assert.match(run.all, /validate failed: 6 error\(s\)/);
  assert.doesNotMatch(run.all, /no longer speaks/);
});

test("the real verdict on a manifest of an older schema fails: the fields the platform drops are warned of, and that warning is not known", () => {
  const run = read(PASSED_RETIRED);
  assert.equal(run.code, 1, run.all);
  assert.match(run.all, /unknown warning: manifest: manifest uses retired fields/);
  assert.doesNotMatch(run.all, /no longer speaks/);
});

test("a closing line that says the tool failed fails, even with no error line and nothing unknown", () => {
  const run = read([START, CLIPBOARD, "✗ validate failed: 0 error(s)"].join("\n"));
  assert.equal(run.code, 1, run.all);
  assert.match(run.all, /The tool says it failed/);
});

test("a warning nobody has read fails", () => {
  const other = "⚠ browser-permissions: /work/package/bundle/assets/index.js: bundle calls navigator.geolocation.getCurrentPosition but \"geolocation\" is not declared in ui.browser_permissions";
  const run = read([START, CLIPBOARD, other, "✓ validate passed (2 warning(s))"].join("\n"));
  assert.equal(run.code, 1, run.all);
  assert.match(run.all, /unknown warning.*geolocation/);
});

test("a warning that only shares words with the known one fails", () => {
  for (const other of [
    '⚠ browser-permissions: /work/a.js: bundle calls navigator.clipboard.write but "clipboard-write" is not declared in ui.browser_permissions',
    '⚠ host-api: /work/a.js: grants "clipboard-read" and camera',
    "⚠ browser-permissions: /work/a.js: bundle calls navigator.clipboard.read but nothing else",
  ]) {
    const run = read([START, other, "✓ validate passed (1 warning(s))"].join("\n"));
    assert.equal(run.code, 1, run.all);
    assert.match(run.all, /unknown warning/);
  }
});

test("an output that is empty, or that lacks the tool's closing line, fails: a tool that said nothing checked nothing", () => {
  for (const text of ["", "\n  \n", [START, CLIPBOARD].join("\n"), [START, "validate passed"].join("\n")]) {
    const run = read(text);
    assert.equal(run.code, 1, run.all);
    assert.match(run.all, /closing line/);
  }
});

test("a closing line whose count differs from the lines read fails: the tool no longer speaks as expected", () => {
  for (const text of [
    [START, "✓ validate passed (3 warning(s))"],
    [START, CLIPBOARD, "✓ validate passed"],
    [START, '✗ schema /ui: must be null {"type":"null"}', "✗ validate failed: 2 error(s)"],
  ]) {
    const run = read(text.join("\n"));
    assert.equal(run.code, 1, run.all);
    assert.match(run.all, /no longer speaks/);
  }
});
