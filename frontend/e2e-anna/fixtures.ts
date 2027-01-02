import { expect, test, type Page } from "@playwright/test";
import type { ModelCall, Script } from "../src/data/anna/fake/model";
import { AHEAD, CATALOG, KEEP, LOCALE, MODEL, STORE, WINDOW } from "./keys";

/** Settled once the edition runs in this page, and the stand-in of the platform with it: the page asks
 *  for that one once it runs, and the store may have to wait for another tab. */
async function loaded(page: Page): Promise<void> {
  await expect(page.locator("html[data-edition=evermind-anna-edition]")).toBeAttached();
  await page.waitForFunction(() => !!window.evermindFake);
}

/** The edition at a route of its own: the routes live after the "#". */
export async function open(page: Page, route = "/"): Promise<void> {
  await page.goto(`/#${route}`);
  await loaded(page);
}

type Seed = NonNullable<Window["evermindSeed"]>;

/** Runs `make` against the edition's own store, in a page of its own on the same origin, and
 *  waits for what it left to be written: seeding goes through the store, never the interface. */
export async function seed<T, A>(page: Page, make: (seed: Seed, arg: A) => Promise<T>, arg?: A): Promise<T> {
  await page.goto("/seed.html");
  // The fake host too, which a test may script before anything is asked of the store.
  await page.waitForFunction(() => !!window.evermindSeed && !!window.evermindFake);
  return page.evaluate(
    async ({ source, arg }) => {
      const seeded = window.evermindSeed!;
      // A function cannot cross into the page: its source does.
      const made = await (0, eval)(`(${source})`)(seeded, arg);
      await seeded.idle();
      return made;
    },
    { source: make.toString(), arg: arg as A },
  ) as Promise<T>;
}

/** A card with a greeting, as a test needs one to exist. */
export function makeCard(page: Page, fields: Record<string, unknown> = {}) {
  return seed(page, ({ data }, extra) => data.characters.create({
    name: "Vane",
    kind: "character",
    tagline: "Made for a test",
    description: "Terse. Does not repeat herself.",
    greeting: "The door was already open.",
    ...extra,
  } as never), fields);
}

/** A conversation with a card of its own, opened on its greeting. */
export async function makeConversation(page: Page, fields: Record<string, unknown> = {}) {
  const card = await makeCard(page, fields);
  return seed(page, ({ data }, id) => data.conversations.create({ character_id: id } as never), card.id);
}

/** The language the platform says the person reads, for the pages opened after this. */
export async function speaks(page: Page, locale: string): Promise<void> {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE, locale]);
}

/** A key of the store as the fake platform keeps it. */
export type Entry = { value: unknown; etag: string; size: number; updated_at: string | null; metadata: Record<string, unknown> };

/** A value as the platform would hold it, dated by its clock (to the microsecond, with no zone). */
export function entry(value: unknown, at = new Date()): Entry {
  return {
    value, etag: Math.random().toString(16).slice(2).padEnd(32, "0"), size: JSON.stringify(value).length,
    updated_at: at.toISOString().replace("Z", "000"), metadata: {},
  };
}

/** The store as the page keeps it, changed under the edition before it next opens. */
export async function changeStore(page: Page, change: (entries: Map<string, Entry>) => void): Promise<void> {
  const dump = await page.evaluate((key) => localStorage.getItem(key), STORE);
  const parsed = JSON.parse(dump ?? '{"quota":null,"entries":[]}') as { quota: number | null; entries: [string, Entry][] };
  const entries = new Map(parsed.entries);
  change(entries);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [STORE, JSON.stringify({ ...parsed, entries: [...entries] })]);
}

/** The keys the store holds now. */
export async function storedKeys(page: Page): Promise<string[]> {
  const dump = await page.evaluate((key) => localStorage.getItem(key), STORE);
  return dump ? (JSON.parse(dump) as { entries: [string, unknown][] }).entries.map(([key]) => key) : [];
}

/** A picture drawn by a canvas of the page, a gradient with noise so that it does not shrink to
 *  nothing: its bytes, encoded as `type`. */
export async function picture(page: Page, width: number, height: number, type = "image/png"): Promise<Buffer> {
  const encoded = await page.evaluate(({ width, height, type }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d")!;
    const gradient = context.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, "#3a6ea5");
    gradient.addColorStop(1, "#e0b050");
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
    // Noise, seeded: a flat picture would compress to a few hundred bytes, and test nothing.
    let seed = 7;
    const pixels = context.getImageData(0, 0, width, height);
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      pixels.data[i] = (pixels.data[i] + (seed % 64)) & 0xff;
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL(type).split(",")[1];
  }, { width, height, type });
  return Buffer.from(encoded, "base64");
}

/** Waits for a box of the interface to be ready to hear an answer, then answers it: the button
 *  that confirms (the last one) or Cancel. */
export async function answer(page: Page, accept: boolean): Promise<void> {
  const box = page.getByRole("alertdialog");
  await expect(box).toBeVisible();
  // The box ignores a tap in its first moments, so that a double tap does not answer it.
  await page.evaluate(() => new Promise((framed) => requestAnimationFrame(() => requestAnimationFrame(framed))));
  await page.waitForTimeout(600);
  await (accept ? box.getByRole("button").last() : box.getByRole("button", { name: "Cancel" })).click();
  await expect(box).toHaveCount(0);
}

/** A conversation with these exchanges after its greeting, written to its story as a reply would
 *  be: the interface has no way to add a message without a model. */
export async function conversationWith(page: Page, said: string[], fields: Record<string, unknown> = {}) {
  const convo = await makeConversation(page, fields);
  await seed(page, async ({ story }, { id, said }) => {
    for (const [n, content] of said.entries()) {
      const message = {
        id: crypto.randomUUID().replace(/-/g, ""), role: n % 2 ? "assistant" : "user", variants: [content],
        // With its zone, as the edition writes it: without, the list reads it as this computer's time.
        active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00",
      };
      await story.append(id, message as never, message.id);
    }
  }, { id: convo.id, said });
  const read = await seed(page, ({ data }, id) => data.conversations.get(id), convo.id);
  // Read whole: with its messages.
  return { ...read, messages: read.messages ?? [] };
}

/** Four calls a day for `days` days, today the last, kept as the page that made them would have: for this
 *  conversation, whose last is at a price nobody knows; for another that is deleted, by a model that is
 *  free; and for a card not saved yet. A reply takes a little more each day, or what `costs` says, today's first. */
export function spent(page: Page, { id, title, character }: { id: string; title: string; character: { id: string; name: string } }, days = 30, costs: number[] = []) {
  return seed(page, async ({ spend }, { id, title, character, days, costs }) => {
    const here = { conversation_id: id, conversation_title: title, card_id: character.id, card_name: character.name };
    const gone = { conversation_id: "0".repeat(32), conversation_title: "Long gone", card_id: "1".repeat(32), card_name: "Serana" };
    const nobody = { conversation_id: null, conversation_title: null, card_id: null, card_name: null };
    const two = (n: number) => String(n).padStart(2, "0");
    for (let back = days - 1; back >= 0; back--) {
      const now = new Date();
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 0, 5);
      const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
      const calls = [
        { ...here, purpose: "reply", model_id: "qwen3.8-flash", model_name: "Qwen 3.8 Flash", cost: costs[back] ?? 41.35 + (days - back) / 100, cost_source: "computed", price_in: 129, price_out: 405 },
        { ...here, purpose: "pen", model_id: "unlisted-model", model_name: null, cost: null, cost_source: "none", price_in: null, price_out: null },
        { ...gone, purpose: "reply", model_id: "fake-free", model_name: "Fake Free", cost: 0, cost_source: "computed", price_in: 0, price_out: 0 },
        { ...nobody, purpose: "card", job_id: "job-1", model_id: "qwen3.8-flash", model_name: "Qwen 3.8 Flash", cost: 0.31, cost_source: "reported", price_in: 129, price_out: 405 },
      ];
      await Promise.all(calls.map((call, n) => spend.end({
        id: crypto.randomUUID().replace(/-/g, ""), day, attempt: 0, outcome: "whole", card_kind: "character", job_id: null, message_id: null, variant: null,
        started_at: new Date(date.getTime() + n * 1_000).toISOString().replace("Z", "+00:00"), server_at: null,
        ended_at: new Date(date.getTime() + n * 1_000 + 900).toISOString().replace("Z", "+00:00"),
        model_asked: call.model_id, model_served: call.model_id, tokens_in: 2_000, tokens_out: 80, tokens_reasoning: 12, tokens_source: "server",
        price_source: call.price_in === null ? null : "read", currency: "energy", cut: false, usage_raw: null, ...call,
      } as never)));
    }
  }, { id, title, character, days, costs });
}

/** Gives this card a portrait drawn in the page, through the store, as the form would. */
export function withPortrait(page: Page, characterId: string) {
  return seed(page, async ({ data }, id) => {
    const canvas = document.createElement("canvas");
    canvas.width = 300;
    canvas.height = 400;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#7a3b5c";
    context.fillRect(0, 0, 300, 400);
    const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), "image/png"));
    return data.characters.uploadAvatar(id, new File([blob], "portrait.png", { type: "image/png" }));
  }, characterId);
}

/** A page on the edition's origin, where its store can be reached: a new tab is on none. */
async function onOrigin(page: Page): Promise<void> {
  if (page.url() === "about:blank") await page.goto("/seed.html");
}

const opener = (page: Page) => page.getByRole("button", { name: "Conversation memory and settings" });
const closer = (page: Page) => page.getByRole("button", { name: "Close panel" });

/** Opens the panel of the conversation on screen, when it is not open already. */
export async function openPanel(page: Page): Promise<void> {
  await expect(opener(page).or(closer(page)).first()).toBeVisible();
  if (await opener(page).isVisible()) await opener(page).click();
  await expect(closer(page)).toBeVisible();
}

/** Sends these words in the conversation on screen, and waits for the reply to be in its story, of `messages`
 *  messages then. */
export async function send(page: Page, words: string, messages: number): Promise<void> {
  // On a phone the panel stands over the box.
  if (test.info().project.name === "phone" && await closer(page).isVisible()) await closer(page).click();
  await page.locator("textarea").first().fill(words);
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.locator("[data-message-id]")).toHaveCount(messages);
  await expect(page.getByTitle("Stop generation")).toHaveCount(0);
}

/** What the stand-in of the host's models answers next to calls of this kind, after what it was
 *  given already. A reply ("run"), a memory pass ("complete") and a card or the pen ("stream") each
 *  take from a line of their own: a pass that starts while a reply is written never takes the
 *  reply's. Given at once to an edition open in this tab, otherwise to the next one opened. */
export async function scriptModel(page: Page, kind: ModelCall, scripts: Script[]): Promise<void> {
  await onOrigin(page);
  await page.evaluate(({ key, kind, scripts }) => {
    const fake = window.evermindFake;
    if (fake) return fake.change(() => fake.store.model.queue(kind, ...scripts));
    const waiting = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown[]>;
    waiting[kind] = [...(waiting[kind] ?? []), ...scripts];
    localStorage.setItem(key, JSON.stringify(waiting));
  }, { key: MODEL, kind, scripts });
}

/** How long the stand-in keeps a turn's frames and a closed window's sessions, for the pages opened
 *  after this: at zero, nothing of a turn can be read back once its window is gone. */
export async function keep(page: Page, values: { framesKeptMs?: number; sessionsKeptMs?: number }): Promise<void> {
  await onOrigin(page);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEEP, JSON.stringify(values)]);
}

/** The one model of the host's list, for the pages opened after this: what it takes, in Energy a million tokens, and what
 *  is `left` to the person, when the host says it. */
export async function listing(page: Page, { read = 57.47, written = 180.08, left = 1_000 }: { read?: number; written?: number; left?: number | null } = {}): Promise<void> {
  await onOrigin(page);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [CATALOG, JSON.stringify({
    models: [{
      modelName: "qwen3.8-flash", displayName: "Qwen 3.8 Flash", serviceTypes: ["text"],
      pricing: { unit: "per_million_tokens", inputCU: read, outputCU: written },
      capabilities: { contextLength: 1_048_576, maxOutputTokens: 131_072, thinking: { supported: true, canDisable: true } },
    }],
    ...(left === null ? {} : { quota: { remainingCU: left } }),
  })]);
}

/** Every call to the host answered this long after it was sent, in the pages opened after this. */
export async function slowLink(page: Page, ms: number): Promise<void> {
  await page.addInitScript((base) => {
    Object.defineProperty(window, "evermindFake", {
      configurable: true,
      set(fake: NonNullable<Window["evermindFake"]>) {
        fake.host.link = { base, rate: 0 };
        Object.defineProperty(window, "evermindFake", { configurable: true, writable: true, value: fake });
      },
    });
  }, ms);
}

/** The host's clock put `ms` further ahead of the page's, for the pages opened after this: a turn
 *  or a card whose window went then looks as old as it would after that long, without the wait. */
export async function later(page: Page, ms: number): Promise<void> {
  await onOrigin(page);
  await page.evaluate(({ key, ms }) => {
    const was = Number(localStorage.getItem(key) ?? window.evermindFake?.store.ahead ?? 0) || 0;
    localStorage.setItem(key, String(was + ms));
  }, { key: AHEAD, ms });
}

/** A new tab on the same store, at the address `page` shows. With `sameWindow`, the host knows it
 *  as the window of `page`, as two tabs it shows as one window. */
export async function openTab(page: Page, options: { sameWindow?: boolean } = {}): Promise<Page> {
  const tab = await page.context().newPage();
  if (options.sameWindow) {
    const id = await page.evaluate((key) => sessionStorage.getItem(key), WINDOW);
    await tab.addInitScript(([key, value]) => sessionStorage.setItem(key, value), [WINDOW, id ?? ""]);
  }
  await tab.goto(page.url());
  await loaded(tab);
  return tab;
}

/** Closes the window of `page`, then opens another on the same store, at the address it showed.
 *  `after`: the host's clock is that much later when the next window opens. */
export async function closeWindow(page: Page, options: { after?: number } = {}): Promise<Page> {
  const url = page.url();
  const context = page.context();
  if (options.after) await later(page, options.after);
  // Left before it is closed, so that the page hears itself go, as a closed window's page does.
  await page.goto("about:blank");
  await page.close();
  const next = await context.newPage();
  await next.goto(url);
  await loaded(next);
  return next;
}

/** How many turns the host was sent, by every window: a reply asked twice counts two. */
export function hostRuns(page: Page): Promise<number> {
  return page.evaluate(() => {
    const { store } = window.evermindFake!;
    store.pull();
    return store.model.runs.length;
  });
}

/** The value the store holds under `key` now, or null. */
export async function stored<T>(page: Page, key: string): Promise<T | null> {
  const dump = await page.evaluate((name) => localStorage.getItem(name), STORE);
  const entries = new Map((JSON.parse(dump ?? '{"entries":[]}') as { entries: [string, Entry][] }).entries);
  return (entries.get(key)?.value as T | undefined) ?? null;
}

/** The keys of the store under `prefix` now. */
export async function storedUnder(page: Page, prefix: string): Promise<string[]> {
  return (await storedKeys(page)).filter((key) => key.startsWith(prefix));
}

/** The root of this conversation's turn, as the store holds it now. */
export function turnRoot(page: Page, conversationId: string) {
  return stored<{ turn: { partial: string; stream_id: string | null; page: string } | null }>(page, `t/${conversationId}`);
}
