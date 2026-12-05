import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { makeCharacter, misfits, rootAt, t } from "./fixtures";

// The cards a test sows, deleted after it: their tags would join the home page's row in later files.
const made: string[] = [];
test.afterEach(async ({ request }) => {
  await Promise.all(made.splice(0).map((id) => request.delete(`${API}/api/characters/${id}`)));
});

async function card(request: APIRequestContext, fields: Record<string, unknown>) {
  const character = await makeCharacter(request, fields);
  made.push(character.id);
  return character;
}

/** The home page drawn with only these cards of the light list, the others other files made
 *  being left out, or with none at all. */
async function homeOf(page: Page, ids: string[]) {
  await page.route((url) => url.pathname.endsWith("/api/characters") && url.searchParams.get("fields") === "card", async (route) => {
    const all: { id: string }[] = await (await route.fetch()).json();
    await route.fulfill({ json: all.filter((c) => ids.includes(c.id)) });
  });
  await page.goto("/#/");
}

const searchOf = (page: Page) => page.getByPlaceholder("Search by name, mood…");
const tileOf = (page: Page, id: string) => page.locator(`main a[href$="/characters/${id}"]`);
const settledSearch = (page: Page) => expect(page.getByText(t("home.searchingDescriptions"))).toHaveCount(0);

test("the home page finds a card by its words whatever their case, and a % is a percent sign", async ({ page, request }) => {
  const stamp = Date.now();
  const sung = await card(request, { name: `Éloïse ${stamp}`, tagline: "Sings at 100% of her voice", kind: "scenario" });
  const roomed = await card(request, { name: `Mira ${stamp}`, description: "Keeps rooms 1000 to 1050." });
  await page.goto("/#/");
  const shown = (card: { name: string }) => page.locator("main").getByRole("heading", { name: card.name });
  const search = searchOf(page);

  // The one left out first: what is shown before the search has been made is everything.
  await search.fill(`ÉLOÏSE ${stamp}`);
  await expect(shown(roomed)).toBeHidden();
  await expect(shown(sung)).toBeVisible();

  await search.fill("100%");
  await expect(shown(roomed)).toBeHidden();
  await expect(shown(sung)).toBeVisible();

  await search.fill(` ${stamp} `);
  await expect(shown(roomed)).toBeVisible();
  await page.getByRole("button", { name: "Scenarios" }).click();
  await expect(shown(roomed)).toBeHidden();
  await expect(shown(sung)).toBeVisible();
});

test("the home page finds a card whatever the accents typed or left out: frere, eloise, coeur", async ({ page, request }) => {
  const stamp = Date.now();
  const brother = await card(request, { name: `Frère Anselme ${stamp}`, tagline: "", description: "" });
  const eloise = await card(request, { name: `Éloïse ${stamp}`, tagline: "", description: "" });
  const heart = await card(request, { name: `Orme ${stamp}`, tagline: "Un cœur de pierre", description: "" });
  const sword = await card(request, { name: `Saule ${stamp}`, tagline: "", description: "Elle garde l'épée de son frère." });
  const all = [brother, eloise, heart, sword];
  await homeOf(page, all.map((c) => c.id));
  const search = searchOf(page);
  const onlyShown = async (...shown: { id: string }[]) => {
    for (const c of all) await (shown.includes(c) ? expect(tileOf(page, c.id)).toBeVisible() : expect(tileOf(page, c.id)).toBeHidden());
  };

  // A description is read by the server, which folds it too.
  await search.fill("EPEE");
  await settledSearch(page);
  await onlyShown(sword);

  // The names and taglines are read here, at once: the descriptions' search left unanswered.
  await page.route((url) => url.pathname.endsWith("/api/characters/search"), () => new Promise<void>(() => {}));
  await search.fill(`frere anselme ${stamp}`);
  await onlyShown(brother);
  await search.fill(`ELOISE ${stamp}`);
  await onlyShown(eloise);
  await search.fill("coeur de");
  await onlyShown(heart);
  // And the other way round: an accent typed finds the word written without it.
  await search.fill(`Orme ${stamp}`.replace("O", "Ó"));
  await onlyShown(heart);
  // An accent alone is no text, here as on the server: it finds nothing.
  await search.fill("\u0301");
  await onlyShown();
});

test("a word that begins a tag finds its card at once, whatever its case and the spaces around it", async ({ page, request }) => {
  const stamp = Date.now();
  const tagged = await card(request, { name: `Orme ${stamp}`, tagline: "", description: "", tags: [`Gothic${stamp} Horror`] });
  const other = await card(request, { name: `Saule ${stamp}`, tags: [`Noir${stamp}`] });
  // The descriptions' search left unanswered: the tags are read on the page, as the names are.
  await page.route((url) => url.pathname.endsWith("/api/characters/search"), () => new Promise<void>(() => {}));
  await homeOf(page, [tagged.id, other.id]);
  await searchOf(page).fill(`  GOTHIC${stamp} `);
  await expect(tileOf(page, tagged.id)).toBeVisible();
  await expect(tileOf(page, other.id)).toBeHidden();
});

test("a search that finds nothing says what was sought, keeps its tags, and one press brings every card back", async ({ page, request }) => {
  const stamp = Date.now();
  const tag = `lande${stamp}`;
  const moor = await card(request, { name: `Lande ${stamp}`, tags: [tag] });
  await homeOf(page, [moor.id]);
  const chip = page.locator("main").getByRole("button", { name: tag });
  await expect(chip).toBeVisible();
  const sought = `gothic${stamp}`;
  await searchOf(page).fill(sought);
  await settledSearch(page);
  const said = page.getByRole("status").filter({ hasText: t("home.noMatch.words", { text: sought }) });
  await expect(said).toBeVisible();
  await expect(page.getByText(t("home.emptyState.title"))).toHaveCount(0);
  // The row of tags stays, to search by one of them instead.
  await expect(chip).toBeVisible();

  await page.getByRole("button", { name: t("home.noMatch.showAll") }).click();
  await expect(searchOf(page)).toHaveValue("");
  await expect(searchOf(page)).toBeFocused();
  await expect(tileOf(page, moor.id)).toBeVisible();
  await expect(said).toHaveCount(0);
});

test("a filter that leaves nothing says which, and the newcomer's page is only for a home without cards", async ({ page, request }) => {
  const stamp = Date.now();
  const tag = `bruyere${stamp}`;
  const plain = await card(request, { name: `Plain ${stamp}`, tags: [tag] });
  await homeOf(page, [plain.id]);
  await page.getByTitle(t("home.favoritesOnlyTitle")).click();
  await expect(page.getByRole("status").filter({ hasText: t("home.noMatch.favorites") })).toBeVisible();
  await page.getByRole("button", { name: "Scenarios" }).click();
  await expect(page.getByRole("status").filter({ hasText: t("home.noMatch.favorites") })).toBeVisible();
  await page.getByTitle(t("home.favoritesOnlyTitle")).click();
  await expect(page.getByRole("status").filter({ hasText: t("home.noMatch.scenarios") })).toBeVisible();
  await expect(page.getByText(t("home.emptyState.title"))).toHaveCount(0);

  // A tag chosen among all the cards, then a tab without them: the chosen tag stays, to be let go of.
  await page.getByRole("button", { name: "All", exact: true }).click();
  const chip = page.locator("main").getByRole("button", { name: tag });
  await chip.click();
  await page.getByRole("button", { name: "Scenarios" }).click();
  await expect(page.getByRole("status").filter({ hasText: t("home.noMatch.tag", { tag }) })).toBeVisible();
  await expect(chip).toBeVisible();
  await page.getByRole("button", { name: t("home.noMatch.showAll") }).click();
  await expect(tileOf(page, plain.id)).toBeVisible();

  await page.unrouteAll({ behavior: "wait" });
  await homeOf(page, []);
  // Going to the same address only moves its hash: the list is read again on a reload.
  await page.reload();
  await expect(page.getByText(t("home.emptyState.title"))).toBeVisible();
  await expect(page.getByRole("button", { name: t("home.noMatch.showAll") })).toHaveCount(0);
});

test("a search that finds a card a filter then hides names the filter, not the search", async ({ page, request }) => {
  const stamp = Date.now();
  const tag = `brume${stamp}`;
  const loved = await card(request, { name: `Mira ${stamp}`, tags: [tag] });
  await request.put(`${API}/api/characters/${loved.id}`, { data: { is_favorite: true } });
  const plain = await card(request, { name: `Orme ${stamp}`, tags: [`lande${stamp}`] });
  await homeOf(page, [loved.id, plain.id]);
  const said = (sentence: string) => page.getByRole("status").filter({ hasText: sentence });
  const sought = `Orme ${stamp}`;

  // Orme is found, and the favourites are what leave it out.
  await page.getByTitle(t("home.favoritesOnlyTitle")).click();
  await expect(tileOf(page, loved.id)).toBeVisible();
  await searchOf(page).fill(sought);
  await settledSearch(page);
  await expect(said(t("home.noMatch.favorites"))).toBeVisible();
  await expect(said(t("home.noMatch.words", { text: sought }))).toHaveCount(0);
  await page.getByTitle(t("home.favoritesOnlyTitle")).click();
  await expect(tileOf(page, plain.id)).toBeVisible();

  // Orme is found, and the tag chosen is what leaves it out.
  await searchOf(page).fill("");
  await page.locator("main").getByRole("button", { name: tag }).click();
  await searchOf(page).fill(sought);
  await settledSearch(page);
  await expect(said(t("home.noMatch.tag", { tag }))).toBeVisible();
  await expect(said(t("home.noMatch.words", { text: sought }))).toHaveCount(0);
  await page.locator("main").getByRole("button", { name: tag }).click();
  await expect(tileOf(page, plain.id)).toBeVisible();

  // Orme's own tag chosen with the favourites on: Orme carries the tag, the favourites hide it.
  const plainTag = `lande${stamp}`;
  await searchOf(page).fill("");
  await page.locator("main").getByRole("button", { name: plainTag }).click();
  await page.getByTitle(t("home.favoritesOnlyTitle")).click();
  await expect(said(t("home.noMatch.favorites"))).toBeVisible();
  await expect(said(t("home.noMatch.tag", { tag: plainTag }))).toHaveCount(0);
  await searchOf(page).fill(sought);
  await settledSearch(page);
  await expect(said(t("home.noMatch.favorites"))).toBeVisible();
  await expect(said(t("home.noMatch.tag", { tag: plainTag }))).toHaveCount(0);
  await page.getByTitle(t("home.favoritesOnlyTitle")).click();
  await page.locator("main").getByRole("button", { name: plainTag }).click();
  await expect(tileOf(page, plain.id)).toBeVisible();

  // Orme is a character: on the tab of scenarios the sentence speaks of that tab only.
  await page.getByRole("button", { name: "Scenarios" }).click();
  await settledSearch(page);
  await expect(said(t("home.noMatch.wordsHere", { text: sought }))).toBeVisible();
  await expect(said(t("home.noMatch.words", { text: sought }))).toHaveCount(0);
});

// What was sought is the person's own: a long word must not push the page sideways.
test.describe("a search that finds nothing fits a phone", () => {
  for (const locale of ["en", "fr", "de", "es"]) {
    test(`in ${locale}`, async ({ page, request }) => {
      const stamp = Date.now();
      const moor = await card(request, { name: `Lande ${stamp}`, tags: [`lande${stamp}`] });
      await page.addInitScript((chosen) => localStorage.setItem("evermind:locale", chosen), locale);
      for (const [width, height, root] of [[390, 844, ""], [320, 640, "32px"]] as const) {
        await page.setViewportSize({ width, height });
        if (root) await page.addInitScript(rootAt, root);
        await homeOf(page, [moor.id]);
        // The second time the address is the same: only a reload runs the larger root.
        await page.reload();
        if (root) expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
        const sought = `Unwahrscheinlichkeitsdrive${stamp}`;
        await page.locator("main input").first().fill(sought);
        await expect(page.getByRole("status").filter({ hasText: t("home.noMatch.words", { text: sought }, locale) })).toBeVisible();
        expect(await misfits(page), `at ${width}px`).toEqual([]);
      }
    });
  }
});
