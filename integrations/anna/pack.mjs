// Lays out the browser edition as the platform takes it, in out/: manifest.json, bundle/ (the
// build, checked against the platform's rules) and, given a slug, app.json. Needs no account and
// sends nothing anywhere; pushing out/ is done with the platform's own tool.
//
//   node pack.mjs [--bundle ../../frontend/dist-anna] [--probe] [--out out]
//                 [--slug <your-slug> --name <name> --category <category>]
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkBundle } from "./checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// The platform's form of an application's slug.
const SLUG = /^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/;
// What this command writes in out/, and all it clears there: the platform's tool may keep files of
// its own beside them. validate.txt is the tool's verdict on the bundle it replaces.
const WRITTEN = ["manifest.json", "bundle", "app.json", "validate.txt"];

function fail(lines) {
  for (const line of [].concat(lines)) console.error(line);
  process.exit(1);
}

let options;
try {
  ({ values: options } = parseArgs({
    options: {
      bundle: { type: "string", default: join(HERE, "..", "..", "frontend", "dist-anna") },
      out: { type: "string", default: join(HERE, "out") },
      probe: { type: "boolean", default: false },
      slug: { type: "string" },
      name: { type: "string" },
      category: { type: "string" },
    },
  }));
} catch (error) {
  fail(error.message);
}

const bundle = resolve(options.bundle);
const out = resolve(options.out);

/** Where `path` really is on disk: links, junctions and other spellings of the same folder (a long
 *  `\\?\` prefix, a drive letter's case) resolved. A folder not made yet is placed under its
 *  nearest existing parent, resolved likewise. */
function real(path) {
  const rest = [];
  let at = path;
  while (!existsSync(at)) {
    const up = dirname(at);
    if (up === at) return path;
    rest.unshift(basename(at));
    at = up;
  }
  return join(realpathSync.native(at), ...rest);
}

/** Whether `inner` is `outer` or lies in it. */
function holds(outer, inner) {
  const way = relative(outer, inner);
  return way === "" || (way !== ".." && !way.startsWith(`..${sep}`));
}

const realOut = real(out);
const realHere = real(HERE);
const realBundle = real(bundle);
// Two paths with no relative way between them (another disk, or this disk reached as a share)
// cannot be told apart from the same folder, so nothing is cleared there.
for (const path of [realHere, realBundle])
  if (isAbsolute(relative(realOut, path)))
    fail(`--out ${out} is not on the same disk, written the same way, as ${path}: give a folder beside them, such as the default, out/.`);
// Clearing this folder, or one above it, would remove the manifest and the scripts themselves.
if (holds(realOut, realHere)) fail(`--out ${out} holds this folder: give a folder of its own, such as the default, out/.`);
// Clearing what is about to be read would destroy the bundle before it is checked.
if (holds(realOut, realBundle) || holds(realBundle, realOut))
  fail(`--out ${out} and --bundle ${bundle} overlap: give --out a folder apart from the bundle, such as the default, out/.`);

// Cleared before anything may be refused, so that a refused run never leaves the last good bundle,
// or the last app.json, to be pushed by mistake.
for (const name of WRITTEN) rmSync(join(out, name), { recursive: true, force: true });

// An app.json without all three is one the platform refuses later, far from here. No version: the
// version is given when a version is cut on the platform, never by the package.
const app = [options.slug, options.name, options.category];
if (app.some((value) => value !== undefined)) {
  if (options.slug === undefined) fail("--name and --category go with --slug: app.json needs all three.");
  if (!options.name?.trim() || !options.category?.trim()) fail("--slug needs --name and --category: app.json needs all three.");
  if (!SLUG.test(options.slug))
    fail(`The slug ${options.slug} is out of the platform's form: lowercase letters, digits and hyphens, 3 to 80 of them, a letter or a digit at each end.`);
}

const platform = JSON.parse(readFileSync(join(HERE, "platform.json"), "utf8"));

if (!existsSync(bundle) || !statSync(bundle).isDirectory())
  fail(`There is no bundle in ${bundle}: build it first (npm run build:anna, in frontend/).`);

const { problems, files, total } = checkBundle(bundle, platform, { probe: options.probe });
if (problems.length > 0) fail([`The bundle in ${bundle} is refused:`, ...problems.map((problem) => `  - ${problem}`)]);

for (const file of files) {
  const target = join(out, "bundle", ...file.path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(bundle, ...file.path.split("/")), target);
}
copyFileSync(join(HERE, "manifest.json"), join(out, "manifest.json"));
if (options.slug !== undefined) {
  const content = { slug: options.slug, name: options.name.trim(), category: options.category.trim() };
  writeFileSync(join(out, "app.json"), `${JSON.stringify(content, null, 2)}\n`);
}

const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
const biggest = files.reduce((big, file) => (file.size > big.size ? file : big));
const where = relative(process.cwd(), out) || ".";
console.log(`Laid out in ${where}: ${files.length} files, ${mb(total)}, biggest: ${biggest.path} (${mb(biggest.size)}).`);
if (options.probe) console.log("This bundle carries the probe: push it only to a private draft, never for review.");
if (files.length > platform.bundle.adviseFiles)
  console.warn(
    `Note: ${files.length} files, more than ${platform.bundle.adviseFiles} files: the platform takes them, and advises fewer for a quicker opening.`,
  );
