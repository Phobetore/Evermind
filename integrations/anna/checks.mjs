// What the platform refuses in a bundle, checked here without an account: its limits and forms
// are read from platform.json, where each carries its source. Each problem found is one sentence
// that says which file and why, so that a refused bundle can be mended without guessing.
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { extname, join, posix } from "node:path";

// The browser edition's own build says what it is: this mark is in its code alone (host.ts), and
// the HTTP edition's source is not (it would call a server the platform does not have).
export const EDITION_MARK = "evermind-anna-edition";
export const HTTP_SOURCE = "api/characters";
// The probe, a dashboard for measuring the platform, is built apart and never shipped to anyone.
export const PROBE_MARK = "evermind-platform-probe";

const TEXT = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg", ".txt"]);
// Attributes whose value the browser fetches or follows.
const ADDRESSES = new Set(["src", "href", "srcset", "poster", "data", "action", "formaction", "xlink:href", "background"]);

const megabytes = (bytes) => `${Math.round((bytes / (1024 * 1024)) * 100) / 100} MB`;
const thousands = (n) => n.toLocaleString("en-US");

/** Every regular file under `dir`, as a path with forward slashes, with its size. */
function filesOf(dir, problems, prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${prefix}${entry.name}`;
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      problems.push(`${path} is a link: the platform takes files only.`);
      return [];
    }
    if (stat.isDirectory()) return filesOf(full, problems, `${path}/`);
    return [{ path, size: stat.size }];
  });
}

/** An address the platform cannot serve from the bundle: from the root of a site, another site,
 *  or a scheme. The bundle is served under a path of its own, so only a relative address holds. */
const isAbsolute = (address) => /^[a-z][a-z0-9+.-]*:/i.test(address) || address.startsWith("/") || address.startsWith("\\");

/** Checks one address read in `from`. Fragments alone point inside the page; `data:` carries its
 *  content with it. */
function checkAddress(address, from, present, problems, { allowData = true } = {}) {
  const value = address.trim();
  if (value === "" || value.startsWith("#")) return;
  if (allowData && /^data:/i.test(value)) return;
  if (isAbsolute(value)) {
    problems.push(`${from} names an absolute address, ${value}: only a relative address reaches the bundle on the platform.`);
    return;
  }
  const bare = value.replace(/[?#].*$/, "");
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // Left as written: it is then looked for as is.
  }
  const target = posix.normalize(posix.join(posix.dirname(from), decoded));
  if (target === ".." || target.startsWith("../")) {
    problems.push(`${from} names ${value}, outside the bundle.`);
    return;
  }
  if (!present.has(target)) problems.push(`${from} names ${value}, which is not in the bundle.`);
}

/** The `url()` and `@import` addresses of a stylesheet, comments left out. */
function stylesheetAddresses(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found = [];
  for (const match of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/gi))
    found.push(match[1] ?? match[2] ?? match[3] ?? "");
  for (const match of text.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) found.push(match[1] ?? match[2]);
  return found;
}

/** The tags of a page with their attributes, comments left out. The content of a script or a
 *  style is not markup, and is returned apart. */
function pageOf(html) {
  const text = html.replace(/<!--[\s\S]*?-->/g, "");
  const raw = [];
  const markup = text.replace(/<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi, (_, name, attrs, content) => {
    raw.push({ name: name.toLowerCase(), content });
    return `<${name}${attrs}></${name}>`;
  });
  const tags = [];
  for (const match of markup.matchAll(/<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*\/?>/g)) {
    const attrs = new Map();
    for (const attr of match[2].matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g))
      attrs.set(attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? "");
    tags.push({ name: match[1].toLowerCase(), attrs });
  }
  return { tags, raw };
}

function checkPage(path, html, present, problems) {
  const { tags, raw } = pageOf(html);
  for (const { name, attrs } of tags) {
    // The platform's policy runs no script written in the page, nor any handler.
    if (name === "script" && !attrs.has("src"))
      problems.push(`${path} holds an inline script: the platform's policy runs only script files of the bundle.`);
    for (const attr of attrs.keys())
      if (/^on[a-z]+$/.test(attr))
        problems.push(`${path} sets ${attr} on <${name}>: the platform's policy runs no handler written in the page.`);
    if (name === "meta" && (attrs.get("name") ?? "").trim().toLowerCase() === "viewport")
      problems.push(`${path} sets a viewport: the platform's frame sets its own.`);
    if (name === "base") problems.push(`${path} holds a <base>: the platform serves the bundle under a path of its own.`);
    for (const [attr, value] of attrs) {
      if (!ADDRESSES.has(attr)) continue;
      const addresses = attr === "srcset" ? value.split(",").map((part) => part.trim().split(/\s+/)[0]) : [value];
      for (const address of addresses)
        checkAddress(address, path, present, problems, { allowData: name !== "script" });
    }
    if (attrs.has("style"))
      for (const address of stylesheetAddresses(attrs.get("style"))) checkAddress(address, path, present, problems);
  }
  for (const { name, content } of raw)
    if (name === "style") for (const address of stylesheetAddresses(content)) checkAddress(address, path, present, problems);
}

/** The problems of the bundle in `dir` under the platform's rules (`platform.bundle`), and what it
 *  holds. `probe` says whether the probe is meant to be in it. */
export function checkBundle(dir, platform, { probe = false } = {}) {
  const rules = platform.bundle;
  const problems = [];
  const files = filesOf(dir, problems);
  const present = new Set(files.map((file) => file.path));
  const types = new Set(rules.types);
  const form = new RegExp(rules.path);

  if (!present.has(rules.entry)) problems.push(`The bundle has no ${rules.entry} at its root: the platform opens nothing else.`);
  if (files.length > rules.maxFiles)
    problems.push(`The bundle holds ${thousands(files.length)} files: the platform takes ${thousands(rules.maxFiles)} files at most.`);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > rules.maxTotalBytes)
    problems.push(`The bundle weighs ${megabytes(total)}: the platform takes ${megabytes(rules.maxTotalBytes)} in all at most.`);

  let edition = false;
  let probed = false;
  for (const file of files) {
    const type = extname(file.path).toLowerCase();
    if (!form.test(file.path)) problems.push(`${file.path} has a path out of the platform's form (${rules.path}).`);
    if (!types.has(type)) problems.push(`${file.path} is of a type the platform does not take (${type || "no extension"}).`);
    if (file.size > rules.maxFileBytes)
      problems.push(`${file.path} weighs ${megabytes(file.size)}: the platform takes ${megabytes(rules.maxFileBytes)} a file at most.`);
    if (!TEXT.has(type) || file.size > rules.maxFileBytes) continue;

    const text = readFileSync(join(dir, file.path), "utf8");
    if (text.includes(PROBE_MARK)) probed = true;
    if (type === ".js" || type === ".mjs") {
      if (text.includes(EDITION_MARK)) edition = true;
      if (text.includes(HTTP_SOURCE)) problems.push(`${file.path} names ${HTTP_SOURCE}: the HTTP edition's source is in the bundle.`);
    }
    if (type === ".html") checkPage(file.path, text, present, problems);
    if (type === ".css") for (const address of stylesheetAddresses(text)) checkAddress(address, file.path, present, problems);
  }

  if (!edition) problems.push(`No script of the bundle carries ${EDITION_MARK}: it is not the browser edition's build.`);
  if (probed && !probe) problems.push(`The bundle carries ${PROBE_MARK}, the probe: it enters a bundle only with --probe.`);
  if (probe && !probed) problems.push(`--probe was given, and the bundle does not carry ${PROBE_MARK}: it is not the probe's build.`);

  return { problems, files, total };
}
