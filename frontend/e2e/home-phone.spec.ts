import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { inLocale, makeCharacter, misfits, rootAt, t } from "./fixtures";

/**
 * The home page as a newcomer meets it on a phone, in every language. At 320 px a tile's badge
 * leaves its star the room.
 */

const LOCALES = ["en", "fr", "de", "es"] as const;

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
