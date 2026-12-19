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

/** The addresses of a stylesheet, comments left out: each `url()`, each `@import`, and the bare
 *  strings an `image-set()` takes as images. */
function stylesheetAddresses(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found = [];
  for (const match of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/gi))
    found.push(match[1] ?? match[2] ?? match[3] ?? "");
  for (const match of text.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) found.push(match[1] ?? match[2]);
  for (const match of text.matchAll(/image-set\(/gi)) {
    let depth = 1;
    let end = match.index + match[0].length;
    while (end < text.length && depth > 0) {
      if (text[end] === "(") depth += 1;
      if (text[end] === ")") depth -= 1;
      end += 1;
    }
    // Its url() are read above; what is left quoted is an image too.
    const inside = text.slice(match.index + match[0].length, end - 1).replace(/url\([^)]*\)/gi, "");
    for (const string of inside.matchAll(/"([^"]*)"|'([^']*)'/g)) found.push(string[1] ?? string[2]);
  }
  return found;
}

const RAW_TEXT = new Set(["script", "style"]);

/** The tags of a page with their attributes, read as a browser reads them: a slash, or nothing at
 *  all after a quoted value, separates attributes as a space does; a comment ends at `-->` or
 *  `--!>`; the content of a script or a style is not markup, and is returned apart. A tag still
 *  open at the end of the page is reported, since nobody can say what it does. */
function pageOf(html) {
  const tags = [];
  const raw = [];
  let unreadable = 0;
  let at = 0;
  const skipTo = (marker) => {
    const end = html.indexOf(marker, at);
    at = end < 0 ? html.length : end + marker.length;
  };
  while ((at = html.indexOf("<", at)) >= 0) {
    if (html.startsWith("<!--", at)) {
      const rest = html.slice(at + 4);
      const empty = /^-?>/.exec(rest);
      if (empty) {
        at += 4 + empty[0].length;
        continue;
      }
      const end = /--!?>/.exec(rest);
      at = end ? at + 4 + end.index + end[0].length : html.length;
      continue;
    }
    const next = html[at + 1] ?? "";
    if (next === "!" || next === "?" || (next === "/" && /[a-z]/i.test(html[at + 2] ?? ""))) {
      skipTo(">");
      continue;
    }
    if (!/[a-z]/i.test(next)) {
      at += 1;
      continue;
    }
    // A start tag: its name, then its attributes up to the closing `>`.
    let i = at + 1;
    while (i < html.length && !/[\s/>]/.test(html[i])) i += 1;
    const name = html.slice(at + 1, i).toLowerCase();
    const attrs = new Map();
    let closed = false;
    while (i < html.length) {
      while (i < html.length && /[\s/]/.test(html[i])) i += 1;
      if (html[i] === ">") {
        closed = true;
        i += 1;
        break;
      }
      const start = i;
      i += 1;
      while (i < html.length && !/[\s/>=]/.test(html[i])) i += 1;
      const attr = html.slice(start, i).toLowerCase();
      let value = "";
      let j = i;
      while (j < html.length && /\s/.test(html[j])) j += 1;
      if (html[j] === "=") {
        j += 1;
        while (j < html.length && /\s/.test(html[j])) j += 1;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1);
          if (end < 0) {
            i = html.length;
            break;
          }
          value = html.slice(j + 1, end);
          j = end + 1;
        } else {
          const begin = j;
          while (j < html.length && !/[\s>]/.test(html[j])) j += 1;
          value = html.slice(begin, j);
        }
        i = j;
      }
      if (!attrs.has(attr)) attrs.set(attr, value);
    }
    if (!closed) {
      unreadable += 1;
      break;
    }
    tags.push({ name, attrs });
    at = i;
    if (RAW_TEXT.has(name)) {
      const end = html.slice(at).search(new RegExp(`</${name}[\\s/>]`, "i"));
      const stop = end < 0 ? html.length : at + end;
      raw.push({ name, content: html.slice(at, stop) });
      at = stop;
    }
  }
  return { tags, raw, unreadable };
}

function checkPage(path, html, present, problems) {
  const { tags, raw, unreadable } = pageOf(html);
  if (unreadable > 0) problems.push(`${path} ends in a tag that cannot be read: a tag left open may do anything.`);
  for (const { name, attrs } of tags) {
    if (name === "meta" && (attrs.get("http-equiv") ?? "").trim().toLowerCase() === "refresh")
      problems.push(`${path} sets a refresh: a page that sends elsewhere leaves the bundle.`);
    if (attrs.has("srcdoc"))
      problems.push(`${path} sets srcdoc on <${name}>: a page written inside an attribute is not read here.`);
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
