import { expect, test, type Locator, type Page } from "@playwright/test";
import { answer, changeStore, makeCard, open, picture, seed, type Entry } from "./fixtures";

/** The pictures of the home page. Each card is listed with a copy of its portrait of 160 px at most, drawn at once; the
 *  portrait itself, of 768 px, is read for the cards on the screen or close to it, and takes its place. */

const tileOf = (page: Page, id: string) => page.locator(`main a.card-tile[href$="/characters/${id}"]`);
/** How tall the picture drawn on this card was made; 0 while none is. */
const drawn = (tile: Locator) => tile.evaluate((card) => {
  const pictures = [...card.querySelectorAll("img")].filter((img) => img.checkVisibility({ visibilityProperty: true }) && img.complete);
  return Math.max(0, ...pictures.map((img) => img.naturalHeight));
});

declare global {
  interface Window {
    /** The images read from the store by this page, in order, and what becomes of the next ones. */
    images?: { read: string[]; go: Promise<void> | null; release: () => void; fail: boolean; decoded?: number };
  }
}

/** Every read of an image noted, in the pages opened after this: held until `release`, or failing. */
async function watchImages(page: Page, { hold = false, fail = false } = {}): Promise<void> {
  await page.addInitScript(({ hold, fail }) => {
    let release = () => {};
    const go = hold ? new Promise<void>((resolve) => (release = resolve)) : null;
    window.images = { read: [], go, release: () => release(), fail };
    Object.defineProperty(window, "evermindFake", {
      configurable: true,
      set(fake: NonNullable<Window["evermindFake"]>) {
        fake.host.beforeCall = async (call: string, key: string) => {
          if (call !== "get" || !key.startsWith("media/")) return;
          window.images!.read.push(key);
          await window.images!.go;
          if (window.images!.fail) throw new Error("The connection was lost.");
        };
        Object.defineProperty(window, "evermindFake", { configurable: true, writable: true, value: fake });
      },
    });
  }, { hold, fail });
}
const read = (page: Page) => page.evaluate(() => window.images!.read);

/** Cards with this portrait, the last made first. */
async function portrayed(page: Page, count: number, size: [number, number] = [600, 900]): Promise<string[]> {
  await page.goto("/seed.html");
  const encoded = (await picture(page, ...size)).toString("base64");
  return seed(page, async ({ data }, { count, encoded }) => {
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    const ids: string[] = [];
    for (let n = 0; n < count; n++) {
      const { id } = await data.characters.create({ name: `Card ${n}`, kind: "character", description: "Terse." } as never);
      await data.characters.uploadAvatar(id, new File([bytes], "face.png", { type: "image/png" }));
      ids.unshift(id);
    }
    return ids;
  }, { count, encoded });
}

test("a card draws its small copy at once, and its whole portrait takes that place with no frame without a picture", async ({ page }) => {
  const [id] = await portrayed(page, 1);
  await watchImages(page, { hold: true });
  // A phone takes its time to decode a picture: what is drawn meanwhile is what is looked at here.
  await page.addInitScript(() => {
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      await decode.call(this);
      await new Promise((later) => setTimeout(later, 300));
      window.images!.decoded = performance.now();
    };
  });
  await open(page, "/");
  const tile = tileOf(page, id);
  await expect.poll(() => drawn(tile)).toBe(160);
  await expect.poll(() => read(page)).toHaveLength(1);
  await page.waitForTimeout(700); // the card has risen into its place

  const frames = await tile.evaluate(async (card) => {
    const seen: { pictures: number; height: number; box: string; early: boolean }[] = [];
    const end = performance.now() + 1_500;
    requestAnimationFrame(() => window.images!.release());
    while (performance.now() < end) {
      await new Promise((frame) => requestAnimationFrame(frame));
      const shown = [...card.querySelectorAll("img")]
        .filter((img) => img.checkVisibility({ visibilityProperty: true }) && img.complete && img.naturalWidth > 0);
      const at = shown[0]?.getBoundingClientRect();
      seen.push({ pictures: shown.length, height: shown[0]?.naturalHeight ?? 0, early: shown[0]?.naturalHeight === 768 && window.images!.decoded === undefined, box: at ? [at.x, at.y, at.width, at.height].map(Math.round).join(" ") : "" });
    }
    return seen;
  });
  expect(new Set(frames.map((frame) => frame.pictures)), "one picture drawn at every frame").toEqual(new Set([1]));
  expect(new Set(frames.map((frame) => frame.box)).size, "the picture never moves").toBe(1);
  expect([...new Set(frames.map((frame) => frame.height))]).toEqual([160, 768]);
  expect(frames.some((frame) => frame.early), "the portrait drawn before it was decoded").toBe(false);
  await expect(tile.locator("img")).toHaveCount(1);
});

test("only the cards on the screen or close to it have their portraits read, each once, the others as they come", async ({ page }) => {
  await portrayed(page, 40, [300, 450]);
  // By their place on the page: made within a second of each other, they are in no order the test knows.
  const tiles = page.locator("main a.card-tile");
  const [top, bottom] = [tiles.first(), tiles.last()];
  await watchImages(page);
  await open(page, "/");
  await expect(tiles).toHaveCount(40);
  await expect.poll(() => drawn(top)).toBe(450);
  await page.waitForTimeout(1_500);
  const first = await read(page);
  // What fits the screen and half of it again, far from the forty.
  expect(first.length).toBeGreaterThan(3);
  expect(first.length).toBeLessThan(20);
  expect(await drawn(bottom)).not.toBe(450);

  await bottom.scrollIntoViewIfNeeded();
  await expect.poll(() => drawn(bottom)).toBe(450);
  await page.waitForTimeout(1_000);
  await top.scrollIntoViewIfNeeded();
  await expect.poll(() => drawn(top)).toBe(450);
  // Another page and back: nothing is read again.
  await page.goto("/#/personas");
  await expect(page.getByRole("heading", { name: "Personas", exact: true })).toBeVisible();
  const before = await read(page);
  await page.goto("/#/");
  await expect.poll(() => drawn(top)).toBe(450);
  await page.waitForTimeout(500);
  const all = await read(page);
  expect(all).toEqual(before);
  expect(new Set(all).size).toBe(all.length);
});

test("a portrait that cannot be read, is gone meanwhile or is no picture leaves the small copy and says nothing", async ({ page }) => {
  const [failing] = await portrayed(page, 1);
  await makeCard(page, { name: "Plain" });
  await watchImages(page, { fail: true });
  await open(page, "/");
  await expect.poll(async () => (await read(page)).length, { timeout: 20_000 }).toBe(6);
  await page.waitForTimeout(1_000);
  expect(await drawn(tileOf(page, failing))).toBe(160);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator("[data-slow]")).toBeEmpty();

  await page.addInitScript(() => (window.images!.fail = false));
  const changed: ((entries: Map<string, Entry>, key: string) => void)[] = [
    (entries, key) => entries.set(key, { ...entries.get(key)!, value: { type: "image/webp", data: "AAAA" } }),
    (entries, key) => entries.delete(key),
  ];
  for (const change of changed) {
    await page.goto("/seed.html");
    await changeStore(page, (entries) => [...entries.keys()].filter((key) => key.startsWith("media/")).forEach((key) => change(entries, key)));
    await open(page, "/");
    await expect.poll(async () => (await read(page)).length).toBe(1);
    await page.waitForTimeout(700);
    expect(await drawn(tileOf(page, failing))).toBe(160);
    await expect(page.getByRole("alert")).toHaveCount(0);
  }
});

test("a card whose portrait is changed shows the new one, and one deleted leaves its place to none", async ({ page }) => {
  const [second, first] = await portrayed(page, 2);
  await watchImages(page);
  await open(page, "/");
  await expect.poll(() => drawn(tileOf(page, first))).toBe(768);
  const source = (id: string) => tileOf(page, id).locator("img").evaluate((img: HTMLImageElement) => img.currentSrc);
  const was = await source(first);

  await page.goto(`/#/characters/${first}/edit`);
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "other.png", mimeType: "image/png", buffer: await picture(page, 500, 620, "image/webp"),
  });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${first}$`));
  await page.goto("/#/");
  await expect.poll(() => drawn(tileOf(page, first))).toBe(620);
  expect(await source(first)).not.toBe(was);

  await page.goto(`/#/characters/${first}/edit`);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await answer(page, true);
  await page.goto("/#/");
  await expect.poll(() => drawn(tileOf(page, second))).toBe(768);
  await expect(tileOf(page, first)).toHaveCount(0);
  expect(await source(second)).toBe(was);
});

test("a card with no portrait has nothing read", async ({ page }) => {
  const { id } = await makeCard(page);
  await watchImages(page);
  await open(page, "/");
  await expect(tileOf(page, id)).toBeVisible();
  await page.waitForTimeout(800);
  expect(await read(page)).toEqual([]);
});

test("a tall portrait in its circle shows its head", async ({ page }) => {
  const card = await makeCard(page);
  // 300 by 450: grey, but for a green band where a head would be, which a circle on the middle of it leaves out.
  await seed(page, async ({ data }, id) => {
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [300, 450];
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#606060";
    context.fillRect(0, 0, 300, 450);
    context.fillStyle = "#00c040";
    context.fillRect(0, 32, 300, 36);
    const blob = await new Promise<Blob>((done) => canvas.toBlob((made) => done(made!), "image/png"));
    await data.characters.uploadAvatar(id, new File([blob], "tall.png", { type: "image/png" }));
  }, card.id);
  const convo = await seed(page, ({ data }, id) => data.conversations.create({ character_id: id } as never), card.id);
  await open(page, `/chat/${convo.id}`);
  const avatar = page.locator("[data-message-id] img").first();
  await expect(avatar).toBeVisible();
  const shot = (await avatar.screenshot()).toString("base64");
  const [red, green, blue] = await page.evaluate(async (encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(bitmap.width >> 1, Math.round(bitmap.height * 0.06), 1, 1).data];
  }, shot);
  expect(green, `rgb(${red} ${green} ${blue}) at the top of the circle`).toBeGreaterThan(2 * Math.max(red, blue));
});
