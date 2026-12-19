// Nothing of a platform account (an application's id, a developer's handle, an address) may enter
// the public repository: a slug and a name are given to pack.mjs on the command line, and land in
// out/, which git ignores. The marks to look for are given in ANNA_ACCOUNT_MARKS, comma-separated,
// by whoever holds the account; they are never written in the repository, nor printed here.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// What pack.mjs writes, and what npm would install: neither is in the repository.
const SKIPPED = new Set([join(REPO, "integrations", "anna", "out"), join(REPO, "integrations", "anna", "node_modules")]);

function filesUnder(dir) {
  if (SKIPPED.has(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.isFile() ? [path] : [];
  });
}

const scanned = () => [
  ...filesUnder(join(REPO, "integrations")),
  join(REPO, "docs", "DEVELOPING.md"),
  ...filesUnder(join(REPO, ".github")),
];

test("no mark of a platform account is in integrations/, docs/DEVELOPING.md or .github/", (t) => {
  const files = scanned();
  const names = files.map((file) => relative(REPO, file).split(sep).join("/"));
  // The scan reads what it says it reads, with or without marks to look for.
  assert.ok(names.includes("integrations/anna/manifest.json"));
  assert.ok(names.includes("docs/DEVELOPING.md"));
  assert.ok(names.includes(".github/workflows/ci.yml"));
  assert.ok(!names.some((name) => name.startsWith("integrations/anna/out/")));

  const marks = (process.env.ANNA_ACCOUNT_MARKS ?? "")
    .split(",")
    .map((mark) => mark.trim().toLowerCase())
    .filter(Boolean);
  if (marks.length === 0) {
    t.skip(`ANNA_ACCOUNT_MARKS is not set: ${files.length} files read, no mark to look for`);
    return;
  }

  const found = [];
  files.forEach((file, i) => {
    const text = readFileSync(file, "utf8").toLowerCase();
    marks.forEach((mark, m) => {
      if (text.includes(mark)) found.push(`${names[i]} holds mark ${m + 1} of ${marks.length}`);
    });
  });
  assert.deepEqual(found, []);
});
