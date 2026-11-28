import { expect, type Page } from "@playwright/test";
import { LOCALE, STORE } from "./keys";

/** The edition at a route of its own: the routes live after the "#". */
export async function open(page: Page, route = "/"): Promise<void> {
  await page.goto(`/#${route}`);
  await expect(page.locator("html[data-edition=evermind-anna-edition]")).toBeAttached();
}

type Seed = NonNullable<Window["evermindSeed"]>;

/** Runs `make` against the edition's own store, in a page of its own on the same origin, and
 *  waits for what it left to be written: seeding goes through the store, never the interface. */
export async function seed<T, A>(page: Page, make: (seed: Seed, arg: A) => Promise<T>, arg?: A): Promise<T> {
  await page.goto("/seed.html");
  await page.waitForFunction(() => !!window.evermindSeed);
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
        active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19),
      };
      await story.append(id, message as never, message.id);
    }
  }, { id: convo.id, said });
  const read = await seed(page, ({ data }, id) => data.conversations.get(id), convo.id);
  // Read whole: with its messages.
  return { ...read, messages: read.messages ?? [] };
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
