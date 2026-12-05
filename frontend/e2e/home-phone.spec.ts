import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { inLocale, makeCharacter, misfits, rootAt, strings, t } from "./fixtures";

/**
 * The home page as a newcomer meets it on a phone, in every language: three buttons that show and
 * say what they open, a library that says its cards are in English, and the largest system text
 * (a root of 32 px, as Safari and Firefox set it) breaking no tab's word, and keeping the new
 * persona's button and the library on the screen. At 320 px a tile's badge leaves its star the room.
 */

const LOCALES = ["en", "fr", "de", "es"] as const;
const PHONE = { width: 390, height: 844 };
const SMALLEST = { width: 320, height: 640 };

// The cards each test sows, deleted after it: the home page of every later test would draw them.
const made: string[] = [];
test.afterEach(async ({ request }) => {
  for (const id of made.splice(0)) await request.delete(`${API}/api/characters/${id}`);
});

async function card(request: APIRequestContext, fields: Record<string, unknown> = {}) {
  const character = await makeCharacter(request, fields);
  made.push(character.id);
  return character;
}

/** The page in a language, on a screen of this size, its root at this size from the next load. */
async function phone(page: Page, locale: string, size: { width: number; height: number }, root = 16) {
  await inLocale(page, locale);
  if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
  await page.setViewportSize(size);
}

const at32 = async (page: Page) =>
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");

const homeButton = (page: Page, key: string, locale: string) =>
  page.locator("main").getByRole("button", { name: t(key, undefined, locale), exact: true });

/** How many lines each of these elements' text is drawn on. */
const linesOf = (elements: Locator) => elements.evaluateAll((all) => all.map((el) => {
  const range = document.createRange();
  range.selectNodeContents(el);
  return { label: el.textContent, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
}));

for (const locale of LOCALES) {
  test(`on a phone the home page's three buttons show and say their names, in ${locale}`, async ({ page }) => {
    await phone(page, locale, PHONE);
    await page.goto("/#/");
    const keys = ["home.favorites", "home.library", "home.import"];
    const buttons = keys.map((key) => homeButton(page, key, locale));
    for (const [i, button] of buttons.entries()) {
      await expect(button, `${keys[i]} has no name of its own`).toBeVisible();
      const word = button.getByText(t(keys[i], undefined, locale), { exact: true });
      await expect(word, `${keys[i]} shows no word`).toBeVisible();
      const icon = (await button.locator("svg").boundingBox())!;
      expect(icon.y + icon.height, `${keys[i]}: the icon is not above its word`)
        .toBeLessThanOrEqual((await word.boundingBox())!.y + 0.5);
    }
    // The three share a row; Create keeps a line of its own under it.
    const boxes = await Promise.all(buttons.map(async (button) => (await button.boundingBox())!));
    expect(new Set(boxes.map((box) => Math.round(box.y))).size, "the three are not on one row").toBe(1);
    const create = page.locator("main").getByRole("link", { name: t("home.create", undefined, locale), exact: true });
    expect((await create.boundingBox())!.y, "Create shares their row").toBeGreaterThanOrEqual(boxes[0].y + boxes[0].height);

    await expect(buttons[0]).toHaveAttribute("aria-pressed", "false");
    await buttons[0].click();
    await expect(buttons[0]).toHaveAttribute("aria-pressed", "true");
    expect(await misfits(page)).toEqual([]);
  });
}

test("from sm up each of the three keeps its word beside its icon", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto("/#/");
  for (const key of ["home.favorites", "home.library", "home.import"]) {
    const button = homeButton(page, key, "en");
    const icon = (await button.locator("svg").boundingBox())!;
    const word = (await button.getByText(t(key), { exact: true }).boundingBox())!;
    expect(word.x, `${key}: its word is not beside its icon`).toBeGreaterThanOrEqual(icon.x + icon.width);
    expect(icon.y + icon.height / 2, `${key}: its word is not on its icon's line`).toBeGreaterThan(word.y);
    expect(icon.y + icon.height / 2, `${key}: its word is not on its icon's line`).toBeLessThan(word.y + word.height);
  }
});

for (const locale of LOCALES) {
  test(`the library says its cards are written in English when the page is not, in ${locale}`, async ({ page }) => {
    await phone(page, locale, PHONE);
    await page.goto("/#/");
    const opener = page.getByTitle(t("home.libraryTitle", undefined, locale), { exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog");
    const first = dialog.locator("h3").first();
    await expect(first).toBeVisible();
    const line = dialog.getByText(t("cards.libraryModal.inEnglish", undefined, locale), { exact: true });
    if (locale === "en") {
      await expect(line).toHaveCount(0);
    } else {
      await expect(line).toBeVisible();
      expect((await line.boundingBox())!.y, "the line is not above the list").toBeLessThan((await first.boundingBox())!.y);
    }

    await page.addInitScript(rootAt, "32px");
    await page.setViewportSize(SMALLEST);
    await page.reload();
    await at32(page);
    await opener.click();
    await expect(dialog.locator("h3").first()).toBeVisible();
    expect(await misfits(page, "dialog[open]")).toEqual([]);
    // A card's name goes under its artwork rather than run out of the window beside it.
    const outside = await dialog.locator("h3").evaluateAll((names) => names.filter((name) => {
      const panel = name.closest(".panel")!;
      const edge = panel.getBoundingClientRect().right - parseFloat(getComputedStyle(panel).paddingRight);
      return name.getBoundingClientRect().right > edge + 0.5;
    }).map((name) => name.textContent));
    expect(outside, "a name runs out of the window").toEqual([]);
  });
}

for (const locale of LOCALES) {
  test(`under very large text the home page's tabs break between words only, in ${locale}`, async ({ page }) => {
    await phone(page, locale, SMALLEST, 32);
    await page.goto("/#/");
    await at32(page);
    // Each label is one word: drawn on one line, the row wrapping between the tabs.
    const names = Object.values(strings(locale).home.tabs as Record<string, string>);
    const tabs = page.locator("main").getByRole("button", { name: new RegExp(`^(${names.join("|")})$`) });
    await expect(tabs).toHaveCount(3);
    expect((await linesOf(tabs)).filter((tab) => tab.lines > 1), "a tab's word is broken").toEqual([]);
    expect(await misfits(page)).toEqual([]);

    // Where a word alone is wider than the screen, it breaks, and stays on the screen.
    await page.setViewportSize({ width: 195, height: 400 });
    const outside = await tabs.evaluateAll((all) => all.filter((el) => {
      const box = el.getBoundingClientRect();
      return box.left < -0.5 || box.right > innerWidth + 0.5 || el.scrollWidth > el.clientWidth + 1;
    }).map((el) => el.textContent));
    expect(outside, "a tab runs past the screen").toEqual([]);
  });

  test(`under very large text the new persona's button wraps its words rather than run past the screen, in ${locale}`, async ({ page }) => {
    await phone(page, locale, SMALLEST, 32);
    await page.goto("/#/personas");
    await at32(page);
    const button = page.locator("main").getByRole("button", { name: t("personas.newPersona", undefined, locale), exact: true });
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    expect(box.x + box.width, "the button runs past the screen").toBeLessThanOrEqual(SMALLEST.width);
    expect(await misfits(page)).toEqual([]);
  });
}

for (const locale of LOCALES) {
  test(`at 320 pixels a tile's badge leaves its star the room, in ${locale}`, async ({ page, request }) => {
    const stamp = Date.now();
    const character = await card(request, { name: `Badge ${stamp}`, kind: "character" });
    const scenario = await card(request, { name: `Scene ${stamp}`, kind: "scenario" });
    await phone(page, locale, { width: 320, height: 700 });
    await page.goto("/#/");
    await page.getByPlaceholder(t("home.searchPlaceholder", undefined, locale)).fill(String(stamp));
    for (const [one, kind] of [[character, "chat.panel.kindCharacter"], [scenario, "chat.panel.kindScenario"]] as const) {
      const tile = page.locator(`main a[href$="/characters/${one.id}"]`);
      await expect(tile).toBeVisible();
      // Each as drawn: the star's circle, the badge's pill.
      const drawn = (el: Element) => el.closest(".rounded-full")!.getBoundingClientRect().toJSON() as DOMRect;
      const star = await tile.getByRole("button", { name: t("characters.addFavoriteTitle", undefined, locale) })
        .locator("svg").evaluate(drawn);
      const label = tile.getByText(t(kind, undefined, locale), { exact: true });
      const badge = await label.evaluate(drawn);
      expect(badge.right, `${kind}: the badge runs under the star`).toBeLessThanOrEqual(star.left + 0.5);
      // Cut, it says so.
      expect(await label.evaluate((el) => getComputedStyle(el).textOverflow), `${kind}: cut without dots`).toBe("ellipsis");
    }
    // The star's reach is its own box: nothing of it runs past the button.
    expect(await misfits(page)).toEqual([]);
  });
}
