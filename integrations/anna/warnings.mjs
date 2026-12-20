// Reads what the platform's tool said of the package (`anna-app validate --strict`), from a file
// or from the standard input, and fails unless every warning it gave is one known-warnings.json
// names with its reason. The tool exits 0 with warnings, so a new one would otherwise pass unseen.
// It writes its first line and a passing verdict to its standard output, its warnings, its errors
// and a failing verdict to its standard error: both are kept.
//
//   anna-app validate --manifest manifest.json --bundle bundle --strict > validate.txt 2>&1 && node ../warnings.mjs validate.txt
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The tool's output, as the version platform.json names under cli was seen to write it, and the
// only place here that knows it (test/validate/ holds those outputs). Its first line names the
// schema version and where the tool is installed, and is not read. A warning is "⚠", its rule and
// what is wrong, often in a file (one space after the mark; an older tool wrote two to a file);
// an error is "✗" and what is wrong; the closing line is "✓ validate passed", followed by
// "(N warning(s))" when there were warnings, or "✗ validate failed: N error(s)", which does not
// count the warnings. Should the tool speak otherwise, the closing line is not found or its count
// no longer agrees with the lines read, and the reading fails rather than passing on a text it
// did not understand.
export const SHAPE = {
  warning: /^⚠\s+(\S+:\s.+)$/,
  error: /^✗ (?!validate\b)(.+)$/,
  passed: /^✓ validate passed(?: \((\d+) warning\(s\)\))?$/,
  failed: /^✗ validate failed: (\d+) error\(s\)$/,
};

const HERE = dirname(fileURLToPath(import.meta.url));
const known = JSON.parse(readFileSync(join(HERE, "known-warnings.json"), "utf8")).warnings;

const file = process.argv[2];
let text;
try {
  text = readFileSync(file ?? 0, "utf8");
} catch (error) {
  console.error(`The tool's output could not be read (${file ?? "standard input"}): ${error.message}`);
  process.exit(1);
}

const warnings = [];
const errors = [];
let closing = null;
for (const raw of text.split(/\r?\n/)) {
  const line = raw.trim();
  const passed = SHAPE.passed.exec(line);
  if (passed) {
    closing = { passed: true, count: Number(passed[1] ?? 0), line };
    continue;
  }
  const failed = SHAPE.failed.exec(line);
  if (failed) {
    closing = { passed: false, count: Number(failed[1]), line };
    continue;
  }
  const error = SHAPE.error.exec(line);
  if (error) {
    errors.push(error[1].trim());
    continue;
  }
  const warning = SHAPE.warning.exec(line);
  if (warning) warnings.push(warning[1].trim());
}

const failures = [];
if (closing === null) {
  failures.push(
    "The tool's closing line is not in its output: a tool that said nothing checked nothing. When it fails, it writes " +
      "that line to its standard error (2>&1), with its warnings and errors.",
  );
} else {
  // A pass counts its warnings, a failure its errors.
  const read = closing.passed ? warnings.length : errors.length;
  if (closing.count !== read)
    failures.push(
      `The tool's closing line (${closing.line}) counts ${closing.count} ${closing.passed ? "warnings" : "errors"}, and ${read} ` +
        "were read: " +
        (read < closing.count ? "its standard error (2>&1), where it writes its warnings and errors, was not kept, or " : "") +
        "the tool no longer speaks as this reader expects (SHAPE in warnings.mjs).",
    );
  if (!closing.passed) failures.push(`The tool says it failed: ${closing.line}`);
}
for (const error of errors) failures.push(`The tool gave an error: ${error}`);

const seen = new Set();
for (const warning of warnings) {
  // Every piece of a known warning must be in the line: its rule, the call it saw and the
  // permission it lacks, so that another warning naming one of them is not taken for it.
  const entry = known.find((candidate) => candidate.all.every((piece) => warning.includes(piece)));
  if (entry) {
    seen.add(entry.id);
    console.log(`Known warning ${entry.id}: ${entry.reason}`);
  } else {
    failures.push(`An unknown warning: ${warning} (read it, then name it in known-warnings.json with its reason, or mend the bundle).`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
for (const entry of known)
  if (!seen.has(entry.id)) console.log(`Known warning ${entry.id} was not given this time: it may be dropped from known-warnings.json.`);
console.log(`The tool's verdict is read: ${closing.line}`);
