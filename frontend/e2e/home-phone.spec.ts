import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, conversationWithReply, inLocale, makeCharacter, misfits, rootAt, stopTurn, strings, t } from "./fixtures";

/**
 * The home page as a newcomer meets it on a phone, in every language: three buttons that show and
 * say what they open, a library that says its cards are in English, and the largest system text
 * (a root of 32 px, as Safari and Firefox set it) breaking no tab's word, leaving what the search
 * field says it searches read whole, keeping the new persona's
 * button and the library on the screen, and giving a message's text, and a reply's as it is
 * written, the whole width of its message. At 320 px a tile's badge leaves its star the room.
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

const atRoot = async (page: Page, root: number) =>
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(`${root}px`);
const at32 = (page: Page) => atRoot(page, 32);

/** Just past where a 320px column turns narrow for its text (16rem, at a root of 20px). The name's
 *  line and the gap under it are then shorter than the avatar: where the name is alone on its row,
 *  as over the reply being written, only the height the row keeps holds the text under the avatar.
 *  A message's own buttons make its row taller still. At 390px the column turns narrow at a root of
 *  24.4px, where the name's line is tall enough by itself. */
const NEAR_NARROW = 21;

/** Each of the three by its title: by its name, German's would also find the empty page's link to
 *  the library, which says "Bibliothek" too. */
const TITLES: Record<string, string> = {
  "home.favorites": "home.favoritesOnlyTitle",
  "home.library": "home.libraryTitle",
  "home.import": "home.importTitle",
};
const homeButton = (page: Page, key: string, locale: string) =>
  page.locator("main").getByTitle(t(TITLES[key], undefined, locale), { exact: true });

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
      await expect(button).toBeVisible();
      await expect(button, `${keys[i]} has no name of its own`).toHaveRole("button");
      await expect(button, `${keys[i]} has no name of its own`).toHaveAccessibleName(t(keys[i], undefined, locale));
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
    // Every word of it, a card's name and its tags too, inside its box, cut only between syllables, and
    // each icon whole. A tagline's lines past its third are hidden on purpose.
    const words = await misfits(page, "dialog[open]", { words: true, syllables: true });
    expect(words.filter((line) => !line.endsWith("are hidden by their box"))).toEqual([]);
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

  test(`what the search field says it searches is read whole at 390 and 320 pixels, and with a root of 32, in ${locale}`, async ({ page }) => {
    await inLocale(page, locale);
    for (const [size, root] of [[PHONE, 16], [SMALLEST, 16], [SMALLEST, 32]] as const) {
      await page.setViewportSize(size);
      await page.goto("/#/");
      // On the page drawn: the same address again draws no new page.
      await page.evaluate(rootAt, `${root}px`);
      const field = page.getByPlaceholder(t("home.searchPlaceholder", undefined, locale), { exact: true });
      await expect(field).toBeVisible();
      // A screen reader is told it whole, as a sentence.
      await expect(field).toHaveAccessibleName(t("home.searchLabel", undefined, locale));
      const at = `at ${size.width}px with a root of ${root}px`;
      expect(await misfits(page, "main [role=search]", { words: true }), at).toEqual([]);
      // The icon and the sides take no more of the field than at the usual size.
      const { wide, room, textAt, iconEnds } = await field.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const [before, after] = [parseFloat(style.paddingLeft), parseFloat(style.paddingRight)];
        return {
          wide: box.width, room: el.clientWidth - before - after, textAt: box.left + el.clientLeft + before,
          iconEnds: el.parentElement!.querySelector("svg")!.getBoundingClientRect().right,
        };
      });
      expect(wide - room, `${at}, beside the words`).toBeLessThanOrEqual(52);
      expect(iconEnds, `${at}, the icon runs under the words`).toBeLessThan(textAt);
    }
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

/** Ten messages: the greeting, three exchanges, then three of the person's left without a reply,
 *  the first two of which the line "no reply" marks. Each of the person's long enough to fill lines. */
async function tenMessages(request: APIRequestContext) {
  const character = await card(request, { name: "Wilhelmina", greeting: "The lamp on the hill was lit again tonight." });
  const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: character.id } })).json();
  const say = (n: number) => chat(request, {
    conversation_id: convo.id, mode: "send",
    content: `Message ${n}: the road up the hill is long, and the lamp at its top is lit again tonight.`,
  });
  for (const n of [1, 2, 3]) await say(n);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_FAILS" } });
  for (const n of [4, 5, 6]) await say(n);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "" } });
  return convo as { id: string };
}

/** Where each message's text begins from the message's own left edge, whether its avatar is beside
 *  it, whether its avatar and its name are drawn above it, and whether its name stays off its avatar. */
const shapes = (page: Page) => page.locator("[data-message-id]").evaluateAll((messages) => messages.map((el) => {
  const edge = el.getBoundingClientRect();
  const text = el.querySelector(".rp-prose")!.getBoundingClientRect();
  const avatar = el.firstElementChild!.getBoundingClientRect();
  const name = el.querySelector(".chat-name")!.getBoundingClientRect();
  return {
    indent: Math.round(text.left - edge.left),
    avatarBeside: avatar.right <= text.left + 0.5,
    avatarAbove: avatar.bottom <= text.top + 0.5,
    nameAbove: name.bottom <= text.top + 0.5,
    nameOffAvatar: name.left >= avatar.right - 0.5 || name.right <= avatar.left + 0.5
      || name.top >= avatar.bottom - 0.5 || name.bottom <= avatar.top + 0.5,
  };
}));

for (const locale of LOCALES) {
  test(`under very large text a message's text takes the whole width of the message, in ${locale}`, async ({ page, request }) => {
    const convo = await tenMessages(request);
    await phone(page, locale, PHONE);
    await page.goto(`/#/chat/${convo.id}`);
    await expect(page.locator("[data-message-id]")).toHaveCount(10);
    // At the text size a phone comes with, the avatar stays beside the text.
    for (const shape of await shapes(page)) {
      expect(shape.indent, "at the usual size the text left the avatar's side").toBeGreaterThan(50);
      expect(shape.avatarBeside, "at the usual size the avatar is not beside the text").toBe(true);
    }
    // The line of a message left without its reply stays with its name, above the text.
    const marks = page.locator("[data-unanswered-mark]");
    await expect(marks).toHaveCount(2);
    const markAbove = () => marks.evaluateAll((all) => all.map((mark) => {
      const text = mark.closest("[data-message-id]")!.querySelector(".rp-prose")!.getBoundingClientRect();
      return mark.getBoundingClientRect().bottom <= text.top + 0.5;
    }));
    expect(await markAbove(), "the line 'no reply' went under the text").toEqual([true, true]);

    // A root set later runs after one set earlier, and wins.
    for (const [size, root] of [[PHONE, 32], [SMALLEST, NEAR_NARROW], [SMALLEST, 32]] as const) {
      const at = `at ${size.width}px with a root of ${root}px`;
      await page.addInitScript(rootAt, `${root}px`);
      await page.setViewportSize(size);
      await page.reload();
      await atRoot(page, root);
      await expect(page.locator("[data-message-id]")).toHaveCount(10);
      for (const shape of await shapes(page)) {
        expect(shape.indent, `${at} the text begins past the avatar's gutter`).toBeLessThanOrEqual(60);
        expect(shape.avatarAbove, `${at} the avatar is not above the text`).toBe(true);
        expect(shape.nameAbove, `${at} the name is not above the text`).toBe(true);
        expect(shape.nameOffAvatar, `${at} the name is drawn over the avatar`).toBe(true);
      }
      expect(await markAbove(), `${at} the line 'no reply' went under the text`).toEqual([true, true]);
      expect(await misfits(page), at).toEqual([]);
    }
  });
}

for (const locale of LOCALES) {
  for (const [size, root] of [[PHONE, 32], [SMALLEST, NEAR_NARROW], [SMALLEST, 32]] as const) {
    test(`under very large text the reply being written takes the whole width as well, in ${locale} at ${size.width}px with a root of ${root}px`, async ({ page, request }) => {
      const convo = await conversationWithReply(request, { slowly: true });
      await phone(page, locale, size, root);
      await page.goto(`/#/chat/${convo.id}`);
      await atRoot(page, root);
      // By the box rather than its example, which the largest text cuts short.
      await page.locator("textarea").first().fill("And then?");
      await page.getByRole("button", { name: t("chat.input.sendTitle", undefined, locale), exact: true }).click();
      try {
        // Its words, as they arrive: the bubble that the reply then takes the place of.
        const words = page.locator(".stream-caret");
        await expect(words).toBeVisible();
        const shape = await words.evaluate((prose) => {
          const bubble = prose.closest(".msg-body")!.parentElement!;
          const avatar = bubble.firstElementChild!.getBoundingClientRect();
          const name = bubble.querySelector(".chat-name")!.getBoundingClientRect();
          const text = prose.getBoundingClientRect();
          return {
            indent: Math.round(text.left - bubble.getBoundingClientRect().left),
            avatarAbove: avatar.bottom <= text.top + 0.5,
            nameAbove: name.bottom <= text.top + 0.5,
            nameOffAvatar: name.left >= avatar.right - 0.5 || name.right <= avatar.left + 0.5
              || name.top >= avatar.bottom - 0.5 || name.bottom <= avatar.top + 0.5,
          };
        });
        expect(shape.indent, "the reply being written keeps the avatar's gutter").toBeLessThanOrEqual(60);
        expect(shape.avatarAbove, "the avatar is not above its words").toBe(true);
        expect(shape.nameAbove, "the name is not above its words").toBe(true);
        expect(shape.nameOffAvatar, "the name is drawn over the avatar").toBe(true);
      } finally {
        await stopTurn(request, convo.id);
      }
    });
  }
}

for (const locale of LOCALES) {
  test(`at 320 pixels a tile's badge leaves its star the room, whole or not there, in ${locale}`, async ({ page, request }) => {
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
      /** How much of the word is seen, of all of it: what its box shows of the pill, and the pill of the word. */
      const seen = () => label.evaluate((el) => {
        const [pill, box] = [el.getBoundingClientRect(), el.parentElement!.getBoundingClientRect()];
        const range = document.createRange();
        range.selectNodeContents(el);
        const word = range.getBoundingClientRect();
        const shown = Math.min(pill.bottom, box.bottom) - Math.max(pill.top, box.top);
        return { high: Math.round((100 * Math.max(0, shown)) / pill.height), wide: word.right <= Math.min(pill.right, box.right) + 0.5 };
      });
      expect(await seen(), `${kind} is not whole at the size of text a phone comes with`).toEqual({ high: 100, wide: true });
      expect((await label.evaluate(drawn)).right, `${kind}: the badge runs under the star`).toBeLessThanOrEqual(star.left + 0.5);
      // A little larger, still two tiles to a row: a word that no longer holds is not drawn at all, rather
      // than cut. With its icon, a scenario's does not in any language.
      await page.setViewportSize({ width: 360, height: 700 });
      await page.evaluate(() => (document.documentElement.style.fontSize = "18px"));
      const larger = await seen();
      expect(larger.high === 0 || (larger.high === 100 && larger.wide), `${kind} is cut: ${JSON.stringify(larger)}`).toBe(true);
      if (one === scenario) expect(larger.high, "the case looked for is not drawn").toBe(0);
      await page.evaluate(() => (document.documentElement.style.fontSize = ""));
      await page.setViewportSize({ width: 320, height: 700 });
    }
    // The star's reach is its own box: nothing of it runs past the button.
    expect(await misfits(page)).toEqual([]);
  });
}
