import { expect, type APIRequestContext, type Locator, type Page, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";
import { API } from "../playwright.config";

/** The words of the interface in a language. */
export const strings = (locale: string) =>
  JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "src", "i18n", "locales", `${locale}.json`), "utf8"));

const wording = new Map<string, unknown>();

/** One sentence of the interface, by its key, in a language: `t("chat.ai.chip", { name })`. The
 *  {words} are filled as the product fills them, and a number is written plainly; a figure the
 *  test is there to check (a grouped number, a price) is passed typed, as the page shows it. A
 *  `count` picks the plural form the page picks. A key that is not in the file throws with its name,
 *  so that no test can pass on an empty string. */
export function t(key: string, vars?: Record<string, string | number>, locale = "en"): string {
  if (!wording.has(locale)) wording.set(locale, strings(locale));
  const find = (name: string): unknown =>
    name.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], wording.get(locale));
  const count = vars?.count;
  const plural = count === undefined ? undefined : Number(String(count).replace(/[^\d.]/g, ""));
  const form = plural === undefined ? undefined : find(`${key}_${new Intl.PluralRules(locale).select(plural)}`);
  const sentence = form ?? find(key);
  if (typeof sentence !== "string") throw new Error(`no sentence "${key}" in the ${locale} language file`);
  return sentence.replace(/\{(\w+)(:\w+)?\}/g, (whole, name: string, modifier?: string) => {
    const value = vars?.[name];
    if (value === undefined) return whole;
    if (typeof value === "number" && modifier) throw new Error(`"${key}" formats {${name}}: pass it typed, as the page shows it`);
    return String(value);
  });
}

/** The control that stops a reply, whatever it says: its name, or the one it takes while a stop waits
 *  to be heard. For a test that looks for it gone: a control stuck saying the stop is asked has not
 *  gone. A tap on Stop finds it by its name. */
export const stopControl = (page: Page, locale = "en") =>
  page.locator(["chat.input.stopTitle", "chat.input.stoppingTitle"]
    .map((key) => `button[title="${t(key, undefined, locale)}"]`).join(", "));

export const MOCK = `http://127.0.0.1:${process.env.E2E_MOCK_PORT ?? 5699}/v1`;

/** Seeding goes through the API, never the interface. A test that had to click
 *  its way to a conversation would fail for reasons that have nothing to do
 *  with what it is checking. */

/** An AI on its service, made as the page adds one; `changes` are then saved on it (an AI's own
 *  fields, such as `reply_cap`). A model already on that service is the AI already there. */
export async function addModel(
  request: APIRequestContext,
  { base_url, model, api_key = "none", name, changes }:
    { base_url: string; model: string; api_key?: string; name?: string; changes?: Record<string, unknown> },
): Promise<{ id: string; name: string }> {
  const made = await (await request.post(`${API}/api/models`, {
    data: { service: { provider: "openai-compatible", base_url, api_key }, models: [{ model, name }] },
  })).json();
  const ai = made.models[0];
  if (changes) await request.put(`${API}/api/models/${ai.id}`, { data: changes });
  return ai;
}

/** The mock server's own address, under which its paths choose an answer (/many/, /broken/…). */
export const MOCK_ROOT = MOCK.replace(/\/v1$/, "");

/** Sends what the page asks of a real service's address to another one: the chips name the real
 *  addresses, which nothing here may call. The page still sends the chip's family, so that
 *  OpenRouter's key check and prices are read as OpenRouter's. Only the probe and the add. */
export async function routeServiceTo(page: Page, from: string, to: string): Promise<void> {
  const moved = async (route: Route) => {
    const body = route.request().postDataJSON() as Record<string, unknown> | null;
    const service = (body && "service" in body ? body.service : body) as { base_url?: string } | null;
    if (service && typeof service.base_url === "string") service.base_url = service.base_url.replace(from, to);
    await route.continue({ postData: body === null ? undefined : JSON.stringify(body) });
  };
  await page.route("**/api/connections/probe", moved);
  await page.route("**/api/models", (route) => (route.request().method() === "POST" ? moved(route) : route.continue()));
}

/** Takes away, through the API, every AI whose service's address holds `fragment`; its service goes
 *  with the last of them. A service left with none is taken away too. The suite's server is shared
 *  between tests and a retry: a test that counts begins with this. */
export async function forgetServices(request: APIRequestContext, fragment: string): Promise<void> {
  const ais = await (await request.get(`${API}/api/models`)).json();
  for (const ai of ais as { id: string; service: { base_url: string } }[]) {
    if (ai.service.base_url.includes(fragment)) await request.delete(`${API}/api/models/${ai.id}`);
  }
  const services = await (await request.get(`${API}/api/connections`)).json();
  for (const service of services as { id: string; base_url: string; model_count: number }[]) {
    if (service.base_url.includes(fragment) && service.model_count === 0) {
      await request.delete(`${API}/api/connections/${service.id}`);
    }
  }
}

async function defaultModel(request: APIRequestContext): Promise<string> {
  const existing = await (await request.get(`${API}/api/models`)).json();
  const found = existing.find((ai: { name: string }) => ai.name === "e2e");
  if (!found) {
    const ai = await addModel(request, { base_url: MOCK, model: "evermind-demo", name: "e2e" });
    await request.put(`${API}/api/models/${ai.id}`, { data: { is_default: true } });
    return ai.id;
  }
  if (!found.is_default) {
    await request.put(`${API}/api/models/${found.id}`, { data: { is_default: true } });
  }
  return found.id;
}

export async function makeCharacter(request: APIRequestContext, fields: Record<string, unknown> = {}) {
  await defaultModel(request);
  return (await request.post(`${API}/api/characters`, {
    data: {
      name: "Vane",
      kind: "character",
      tagline: "Made for a test",
      description: "Terse. Does not repeat herself.",
      greeting: "The door was already open.",
      ...fields,
    },
  })).json();
}

export async function makeConversation(request: APIRequestContext, fields: Record<string, unknown> = {}) {
  const character = await makeCharacter(request, fields);
  return (await request.post(`${API}/api/conversations`, {
    data: { character_id: character.id },
  })).json();
}

/** A conversation with one exchange already in it. `slowly` puts a marker in it that the mock model
 *  answers at a crawl: a test about what happens during a reply needs one still going when it looks,
 *  and sleeps tuned to one machine fail on another. */
export async function conversationWithReply(
  request: APIRequestContext,
  { slowly = false, failing = false, failsMidway = false, acts = false, silent = false, quiet = false, says }: {
    slowly?: boolean;
    failing?: boolean;
    /** The model writes four words and the connection to it breaks. */
    failsMidway?: boolean;
    /** The reply is one action, between asterisks. */
    acts?: boolean;
    /** The model ends its reply without a word. */
    silent?: boolean;
    /** The model takes eight seconds over its first word. */
    quiet?: boolean;
    /** The reply is this word, then numbers, then "end" and this word. */
    says?: string;
  } = {},
) {
  const convo = await makeConversation(request);
  await chat(request, { conversation_id: convo.id, mode: "send", content: "Tell me." });
  // After the first reply, not before: the markers are for the turn the test is
  // about, and putting them in the message would make setting up slow too.
  const markers = [
    slowly && "SLOWLY",
    failing && "MOCK_FAILS", // a model that refuses a couple of seconds into a turn
    failsMidway && "MOCK_FAILS_MIDWAY",
    acts && "MOCK_ACTS",
    silent && "MOCK_SILENT",
    quiet && "MOCK_QUIET",
    says && `MOCK_SAYS_${says}`,
  ].filter(Boolean);
  if (markers.length) {
    await request.patch(`${API}/api/conversations/${convo.id}`, {
      data: { author_note: markers.join(" ") },
    });
  }
  return (await request.get(`${API}/api/conversations/${convo.id}`)).json();
}

export async function conversation(request: APIRequestContext, id: string) {
  return (await request.get(`${API}/api/conversations/${id}`)).json();
}

/** Whether an address reads the conversation, with its messages or without, as the side panel does. */
export const readOf = (id: string) => (url: string | URL) =>
  new URL(url).pathname.endsWith(`/api/conversations/${id}`);

/** The server's own account of whether a reply is being written. */
export async function turnRunning(request: APIRequestContext, id: string): Promise<boolean> {
  return (await (await request.get(`${API}/api/conversations/${id}/turn`)).json()).running;
}

/** Settles once the page has heard that the reply it asked for has ended: the server's answer to
 *  the request, then its word, read by the page, that nothing is being written any more. What the
 *  page does at a reply's end is looked for from there, not from the click: how long the reply
 *  takes is the model's and the machine's. Called before the click. */
export function replyEnds(page: Page, id: string): Promise<unknown> {
  let asked = false;
  return page.waitForResponse(async (r) => {
    const method = r.request().method();
    const where = new URL(r.url()).pathname;
    if (method === "POST" && where.endsWith("/api/chat")) asked = true;
    else if (asked && method === "GET" && where.endsWith(`/api/conversations/${id}/turn`)) {
      // A read the page gave up on brings no word.
      return (await r.json().catch(() => ({ running: true }))).running === false;
    }
    return false;
  });
}

/** Settles once the page has heard that the card it follows has ended: the server's word, read by
 *  the page, that the job no longer runs, or the answer to its Stop. What the form shows at a card's
 *  end is looked for from there: how long the card takes is the model's and the machine's. Called
 *  before what begins the job. */
export function cardEnds(page: Page): Promise<unknown> {
  return page.waitForResponse(async (r) => {
    const method = r.request().method();
    if (method !== "GET" && method !== "DELETE") return false;
    if (!/\/api\/characters\/assist\/[^/]+$/.test(new URL(r.url()).pathname)) return false;
    // A read the page gave up on brings no word.
    return (await r.json().catch(() => ({ running: true }))).running === false;
  });
}

/** A card being written whose end is the test's to give, with what the model wrote: the page finds it
 *  running until then, `shown` being what the server says of it. */
export async function heldJob(page: Page, id: string, shown: Record<string, unknown> = {}) {
  const running = {
    id, running: true, seconds: 1, thought: 0, written: 0, fields: [], lore: 0, writing: null,
    draft: null, missing: [], cut: false, unread: false, stopped: false, error: null, ...shown,
  };
  let now: Record<string, unknown> = running;
  await page.route("**/api/characters/assist", (route) => route.fulfill({ status: 202, json: { id } }));
  await page.route(`**/api/characters/assist/${id}`, (route) => route.fulfill({ json: now }));
  return { ends: (how: Record<string, unknown>) => { now = { ...running, running: false, ...how }; } };
}

/** Settles once the server has answered the page's Remember, which is when the panel shows what it wrote. */
export const remembered = (page: Page) =>
  page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/memories/extract"));

/** A turn asked for as another device would, and its reply written: the server answers as soon
 *  as it has the message. */
export async function chat(request: APIRequestContext, data: { conversation_id: string } & Record<string, unknown>) {
  const answer = await request.post(`${API}/api/chat`, { data: { message_mode: "say", ...data } });
  await expect.poll(() => turnRunning(request, data.conversation_id), { timeout: 60_000 }).toBe(false);
  return answer;
}

/** Ends a reply and waits for the server to say it has ended. A turn carries on
 *  with nobody watching, so a slow one left behind would go on writing into the
 *  tests that come next. Only for a turn the server already has: a stop that
 *  overtakes the request starting it stops nothing. */
export async function stopTurn(request: APIRequestContext, id: string) {
  await request.delete(`${API}/api/conversations/${id}/turn`);
  await expect.poll(() => turnRunning(request, id), {
    message: "the reply kept being written after it was stopped",
    timeout: 10_000,
  }).toBe(false);
}

/** What the page has thrown, by page: an error is a failure of the policy's test as much as a violation. */
const thrown = new WeakMap<Page, string[]>();

/** Keeps, from the next page the tab opens, each breach of the security policy as
 *  `${violatedDirective} ${blockedURI}` in `window.__violations`, and each error the page throws.
 *  Called before the first `goto`. */
export async function watchPolicy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const kept: string[] = [];
    (window as unknown as { __violations: string[] }).__violations = kept;
    document.addEventListener("securitypolicyviolation", (event) => {
      kept.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const errors: string[] = [];
  thrown.set(page, errors);
  page.on("pageerror", (error) => errors.push(`pageerror ${error.message}`));
}

/** The breaches the current document has seen, and the errors every page of the tab has thrown. */
export async function policyViolations(page: Page): Promise<string[]> {
  const seen = await page.evaluate(() => (window as unknown as { __violations?: string[] }).__violations ?? []);
  return [...seen, ...(thrown.get(page) ?? [])];
}

/** A tiny PNG, for anything that needs a file to upload. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** The tiny PNG carrying a card in a tEXt chunk named `chara`, before its end, as an old import found one. */
export function cardPortrait(card: unknown) {
  const body = Buffer.from(`tEXtchara\0${Buffer.from(JSON.stringify(card)).toString("base64")}`, "latin1");
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(body.length - 4, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return Buffer.concat([PNG.subarray(0, -12), chunk, PNG.subarray(-12)]);
}

/** Settles once the confirmation box a click has just opened hears its button that confirms. The
 *  box is deaf to it for half a second from the frame that draws it (DEAF_MS in Confirm.tsx), when
 *  the second press of a double tap would land there. The wait begins once a frame has passed since
 *  the box was in the page, so that one has drawn it: a slow machine only makes this longer. */
export async function boxHears(page: Page): Promise<void> {
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.evaluate(() => new Promise((framed) => requestAnimationFrame(() => requestAnimationFrame(framed))));
  await page.waitForTimeout(600);
}

/** Answers the confirmation box a click has just opened: the button that confirms (the last one) or
 *  Cancel, and waits for the box to close. */
export async function answer(page: Page, accept: boolean): Promise<void> {
  const box = page.getByRole("alertdialog");
  const buttons = box.getByRole("button");
  if (accept) await boxHears(page);
  // The cross is a button too, ahead of the two answers; the answer that confirms comes last.
  await (accept ? buttons.last() : box.getByRole("button", { name: "Cancel" })).click();
  await expect(box).toHaveCount(0);
}

/** A root size of the page's own, as Safari and Firefox set it for very large system text: given to
 *  `page.addInitScript` before the first `goto`, with "32px" (as display.spec.ts sets it). */
export function rootAt(size: string) {
  const set = () => document.documentElement.style.setProperty("font-size", size);
  if (document.documentElement) set();
  else document.addEventListener("DOMContentLoaded", set);
}

/** What is wrong with the names of a list under `within`, each beside its character after a point, as a person
 *  reads them: the bullet beside another line than the first, a line that begins with the point although
 *  the word before it would hold there, a title that holds on one line with its point cut all the same. */
export function namesHold(page: Page, within: string): Promise<string[]> {
  return page.locator(`${within} li`).evaluateAll((items) => items.flatMap((item) => {
    if (!item.textContent!.includes("·")) return [];
    const style = getComputedStyle(item);
    const wide = (text: string) => {
      const probe = document.createElement("span");
      probe.textContent = text;
      Object.assign(probe.style, { font: style.font, position: "absolute", visibility: "hidden", whiteSpace: "pre" });
      document.body.append(probe);
      const { width } = probe.getBoundingClientRect();
      probe.remove();
      return width;
    };
    const letters: { letter: string; line: number }[] = [];
    const texts = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      for (let at = 0; at < node.textContent!.length; at++) {
        const one = document.createRange();
        one.setStart(node, at);
        one.setEnd(node, at + 1);
        const box = [...one.getClientRects()].find(({ width }) => width > 0);
        if (box) letters.push({ letter: node.textContent![at], line: Math.round(box.bottom) });
      }
    }
    const said = item.textContent!.replace(/\s+/g, " ");
    const out: string[] = [];
    // The bullet is drawn on the line of what is first in the item, whatever box that is in.
    const mark = document.createElement("span");
    mark.textContent = "\u200b";
    item.prepend(mark);
    const marked = Math.round(mark.getBoundingClientRect().bottom);
    mark.remove();
    if (Math.abs(marked - letters[0].line) > 2) out.push(`the bullet is not beside the first line of "${said}"`);
    const dot = letters.findIndex(({ letter }) => letter === "·");
    const same = (a: number, b: number) => Math.abs(letters[a].line - letters[b].line) <= 2;
    const room = item.clientWidth;
    let first = dot - 1;
    while (first > 0 && !letters[first].letter.trim()) first--;
    while (first > 0 && letters[first - 1].letter.trim()) first--;
    const before = letters.slice(first, dot).map(({ letter }) => letter).join("").trim();
    if (!letters.slice(0, dot).some((_, n) => same(n, dot) && letters[n].letter.trim()) && wide(`${before} ·`) < room) {
      out.push(`"${said}" has a line that begins with its point`);
    }
    const title = letters.slice(0, dot).map(({ letter }) => letter).join("").trim();
    if (wide(`${title} ·`) < room && !letters.slice(0, dot + 1).every((_, n) => same(n, 0))) out.push(`"${said}" is cut, though it holds on one line`);
    return out;
  }));
}

/** The language of every page the tab opens from the next one: given before the first `goto`. */
export async function inLocale(page: Page, locale: string): Promise<void> {
  await page.addInitScript((chosen) => localStorage.setItem("evermind:locale", chosen), locale);
}

/** What does not fit a phone, within the element `within` selects (the page by default): the page
 *  sliding sideways, a control past the screen's edges or wider than its own box, a select wider
 *  than the box it sits in, a word of a control's label broken in the middle. Each said in a line.
 *
 *  What it lets through, so that a clean result is not taken for more than it is: a word wider than
 *  the room its control has now (a control squeezed narrower than its words, as a flex item set to
 *  break anywhere is, passes); text inside a child set to break anywhere; text cut by an ellipsis in
 *  a child (the words are whole, only hidden); and anything that is not a button, a select, a link
 *  drawn as a button (a.btn) or a [role=button]: labels, headings, paragraphs and fields are not
 *  looked at, beyond the page sliding.
 *
 *  With `words`, everything written is looked at too, chips, labels and sentences alike: a text past
 *  the screen's edges, run out of the box it is written in (over the sides of a button, its own too),
 *  or hidden by one (an ellipsis, a clip, but not a box that scrolls that way: what is past its edge
 *  is reached); a word broken that a line of its own would hold; an icon squeezed by the words beside
 *  it; and a field's placeholder wider than the field, or taller than a text box. What a select has
 *  chosen is not: it is read whole once it is opened.
 *
 *  With `syllables` too, a word wider than its line is not let through either unless each of its
 *  lines but the last ends in the hyphen the browser draws where its language allows a cut: a word
 *  cut where the line ran out ("Starte / r") reads as two words. Text set to break anywhere, as a
 *  name or an address is on purpose, is let be. */
export async function misfits(page: Page, within = "body", { words = false, syllables = false } = {}): Promise<string[]> {
  // Measured in the page's own fonts: a fallback font has other widths.
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(([selector, words, syllables]) => {
    const found: string[] = [];
    const root = document.documentElement;
    const width = root.clientWidth;
    if (root.scrollWidth > width) found.push(`the page slides ${root.scrollWidth - width}px`);
    const main = document.querySelector("main");
    if (main && main.scrollWidth > main.clientWidth) found.push(`<main> slides ${main.scrollWidth - main.clientWidth}px`);
    const scope = document.querySelector(selector) ?? document.body;
    for (const el of scope.querySelectorAll<HTMLElement>("button, a.btn, select, [role=button]")) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || getComputedStyle(el).visibility === "hidden") continue;
      const name = (el.textContent?.trim() || el.getAttribute("aria-label") || el.tagName).slice(0, 40);
      // A rail of chips scrolls sideways on purpose.
      if (!el.closest(".overflow-x-auto") && (box.right > width + 0.5 || box.left < -0.5)) {
        found.push(`"${name}" at ${Math.round(box.left)}..${Math.round(box.right)} of ${width}`);
      }
      if (el.tagName === "SELECT") {
        const room = el.parentElement!.getBoundingClientRect();
        if (box.right > room.right + 0.5) found.push(`select "${name}" ${Math.round(box.width)} wide in ${Math.round(room.width)}`);
        continue;
      }
      if (el.scrollWidth > el.clientWidth + 1) found.push(`"${name}" ${el.scrollWidth} wide in ${el.clientWidth}`);
      const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        // An address or a key's end in the control, set to break anywhere on purpose.
        if (node.parentElement !== el && getComputedStyle(node.parentElement!).overflowWrap === "anywhere") continue;
        for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
          // Unless the word alone is wider than the control can hold.
          const style = getComputedStyle(el);
          const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          const long = [...range.getClientRects()].reduce((sum, r) => sum + r.width, 0);
          if (lines.size > 1 && long <= room) found.push(`"${word[0]}" broken in the middle in "${name}"`);
        }
      }
    }
    if (!words) return found;
    for (const icon of scope.querySelectorAll<SVGSVGElement>("svg[viewBox]")) {
      const { width: drawn, height } = icon.getBoundingClientRect();
      const { width: across, height: down } = icon.viewBox.baseVal;
      const whole = height * across / down;
      if (height > 0 && drawn < whole - 0.5) {
        const beside = icon.parentElement!.textContent!.trim().slice(0, 40);
        found.push(`an icon beside "${beside}" squeezed to ${Math.round(drawn)}px of ${Math.round(whole)}`);
      }
    }
    /** How wide a word is on one line: broken by the browser, it is drawn with a hyphen more. */
    const whole = (word: string, style: CSSStyleDeclaration) => {
      const probe = document.createElement("span");
      probe.textContent = word;
      for (const key of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "textTransform"] as const) probe.style[key] = style[key];
      Object.assign(probe.style, { position: "absolute", visibility: "hidden", whiteSpace: "pre" });
      document.body.append(probe);
      const { width } = probe.getBoundingClientRect();
      probe.remove();
      return width;
    };
    const written = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = written.nextNode(); node; node = written.nextNode()) {
      const text = node.textContent!.trim();
      const box = node.parentElement!;
      // What only a screen reader is told is drawn nowhere; a select draws its choices its own way.
      if (!text || !box.checkVisibility({ visibilityProperty: true }) || box.closest(".sr-only, select, textarea, script, style")) continue;
      // Under another name, where it is only so under a finger: what sr-only cuts it to.
      if (getComputedStyle(box).clipPath === "inset(50%)") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const lines = [...range.getClientRects()].filter((line) => line.width > 0);
      const left = Math.min(...lines.map((line) => line.left));
      const right = Math.max(...lines.map((line) => line.right));
      const name = text.slice(0, 40);
      if (right > width + 0.5 || left < -0.5) found.push(`the words "${name}" at ${Math.round(left)}..${Math.round(right)} of ${width}`);
      for (let el: HTMLElement | null = box; el && el !== main && el !== document.body; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.display === "inline" || style.display === "contents") continue;
        const own = el.getBoundingClientRect();
        // A button's sides are between its words and its edge: words over them sit off its middle.
        const sides = el.matches("button, a.btn") ? [parseFloat(style.paddingLeft), parseFloat(style.paddingRight)] : [0, 0];
        const out = Math.round(Math.max(right - (own.right - sides[1]), own.left + sides[0] - left));
        // Only a box that cuts hides: what one that scrolls has past its edge is reached by scrolling,
        // and a box may scroll one way and cut the other.
        const cuts = (overflow: string) => overflow === "hidden" || overflow === "clip";
        const hides = (cuts(style.overflowX) && el.scrollWidth > el.clientWidth + 1)
          || (cuts(style.overflowY) && el.scrollHeight > el.clientHeight + 1);
        if (out > 1) found.push(`the words "${name}" run out of their box by ${out}px`);
        else if (hides) found.push(`the words "${name}" are hidden by their box`);
        else continue;
        break;
      }
      let around = box;
      while (getComputedStyle(around).display === "inline") around = around.parentElement!;
      const style = getComputedStyle(around);
      const room = around.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      for (const word of node.textContent!.matchAll(/[^\s-]+/g)) {
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const pieces = [...range.getClientRects()].filter((piece) => piece.width > 0);
        if (new Set(pieces.map((piece) => Math.round(piece.top))).size < 2) continue;
        const long = whole(word[0], getComputedStyle(box));
        // A pixel short of the room, which is told rounded.
        if (long <= room - 1) found.push(`"${word[0]}" broken in the middle, ${Math.round(long)}px in ${Math.round(room)}`);
        else if (syllables && style.overflowWrap !== "anywhere" && getComputedStyle(box).overflowWrap !== "anywhere") {
          // The letters of each line, by the last of each letter's boxes: the letter after a hyphen the
          // browser put in is also given the hyphen's box, on the line before. A soft hyphen not cut
          // at has no box.
          const lines = new Map<number, { letters: string; drawn: number }>();
          for (let i = word.index; i < word.index + word[0].length; i++) {
            const letter = document.createRange();
            letter.setStart(node, i);
            letter.setEnd(node, i + 1);
            const boxes = [...letter.getClientRects()].filter((piece) => piece.width > 0);
            if (!boxes.length) continue;
            const top = Math.round(boxes[boxes.length - 1].top);
            lines.set(top, { letters: (lines.get(top)?.letters ?? "") + node.textContent![i], drawn: 0 });
          }
          // How wide the word is drawn on each line: a hyphen drawn is a box of its own after the letters.
          for (const piece of pieces) {
            const line = lines.get(Math.round(piece.top));
            if (line) line.drawn += piece.width;
          }
          const hyphen = whole("-", getComputedStyle(box));
          const tops = [...lines.keys()].sort((a, b) => a - b);
          const bare = tops.slice(0, -1).filter((top) => {
            const { letters, drawn } = lines.get(top)!;
            return drawn - whole(letters, getComputedStyle(box)) < hyphen / 2;
          });
          const drawnAs = tops.map((top) => lines.get(top)!.letters.replace(/\u00ad/g, "")).join(" / ");
          if (bare.length) found.push(`"${word[0]}" broken where no hyphen is drawn, as ${drawnAs}`);
        }
      }
    }
    for (const field of scope.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
      if (!field.placeholder || field.value || !field.checkVisibility()) continue;
      const style = getComputedStyle(field);
      const drawn = getComputedStyle(field, "::placeholder");
      const many = field.tagName === "TEXTAREA";
      const room = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const high = field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const probe = document.createElement("div");
      probe.textContent = field.placeholder;
      for (const key of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight"] as const) probe.style[key] = drawn[key];
      Object.assign(probe.style, {
        position: "absolute", visibility: "hidden", overflowWrap: "break-word",
        whiteSpace: many ? "pre-wrap" : "pre", width: many ? `${room}px` : "auto",
      });
      document.body.append(probe);
      const { width: wide, height: tall } = probe.getBoundingClientRect();
      probe.remove();
      if (many ? tall > high + 0.5 : wide > room + 0.5) {
        found.push(`the placeholder "${field.placeholder.slice(0, 40)}" takes ${Math.round(many ? tall : wide)}px of ${Math.round(many ? high : room)}`);
      }
    }
    return found;
  }, [within, words, syllables] as const);
}

/** The pieces a word is drawn in, one for each line it spans, within the element `within` selects (the
 *  first) or is: ["Spielweise"] whole, ["Spiel", "weise"] where it breaks. A word hyphenated by the
 *  browser is cut where the language allows; one broken anywhere, where the line ran out. Its first
 *  occurrence. */
export async function wordPieces(page: Page, within: string | Locator, word: string): Promise<string[]> {
  await page.evaluate(() => document.fonts.ready);
  const element = typeof within === "string" ? page.locator(within).first() : within;
  return element.evaluate((scope, wanted) => {
    const texts = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const at = (node.textContent ?? "").indexOf(wanted);
      if (at < 0) continue;
      const pieces: string[] = [];
      let top: number | null = null;
      for (let i = 0; i < wanted.length; i++) {
        const range = document.createRange();
        range.setStart(node, at + i);
        range.setEnd(node, at + i + 1);
        // The last of its boxes: the letter after a hyphen the browser put in is also given the
        // hyphen's box, on the line before.
        const boxes = range.getClientRects();
        const line = Math.round(boxes[boxes.length - 1].top);
        if (line !== top) pieces.push("");
        top = line;
        pieces[pieces.length - 1] += wanted[i];
      }
      return pieces;
    }
    throw new Error(`no ${wanted} in ${scope.outerHTML.slice(0, 80)}`);
  }, word);
}

/** The button that opens the conversation's side panel, by the name a person hears for it: the icon
 *  on it is the page's to change. `locale` is for a page in another language than English. */
export const panelOpener = (page: Page, locale = "en") =>
  page.getByRole("button", { name: t("chat.header.memorySettingsAriaLabel", undefined, locale), exact: true });

/** The panel's own close button, named in the language of the page. */
export const panelCloser = (page: Page, locale = "en") =>
  page.getByRole("button", { name: t("chat.panel.closeAriaLabel", undefined, locale), exact: true });

/** The side panel, opened where it covers the conversation (a phone's); beside it, on a wide screen,
 *  it is there already. It is the one aside with text boxes in it; the other is navigation. */
export async function openPanel(page: Page, locale?: string): Promise<Locator> {
  const opener = panelOpener(page, locale);
  if (await opener.isVisible()) await opener.click();
  return page.locator("aside:visible:has(textarea)");
}

/** The selector of a line the page says in red, written here and nowhere else. */
export const ERROR_LINE = "p.text-blood";

/** What the page says in red, within `scope`. */
export const errorLine = (scope: Page | Locator) => scope.locator(ERROR_LINE);

/** The colour of the theme's red, as the page draws it: for a test whose rule is the colour itself,
 *  that a line is in it or is not. Read through an element the page's own style resolves, so that a
 *  token renamed fails the test that looks for it (it would read as the text's own colour). */
export const damageColour = (page: Page): Promise<string> => page.evaluate(() => {
  const probe = document.createElement("span");
  probe.style.color = "var(--color-blood)";
  document.body.append(probe);
  const colour = getComputedStyle(probe).color;
  probe.remove();
  return colour;
});

/** A portrait sent for a character, as the server then holds the character. */
export async function withPortrait(request: APIRequestContext, id: string): Promise<CardFiles> {
  const sent = await request.post(`${API}/api/characters/${id}/avatar`, {
    multipart: { file: { name: "portrait.png", mimeType: "image/png", buffer: PNG } },
  });
  expect(sent.ok(), "the portrait was not taken").toBe(true);
  return sent.json();
}

/** A character's pictures, as the server names them. */
export type CardFiles = {
  id: string;
  name: string;
  avatar_url: string | null;
  avatar_thumb_url: string | null;
  avatar_backdrop_url: string | null;
};

/** The character as the server holds it now. */
export async function cardOf(request: APIRequestContext, id: string): Promise<CardFiles> {
  return (await request.get(`${API}/api/characters/${id}`)).json();
}

/** The name of a picture's file, whatever folder or size it is served from. */
export const fileName = (url: string | null) => url?.slice(url.lastIndexOf("/") + 1) ?? "";

/** How far the page slides sideways: nothing, on a page that fits. */
export const sideways = (page: Page) =>
  page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);

/** The page does not slide sideways. Only that: `misfits` looks at the controls too. */
export async function noSidewaysScroll(page: Page) {
  expect(await sideways(page), "the page scrolls sideways").toBeLessThanOrEqual(0);
}

/** The ways back as the server starts them: the built-in ones at their own figures, none of a
 *  person's own, Balanced offered. A way of a person's own that the update brought over from the
 *  settings of before ("mine") stays: it is the database's, not a test's. */
export async function waysAsStarted(request: APIRequestContext) {
  const ways: { ways: { id: string; built_in: boolean; overridden: boolean }[] } =
    await (await request.get(`${API}/api/ways`)).json();
  for (const way of ways.ways) {
    if (way.built_in && way.overridden) await request.post(`${API}/api/ways/${way.id}/reset`);
    if (!way.built_in && way.id !== "mine") await request.delete(`${API}/api/ways/${way.id}`);
  }
  await request.put(`${API}/api/ways/default`, { data: { id: "balanced" } });
}

/** What Evermind does with the request, before its answer is lost on the way back. */
export const answerLost = async (route: Route) => {
  await route.fetch();
  await route.abort("connectionreset");
};

/** A conversation of its own in the list, under a title of its own that begins with `prefix`. */
export async function listed(page: Page, request: APIRequestContext, prefix: string) {
  const convo = await makeConversation(request);
  const title = `${prefix} ${Date.now()}`;
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title } });
  await page.goto("/#/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  await expect(row).toContainText(title);
  return { id: convo.id as string, title, row, remove: row.getByRole("button", { name: "Delete" }), said: row.getByRole("alert") };
}

/** What a proxy in front of Evermind answers when Evermind is down. */
export const badGateway = { status: 500, contentType: "text/html", body: "<h1>Bad gateway</h1>" };

/** A name no other test's has. */
export const stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

/** Settles once the page's animations have ended: a box measured while it rises is not where the
 *  picture, taken with them ended, shows it. One that loops never ends, and moves nothing here.
 *  One that is cut short (an element going away) has still stopped: with `lenient` it is let be,
 *  without it that is the test's failure. */
export const settled = (page: Page, lenient = false) =>
  page.evaluate((lenient) => Promise.all(
    document.getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
      .map((animation) => (lenient ? animation.finished.catch(() => undefined) : animation.finished)),
  ), lenient);
