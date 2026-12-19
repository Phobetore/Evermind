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
const ADDRESSES = new Set([
  "src",
  "href",
  "srcset",
  "imagesrcset",
  "ping",
  "poster",
  "data",
  "action",
  "formaction",
  "xlink:href",
  "background",
]);
// Attributes that hold several addresses: candidates split by commas, each followed by its size,
// or addresses split by spaces.
const CANDIDATES = new Set(["srcset", "imagesrcset"]);
const SPACED = new Set(["ping"]);

// The named character references a compared value may hold, as the browser decodes them; any other
// `&name;` there is refused rather than guessed. Those that can spell a keyword or an address are
// all here; the rest of the browser's list stands for letters no address or keyword is made of.
const NAMED = {
  amp: "&",
  AMP: "&",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: "\u00a0",
  colon: ":",
  sol: "/",
  bsol: "\\",
  period: ".",
  comma: ",",
  semi: ";",
  equals: "=",
  num: "#",
  quest: "?",
  excl: "!",
  lpar: "(",
  rpar: ")",
  lsqb: "[",
  rsqb: "]",
  lbrack: "[",
  rbrack: "]",
  lcub: "{",
  rcub: "}",
  lbrace: "{",
  rbrace: "}",
  percnt: "%",
  plus: "+",
  ast: "*",
  midast: "*",
  commat: "@",
  dollar: "$",
  lowbar: "_",
  UnderBar: "_",
  grave: "`",
  DiacriticalGrave: "`",
  Hat: "^",
  verbar: "|",
  vert: "|",
  VerticalLine: "|",
  Tab: "\t",
  NewLine: "\n",
};
// Those the browser also decodes without their semicolon, unless an `=` follows.
const LEGACY = new Set(["amp", "AMP", "lt", "LT", "gt", "GT", "quot", "QUOT", "nbsp"]);

/** What the browser reads in an attribute's value: its character references decoded. `unknown`
 *  lists the `&name;` this reader cannot decode. */
function decodeReferences(value) {
  const unknown = [];
  // Leading zeros count for nothing, and a number past the last code point stands for U+FFFD.
  const point = (digits, base) => {
    const n = Number.parseInt(digits.replace(/^0+/, "") || "0", base);
    return n === 0 || !(n <= 0x10ffff) || (n >= 0xd800 && n <= 0xdfff) ? "\ufffd" : String.fromCodePoint(n);
  };
  const text = value.replace(
    /&(?:#([0-9]+);?|#[xX]([0-9a-fA-F]+);?|([A-Za-z][A-Za-z0-9]*)(;?))/g,
    (whole, decimal, hex, name, semicolon, at, all) => {
      if (decimal !== undefined) return point(decimal, 10);
      if (hex !== undefined) return point(hex, 16);
      if (semicolon) {
        if (Object.hasOwn(NAMED, name)) return NAMED[name];
        unknown.push(whole);
        return whole;
      }
      if (LEGACY.has(name) && all[at + whole.length] !== "=") return NAMED[name];
      return whole;
    },
  );
  return { text, unknown };
}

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

/** A sheet with its escapes undone, as the browser reads them: a backslash and one to six hex
 *  digits (and one white space after them) stand for that code point, a backslash and a line
 *  break for nothing, a backslash and any other character for that character. */
function unescapeCss(text) {
  return text.replace(/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\r\n\f])|([\s\S]))/g, (_, hex, newline, char) => {
    if (hex !== undefined) {
      const n = Number.parseInt(hex, 16);
      return n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? "\ufffd" : String.fromCodePoint(n);
    }
    return newline !== undefined ? "" : char;
  });
}

/** The addresses of a stylesheet, comments left out, read as written and read once more with its
 *  escapes undone (`u\72l(` is a url(), `@\69mport` an @import): utility classes are full of
 *  escapes, so a backslash alone is no reason to refuse. */
function stylesheetAddresses(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found = addressesOfSheet(text);
  const unescaped = unescapeCss(text);
  if (unescaped !== text) for (const address of addressesOfSheet(unescaped)) if (!found.includes(address)) found.push(address);
  return found;
}

/** Each `url()`, each `@import`, and the bare strings an `image-set()` takes as images. */
function addressesOfSheet(text) {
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
// The elements whose content the browser reads by other rules than the page's own.
const FOREIGN = new Set(["svg", "math"]);

/** The tags of a page with their attributes, read as a browser reads them: a slash, or nothing at
 *  all after a quoted value, separates attributes as a space does; a comment ends at `-->` or
 *  `--!>`; the content of a script or a style is not markup, and is returned apart. A tag still
 *  open at the end of the page is reported, since nobody can say what it does. */
function pageOf(html) {
  const tags = [];
  const raw = [];
  const foreignStyles = [];
  let foreign = null;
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
    // Inside svg or math, a style element is markup, and where those end is not followed here
    // (an HTML element inside them may close them, a foreignObject reopens HTML): a style
    // element after either is reported, whatever lies between.
    if (FOREIGN.has(name)) foreign ??= name;
    else if (name === "style" && foreign) foreignStyles.push(foreign);
    at = i;
    if (RAW_TEXT.has(name)) {
      const end = html.slice(at).search(new RegExp(`</${name}[\\s/>]`, "i"));
      const stop = end < 0 ? html.length : at + end;
      raw.push({ name, content: html.slice(at, stop) });
      at = stop;
    }
  }
  return { tags, raw, unreadable, foreignStyles };
}

function checkPage(path, html, present, problems) {
  const { tags, raw, unreadable, foreignStyles } = pageOf(html);
  if (unreadable > 0) problems.push(`${path} ends in a tag that cannot be read: a tag left open may do anything.`);
  for (const foreign of foreignStyles)
    problems.push(`${path} holds a <style> after an <svg> or a <math> (<${foreign}>): inside one, it is markup, not a sheet.`);
  for (const { name, attrs } of tags) {
    // A value as the browser reads it, its character references decoded.
    const read = (attr) => {
      if (!attrs.has(attr)) return undefined;
      const { text, unknown } = decodeReferences(attrs.get(attr));
      for (const reference of unknown)
        problems.push(`${path} gives ${attr} on <${name}> a character reference this reader does not know, ${reference}: it is refused rather than guessed.`);
      return text;
    };
    if (name === "meta" && (read("http-equiv") ?? "").trim().toLowerCase() === "refresh")
      problems.push(`${path} sets a refresh: a page that sends elsewhere leaves the bundle.`);
    if (attrs.has("srcdoc"))
      problems.push(`${path} sets srcdoc on <${name}>: a page written inside an attribute is not read here.`);
    // The platform's policy runs no script written in the page, nor any handler.
    if (name === "script" && !attrs.has("src"))
      problems.push(`${path} holds an inline script: the platform's policy runs only script files of the bundle.`);
    for (const attr of attrs.keys())
      if (/^on[a-z]+$/.test(attr))
        problems.push(`${path} sets ${attr} on <${name}>: the platform's policy runs no handler written in the page.`);
    if (name === "meta" && (read("name") ?? "").trim().toLowerCase() === "viewport")
      problems.push(`${path} sets a viewport: the platform's frame sets its own.`);
    if (name === "base") problems.push(`${path} holds a <base>: the platform serves the bundle under a path of its own.`);
    for (const attr of attrs.keys()) {
      if (!ADDRESSES.has(attr)) continue;
      const value = read(attr);
      const addresses = CANDIDATES.has(attr)
        ? value.split(",").map((part) => part.trim().split(/\s+/)[0])
        : SPACED.has(attr)
          ? value.split(/\s+/).filter(Boolean)
          : [value];
      for (const address of addresses)
        checkAddress(address, path, present, problems, { allowData: name !== "script" });
    }
    if (attrs.has("style"))
      for (const address of stylesheetAddresses(read("style"))) checkAddress(address, path, present, problems);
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

    const bytes = readFileSync(join(dir, file.path));
    // A page or a sheet in UTF-16 is read by the browser as written, and by this check as noise.
    const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
    if ((type === ".html" || type === ".css") && (utf16 || bytes.includes(0))) {
      problems.push(`${file.path} is not UTF-8 text (a UTF-16 mark, or a NUL byte): the browser would read it otherwise than this check does.`);
      continue;
    }
    const text = bytes.toString("utf8");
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
