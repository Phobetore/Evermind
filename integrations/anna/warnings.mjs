// Reads what the platform's tool said of the package (`anna-app validate --strict`), from a file
// or from the standard input, and fails unless every warning it gave is one known-warnings.json
// names with its reason. The tool exits 0 with warnings, so a new one would otherwise pass unseen.
//
//   anna-app validate --manifest manifest.json --bundle bundle --strict > validate.txt && node ../warnings.mjs validate.txt
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The shape of the tool's output this reader expects, and the only place that knows it: one line
// per warning and per error, each led by its level, and a closing line that counts both. Should the
// tool speak otherwise, the counts no longer agree with the lines read, or the closing line is not
// found, and the reading fails rather than passing on a text it did not understand.
export const SHAPE = {
  warning: /^\s*(?:[⚠!]\s*)?warn(?:ing)?\b\s*[:-]?\s*(.+)$/i,
  error: /^\s*(?:[✖✗×]\s*)?error\b\s*[:-]?\s*(.+)$/i,
  closing: /\b(\d+)\s+errors?\b.*?\b(\d+)\s+warnings?\b/i,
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
for (const line of text.split(/\r?\n/)) {
  const counts = SHAPE.closing.exec(line);
  if (counts) {
    closing = { errors: Number(counts[1]), warnings: Number(counts[2]), line: line.trim() };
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
  failures.push("The tool's closing line is not in its output: a tool that said nothing checked nothing.");
} else if (closing.errors !== errors.length || closing.warnings !== warnings.length) {
  failures.push(
    `The tool's closing line counts ${closing.errors} errors and ${closing.warnings} warnings, and ${errors.length} and ` +
      `${warnings.length} were read: the tool no longer speaks as this reader expects (SHAPE in warnings.mjs).`,
  );
}
for (const error of errors) failures.push(`The tool gave an error: ${error}`);

const seen = new Set();
for (const warning of warnings) {
  // Every piece of a known warning must be in the line: the API it calls and the permission it
  // lacks, so that another warning naming one of them is not taken for it.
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
