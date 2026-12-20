// Each case lays a small bundle in a temporary folder and runs pack.mjs on it, as a person would:
// the rules are the platform's (platform.json), and a refused bundle must say why.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACK = join(HERE, "..", "pack.mjs");
const MANIFEST = JSON.parse(readFileSync(join(HERE, "..", "manifest.json"), "utf8"));
const MB = 1024 * 1024;

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const INDEX = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <!-- A comment may say <script>anything</script> without being one. -->
    <title>Evermind</title>
    <link rel="stylesheet" href="./boot.css" />
    <script type="module" crossorigin src="./assets/index-a.js"></script>
  </head>
  <body>
    <div id="root"><img class="boot-mark" src="./favicon.svg?v=2#mark" width="56" height="56" alt="" /></div>
    <a href="#root">top</a>
    <link rel="stylesheet" crossorigin href="./assets/index-a.css">
  </body>
</html>
`;

const CSS = `/* url(/not-read.png) in a comment is not an address */
@font-face{font-family:x;src:url(./font.woff2) format("woff2")}
.a{background:url("data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg'/%3e")}
.b{filter:url(#glow)}
.c{background:url('../favicon.svg')}`;

/** A bundle the platform takes, with `changes` laid over it: a string replaces a file's content,
 *  a Buffer is written as is, null removes the file. */
function bundle(changes = {}) {
  const root = mkdtempSync(join(tmpdir(), "anna-pack-"));
  roots.push(root);
  const dir = join(root, "bundle");
  const files = {
    "index.html": INDEX,
    "boot.css": "html{background:#0f0d12}",
    "favicon.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
    "assets/index-a.js": 'const mark="evermind-anna-edition";export{mark};',
    "assets/index-a.css": CSS,
    "assets/font.woff2": "font",
    ...changes,
  };
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return { dir, out: join(root, "out") };
}

function pack({ dir, out }, ...args) {
  const run = spawnSync(process.execPath, [PACK, "--bundle", dir, "--out", out, ...args], { encoding: "utf8" });
  return { code: run.status, out: run.stdout, err: run.stderr, all: run.stdout + run.stderr };
}

function refused(changes, why, ...args) {
  const b = bundle(changes);
  const run = pack(b, ...args);
  assert.equal(run.code, 1, `expected a refusal, got:\n${run.all}`);
  assert.match(run.err, why);
  assert.equal(existsSync(join(b.out, "bundle")), false, "a refused bundle leaves no bundle/ behind");
  assert.equal(existsSync(join(b.out, "manifest.json")), false);
  return run;
}

function listed(dir, prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listed(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
  );
}

test("a bundle the platform takes is laid out with the manifest, and nothing else", () => {
  const b = bundle();
  const run = pack(b);
  assert.equal(run.code, 0, run.all);
  assert.deepEqual(JSON.parse(readFileSync(join(b.out, "manifest.json"), "utf8")), MANIFEST);
  assert.deepEqual(listed(join(b.out, "bundle")).sort(), listed(b.dir).sort());
  assert.equal(readFileSync(join(b.out, "bundle", "index.html"), "utf8"), INDEX);
  assert.equal(existsSync(join(b.out, "app.json")), false, "no app.json without --slug");
  assert.deepEqual(readdirSync(b.out).sort(), ["bundle", "manifest.json"]);
  // What the bundle weighs, and its biggest file.
  assert.match(run.out, /6 files/);
  assert.match(run.out, /biggest: index\.html/);
  assert.doesNotMatch(run.all, /more than 200 files/);
});

test("the manifest is written at the schema of the tool whose output is read", () => {
  // An older schema is folded when the platform takes it, and the tool warns of every field it
  // drops: a warning known-warnings.json does not name, so warnings.mjs fails on it.
  const { cli } = JSON.parse(readFileSync(join(HERE, "..", "platform.json"), "utf8"));
  assert.equal(MANIFEST.schema, cli.manifest_schema);
});

test("app.json carries the slug, the name and the category, and never a version", () => {
  const b = bundle();
  const run = pack(b, "--slug", "my-story-app", "--name", "Evermind", "--category", "entertainment");
  assert.equal(run.code, 0, run.all);
  assert.deepEqual(JSON.parse(readFileSync(join(b.out, "app.json"), "utf8")), {
    slug: "my-story-app",
    name: "Evermind",
    category: "entertainment",
  });
});

test("a slug out of the platform's form is refused, and so is a slug without its name and category", () => {
  for (const slug of ["My-App", "ab", "-app", "app-", "my_app", "a".repeat(81)])
    refused({}, /slug/, "--slug", slug, "--name", "Evermind", "--category", "entertainment");
  refused({}, /--name and --category/, "--slug", "my-story-app");
  refused({}, /--slug/, "--name", "Evermind", "--category", "entertainment");
});

test("an inline script is refused", () => {
  refused({ "index.html": INDEX.replace("</body>", "<script>alert(1)</script></body>") }, /inline script/);
  refused({ "index.html": INDEX.replace("</body>", "<SCRIPT type=module></SCRIPT></body>") }, /inline script/);
});

test("an event handler written in the page is refused", () => {
  refused({ "index.html": INDEX.replace('<div id="root">', '<div id="root" onclick="go()">') }, /onclick/);
});

test("a viewport tag is refused", () => {
  refused(
    { "index.html": INDEX.replace("<title>", '<meta name="viewport" content="width=device-width" /><title>') },
    /viewport/,
  );
});

test("a base tag is refused", () => {
  refused({ "index.html": INDEX.replace("<title>", '<base href="./" /><title>') }, /<base>/);
});

test("markup written to slip past a reader is read as the browser reads it, or refused", () => {
  const body = (markup) => ({ "index.html": INDEX.replace("</body>", `${markup}</body>`) });
  // A slash, or nothing at all, separates attributes as well as a space does.
  refused(body("<script/x>alert(1)</script>"), /inline script/);
  refused(body('<img src="./favicon.svg"onerror="go()">'), /onerror/);
  refused(body('<img/src="./favicon.svg"/onerror="go()">'), /onerror/);
  refused(body('<img/src="/x.png">'), /absolute.*\/x\.png/);
  // A tag left open is one nobody can say what it does.
  refused({ "index.html": `${INDEX}<img src="./favicon.svg" onerror="go()"` }, /a tag that cannot be read/);
  refused(body('<img src="./favicon.svg>'), /a tag that cannot be read/);
  // A comment ends where the browser ends it.
  refused(body("<!-- --!><script>alert(1)</script> -->"), /inline script/);
  // A page that sends elsewhere, and a page written inside an attribute.
  refused(body('<meta http-equiv=refresh content="0;url=https://elsewhere.example.com/">'), /refresh/);
  refused(body('<iframe srcdoc="<script>alert(1)</script>"></iframe>'), /srcdoc/);
});

test("an attribute's value is read with its character references decoded, as the browser reads it", () => {
  const head = (markup) => ({ "index.html": INDEX.replace("<title>", `${markup}<title>`) });
  const body = (markup) => ({ "index.html": INDEX.replace("</body>", `${markup}</body>`) });
  refused(head('<meta http-equiv="&#114;efresh" content="0;url=https://elsewhere.example.com/">'), /refresh/);
  refused(head('<meta http-equiv="&#x52;efresh" content="0;url=https://elsewhere.example.com/">'), /refresh/);
  refused(head('<meta http-equiv="&#114efresh" content="0;url=https://elsewhere.example.com/">'), /refresh/);
  refused(head('<meta name="&#118;iewport" content="width=device-width">'), /viewport/);
  refused(body('<img src="&#x68;ttps://host.example.com/x.png">'), /absolute.*https:\/\/host/);
  refused(body('<img src="&#47;&#47;host.example.com/x.png">'), /absolute.*\/\/host/);
  refused(body('<img src="https&colon;//host.example.com/x.png">'), /absolute.*https:\/\/host/);
  refused(body('<img srcset="./favicon.svg 1x, &sol;x.png 2x">'), /absolute.*\/x\.png/);
  refused(body('<div style="background:u&#114;l(/x.png)"></div>'), /absolute.*\/x\.png/);
  // A reference this reader does not know, in a value it compares, is refused rather than guessed.
  refused(body('<img src="./favicon.svg&unknownname;">'), /character reference.*&unknownname;/);
  // Where nothing is compared, or where the browser leaves it as written, a reference is fine.
  const run = pack(bundle(body('<img alt="&copy; &unknownname;" src="./favicon.svg?a=1&amp;b=2&c=3">')));
  assert.equal(run.code, 0, run.all);
});

test("a style element inside svg or math, where it is markup, is refused", () => {
  const body = (markup) => ({ "index.html": INDEX.replace("</body>", `${markup}</body>`) });
  refused(body("<svg><style><script>alert(1)</script></style></svg>"), /<style>.*<svg>/);
  refused(body("<math><style><img src=x onerror=alert(1)></style></math>"), /<style>.*<math>/);
  refused(body('<SVG viewBox="0 0 1 1"><g><STYLE>.a{}</STYLE></g></SVG>'), /<style>.*<svg>/);
});

test("a stylesheet's escapes do not hide an address", () => {
  refused({ "assets/index-a.css": `${CSS}.d{background:u\\72l(//host.example.com/x.png)}` }, /absolute.*\/\/host/);
  refused({ "assets/index-a.css": `${CSS}.d{background:u\\000072 l(/x.png)}` }, /absolute.*\/x\.png/);
  refused({ "boot.css": '@\\69mport "//host.example.com/x.css";' }, /boot\.css.*absolute.*\/\/host/);
  refused({ "assets/index-a.css": `${CSS}.d{background:url(\\2f\\2fhost.example.com/x.png)}` }, /absolute.*\/\/host/);
  refused({ "index.html": INDEX.replace("</body>", "<style>.a{background:\\75rl(/y.png)}</style></body>") }, /absolute.*\/y\.png/);
  refused({ "index.html": INDEX.replace("</body>", '<div style="background:u\\rl(/z.png)"></div></body>') }, /absolute.*\/z\.png/);
  // Escaped selectors, as a utility sheet writes them, name no address.
  const run = pack(bundle({ "assets/index-a.css": `${CSS}.md\\:flex{display:flex}.w-\\[3px\\]{width:3px}.a\\/b{color:red}` }));
  assert.equal(run.code, 0, run.all);
});

test("a page or a sheet that is not UTF-8 text is refused", () => {
  const page = INDEX.replace("</body>", "<script>alert(1)</script></body>");
  refused({ "index.html": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(page, "utf16le")]) }, /index\.html.*UTF-8/);
  const big = Buffer.from(page, "utf16le").swap16();
  refused({ "index.html": Buffer.concat([Buffer.from([0xfe, 0xff]), big]) }, /index\.html.*UTF-8/);
  refused({ "index.html": Buffer.from(page, "utf16le") }, /index\.html.*UTF-8/);
  // Its mark alone says so, even over text that holds no NUL byte.
  refused({ "assets/index-a.css": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("\u4e2d\u6587", "utf16le")]) }, /index-a\.css.*UTF-8/);
  refused({ "boot.css": Buffer.from("html{background:#000}\0") }, /boot\.css.*UTF-8/);
  // A UTF-8 mark at the start is UTF-8 still.
  const run = pack(bundle({ "index.html": `\uFEFF${INDEX}` }));
  assert.equal(run.code, 0, run.all);
});

test("the addresses a ping or an imagesrcset names are read", () => {
  const body = (markup) => ({ "index.html": INDEX.replace("</body>", `${markup}</body>`) });
  refused(body('<a href="./favicon.svg" ping="./favicon.svg https://host.example.com/p">x</a>'), /absolute.*https:\/\/host/);
  refused(
    { "index.html": INDEX.replace("<title>", '<link rel=preload as=image imagesrcset="./favicon.svg 1x, /x.png 2x"><title>') },
    /absolute.*\/x\.png/,
  );
});

test("every candidate of a srcset is an address", () => {
  refused({ "index.html": INDEX.replace("</body>", '<img srcset="./favicon.svg 1x, /x.png 2x"></body>') }, /absolute.*\/x\.png/);
});

test("a url() in a style attribute or a style element is an address", () => {
  refused({ "index.html": INDEX.replace("</body>", '<div style="background:url(/x.png)"></div></body>') }, /absolute.*\/x\.png/);
  refused({ "index.html": INDEX.replace("</body>", "<style>.a{background:url(/y.png)}</style></body>") }, /absolute.*\/y\.png/);
});

test("the bare strings of an image-set() are addresses, in a sheet, a style attribute or a style element", () => {
  refused({ "assets/index-a.css": `${CSS}.d{background:image-set("/x.png" 1x,'./font.woff2' 2x)}` }, /absolute.*\/x\.png/);
  refused({ "assets/index-a.css": `${CSS}.d{background:-webkit-image-set('gone.png' 1x)}` }, /gone\.png.*not in the bundle/);
  refused({ "index.html": INDEX.replace("</body>", '<div style="background:image-set(\'/x.png\' 1x)"></div></body>') }, /absolute.*\/x\.png/);
  refused({ "index.html": INDEX.replace("</body>", '<style>.a{background:image-set("/y.png" 1x)}</style></body>') }, /absolute.*\/y\.png/);
});

test("a link in the bundle is refused: the platform takes files only", () => {
  const b = bundle();
  const elsewhere = mkdtempSync(join(tmpdir(), "anna-pack-link-"));
  roots.push(elsewhere);
  writeFileSync(join(elsewhere, "secret.txt"), "x");
  // A junction needs no privilege on Windows; elsewhere the type is ignored and a link is made.
  const link = join(b.dir, "assets", "linked");
  symlinkSync(elsewhere, link, "junction");
  try {
    const run = pack(b);
    assert.equal(run.code, 1, run.all);
    assert.match(run.err, /assets\/linked is a link/);
    assert.equal(existsSync(join(b.out, "bundle")), false);
  } finally {
    // The link alone, before any folder around it is removed.
    unlinkSync(link);
  }
  assert.ok(existsSync(join(elsewhere, "secret.txt")));
});

test("an absolute address in the page is refused, in the head or the body", () => {
  refused({ "index.html": INDEX.replace("./assets/index-a.js", "/assets/index-a.js") }, /absolute.*\/assets\/index-a\.js/);
  refused({ "index.html": INDEX.replace("./assets/index-a.css", "https://cdn.example.com/a.css") }, /absolute.*https:/);
  refused({ "index.html": INDEX.replace("./favicon.svg?v=2#mark", "//cdn.example.com/f.svg") }, /absolute.*\/\/cdn/);
});

test("an absolute address in a stylesheet's url() is refused", () => {
  refused({ "assets/index-a.css": `${CSS}.d{background:url(/x.png)}` }, /assets\/index-a\.css.*absolute.*\/x\.png/);
  refused({ "assets/index-a.css": `${CSS}.d{background:url("https://cdn.example.com/x.png")}` }, /absolute.*https:/);
  refused({ "boot.css": "@import 'https://cdn.example.com/x.css';" }, /boot\.css.*absolute/);
});

test("a file the page or a stylesheet names, and the bundle lacks, is refused", () => {
  // The main stylesheet sits at the end of the body: it is read there too.
  refused({ "index.html": INDEX.replace("./assets/index-a.css", "./assets/gone.css") }, /assets\/gone\.css.*not in the bundle/);
  refused({ "assets/font.woff2": null }, /font\.woff2.*not in the bundle/);
  refused({ "index.html": INDEX.replace("</body>", '<img src="../outside.png"></body>') }, /\.\.\/outside\.png, outside the bundle/);
});

test("a file over 10 MB is refused", () => {
  refused({ "assets/big.png": Buffer.alloc(10 * MB + 1) }, /assets\/big\.png.*10 MB/);
  const run = pack(bundle({ "assets/big.png": Buffer.alloc(10 * MB) }));
  assert.equal(run.code, 0, run.all);
});

test("a file of a type the platform does not take is refused", () => {
  refused({ "assets/tool.exe": "MZ" }, /assets\/tool\.exe.*type/);
});

test("a path out of the platform's form is refused", () => {
  refused({ "assets/bad name.js": "x" }, /assets\/bad name\.js.*path/);
  refused({ "assets/é.js": "x" }, /path/);
});

test("more than 2,000 files are refused, and more than 200 are warned of", () => {
  const many = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`assets/f${i}.txt`, "x"]));
  refused(many(2000 - 5), /2,000 files/);
  const run = pack(bundle(many(200 - 5)));
  assert.equal(run.code, 0, run.all);
  assert.match(run.all, /201 files/);
  assert.match(run.all, /more than 200 files/);
  const fine = pack(bundle(many(200 - 6)));
  assert.equal(fine.code, 0, fine.all);
  assert.doesNotMatch(fine.all, /more than 200 files/);
});

test("more than 50 MB in all is refused", () => {
  const heavy = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`assets/p${i}.png`, Buffer.alloc(9 * MB)]));
  refused(heavy, /50 MB/);
});

test("a bundle without index.html is refused", () => {
  refused({ "index.html": null }, /index\.html/);
});

test("a bundle that is not the browser edition is refused", () => {
  refused({ "assets/index-a.js": "export{};" }, /evermind-anna-edition/);
  refused({ "assets/index-a.js": 'const m="evermind-anna-edition",u="api/characters";export{m,u};' }, /api\/characters/);
});

test("the probe enters a bundle only with --probe, and --probe only with the probe", () => {
  const probe = { "assets/probe-a.js": 'const p="evermind-platform-probe";export{p};' };
  refused(probe, /evermind-platform-probe.*--probe/);
  refused({}, /--probe.*evermind-platform-probe/, "--probe");
  const run = pack(bundle(probe), "--probe");
  assert.equal(run.code, 0, run.all);
});

test("pack clears what it wrote before, even when the bundle is then refused, and leaves the rest", () => {
  const b = bundle({ "index.html": null });
  mkdirSync(join(b.out, "bundle"), { recursive: true });
  mkdirSync(join(b.out, ".anna"), { recursive: true });
  writeFileSync(join(b.out, "bundle", "stale.js"), "x");
  writeFileSync(join(b.out, "app.json"), "{}");
  writeFileSync(join(b.out, "manifest.json"), "{}");
  writeFileSync(join(b.out, "validate.txt"), "old");
  writeFileSync(join(b.out, ".anna", "kept"), "the tool's own");
  const run = pack(b);
  assert.equal(run.code, 1, run.all);
  assert.deepEqual(readdirSync(b.out), [".anna"]);
  assert.equal(readFileSync(join(b.out, ".anna", "kept"), "utf8"), "the tool's own");
});

test("a run refused for its arguments still clears what the last run wrote", () => {
  const b = bundle();
  const good = pack(b, "--slug", "my-story-app", "--name", "Evermind", "--category", "entertainment");
  assert.equal(good.code, 0, good.all);
  assert.ok(existsSync(join(b.out, "app.json")));
  const bad = pack(b, "--slug", "Not_A_Slug", "--name", "Evermind", "--category", "entertainment");
  assert.equal(bad.code, 1, bad.all);
  assert.deepEqual(readdirSync(b.out), []);
});

/** The package's own files copied in a temporary folder, for the runs that aim --out at the package
 *  itself: should the guard ever fail, the copy is what gets cleared, never the repository. */
function packageCopy() {
  const root = mkdtempSync(join(tmpdir(), "anna-pack-own-"));
  roots.push(root);
  const own = join(root, "integrations", "anna");
  mkdirSync(own, { recursive: true });
  for (const name of ["pack.mjs", "checks.mjs", "platform.json", "manifest.json"]) copyFileSync(join(HERE, "..", name), join(own, name));
  return { root, own };
}

function packWith(script, dir, out) {
  const run = spawnSync(process.execPath, [script, "--bundle", dir, "--out", out], { encoding: "utf8" });
  return { code: run.status, err: run.stderr, all: run.stdout + run.stderr };
}

test("an --out that is the package's folder, or a folder above it, is refused, and nothing is cleared", () => {
  const b = bundle();
  const { root, own } = packageCopy();
  const script = join(own, "pack.mjs");
  for (const out of [own, join(own, ".."), root]) {
    const run = packWith(script, b.dir, out);
    assert.equal(run.code, 1, run.all);
    assert.match(run.err, /--out/);
    assert.ok(existsSync(join(own, "manifest.json")), `--out ${out} cleared the manifest`);
  }
});

test("an --out that reaches the package's folder by another way of writing it is refused", () => {
  const b = bundle();
  const { root, own } = packageCopy();
  const script = join(own, "pack.mjs");
  // A junction needs no privilege on Windows; elsewhere the type is ignored and a link is made.
  const link = join(root, "link");
  symlinkSync(own, link, "junction");
  const outs = [link, join(link, "."), `${link}${sep}`].map((out) => [out, /--out .* holds this folder/]);
  if (process.platform === "win32") {
    // The long form of the same path, and the same disk reached as a share: a share is never
    // known to be another folder, so it is refused as such.
    outs.push([`\\\\?\\${own}`, /--out .* holds this folder/]);
    const share = `\\\\localhost\\${own[0]}$${own.slice(2)}`;
    if (/^[a-z]:\\/i.test(own) && existsSync(share)) outs.push([share, /--out .* is not on the same disk/]);
  }
  try {
    for (const [out, why] of outs) {
      const run = packWith(script, b.dir, out);
      assert.equal(run.code, 1, `--out ${out}:\n${run.all}`);
      assert.match(run.err, why);
      assert.ok(existsSync(join(own, "manifest.json")), `--out ${out} cleared the manifest`);
    }
  } finally {
    // The link alone, before any folder around it is removed.
    unlinkSync(link);
  }
});

test("an --out that is the bundle, holds it or lies in it is refused before anything is cleared", () => {
  const b = bundle({ "manifest.json": "{}", "app.json": "{}" });
  const root = dirname(b.dir);
  const before = listed(b.dir).sort();
  const link = join(root, "link");
  symlinkSync(root, link, "junction");
  try {
    for (const [dir, out] of [
      [b.dir, root],
      [b.dir, b.dir],
      [b.dir, join(b.dir, "out")],
      [b.dir, join(b.dir, "assets", "not-yet", "out")],
      [b.dir, link],
      [join(link, "bundle"), join(link, "bundle", "out")],
    ]) {
      const run = packWith(PACK, dir, out);
      assert.equal(run.code, 1, `--bundle ${dir} --out ${out}:\n${run.all}`);
      assert.match(run.err, /--bundle/);
      assert.deepEqual(listed(b.dir).sort(), before, `--bundle ${dir} --out ${out} touched the bundle`);
    }
  } finally {
    unlinkSync(link);
  }
});
