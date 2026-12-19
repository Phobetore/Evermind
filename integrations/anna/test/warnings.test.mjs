// warnings.mjs reads what the platform's tool said of the package. The texts below are written in
// the shape warnings.mjs expects of that tool (its SHAPE); the first real run corrects both if the
// tool speaks otherwise.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const READER = join(dirname(fileURLToPath(import.meta.url)), "..", "warnings.mjs");
const root = mkdtempSync(join(tmpdir(), "anna-warnings-"));
after(() => rmSync(root, { recursive: true, force: true }));

const START = "Validating manifest.json and bundle/ (strict)";
const CLIPBOARD =
  'warning: bundle calls navigator.clipboard.readText( but ui.browser_permissions does not grant "clipboard-read"';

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

test("a known warning passes, read from a file or from the standard input", () => {
  const text = [START, CLIPBOARD, "Validation passed: 0 errors, 1 warning", ""].join("\n");
  for (const stdin of [false, true]) {
    const run = read(text, { stdin });
    assert.equal(run.code, 0, run.all);
    assert.match(run.all, /clipboard-read/);
  }
});

test("a clean output with no warning passes", () => {
  const run = read([START, "Validation passed: 0 errors, 0 warnings"].join("\n"));
  assert.equal(run.code, 0, run.all);
});

test("a warning nobody has read fails", () => {
  const text = [START, CLIPBOARD, "WARN: bundle calls navigator.geolocation.getCurrentPosition(", "Validation passed: 0 errors, 2 warnings"];
  const run = read(text.join("\n"));
  assert.equal(run.code, 1, run.all);
  assert.match(run.all, /unknown warning.*geolocation/);
});

test("a warning that only shares a word with a known one fails", () => {
  for (const other of ["warning: grants clipboard-read and camera", "warning: bundle calls navigator.clipboard.readText("]) {
    const run = read([START, other, "Validation passed: 0 errors, 1 warning"].join("\n"));
    assert.equal(run.code, 1, run.all);
    assert.match(run.all, /unknown warning/);
  }
});

test("an error fails, even among known warnings", () => {
  const text = [START, CLIPBOARD, "error: ui.views[0].min_size.w must be at least 320", "Validation failed: 1 error, 1 warning"];
  const run = read(text.join("\n"));
  assert.equal(run.code, 1, run.all);
  assert.match(run.all, /error.*min_size/);
});

test("an output that is empty, or that lacks the tool's closing line, fails: a tool that said nothing checked nothing", () => {
  for (const text of ["", "\n  \n", [START, CLIPBOARD].join("\n")]) {
    const run = read(text);
    assert.equal(run.code, 1, run.all);
    assert.match(run.all, /closing line/);
  }
});

test("a closing line whose counts differ from the lines read fails: the tool no longer speaks as expected", () => {
  const run = read([START, "Validation passed: 0 errors, 3 warnings"].join("\n"));
  assert.equal(run.code, 1, run.all);
  assert.match(run.all, /counts/);
});
