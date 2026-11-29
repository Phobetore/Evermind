import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { answer, badGateway, makeCharacter, misfits, PNG, rootAt, stamp, t } from "./fixtures";

/** A card's form left open in one window, the card saved in another meanwhile: the save says so
 *  and writes nothing, until the person chooses. */

type Card = { id: string; tagline: string; description: string; is_favorite: boolean; updated_at: string };

const made: string[] = [];
test.afterEach(async ({ request }) => {
  for (const id of made.splice(0)) await request.delete(`${API}/api/characters/${id}`);
});

/** A card, and the next second begun: the server dates a save to the second, so that a save made
 *  in the second the card was made in could not be told from the card as it was made. */
async function card(request: APIRequestContext): Promise<Card> {
  const fresh = await makeCharacter(request, { name: `Orme ${stamp()}`, tagline: "As made" });
  made.push(fresh.id);
  await new Promise((later) => setTimeout(later, 1_050 - (Date.now() % 1_000)));
  return fresh;
}

const read = async (request: APIRequestContext, id: string): Promise<Card> =>
  (await request.get(`${API}/api/characters/${id}`)).json();

const tagline = (page: Page, locale = "en") => page.getByRole("textbox", { name: t("characters.form.taglineLabel", undefined, locale) });
const description = (page: Page) => page.getByRole("textbox", { name: t("characters.form.descriptionLabel") });
const save = (page: Page, locale = "en") => page.getByRole("button", { name: t("common.save", undefined, locale), exact: true });
const told = (page: Page, locale = "en") => page.getByRole("alert").filter({ hasText: t("characters.form.savedElsewhere", undefined, locale) });

/** The card saved in a second window, as a phone and a computer both left open would. */
async function savedElsewhere(page: Page, id: string, text: string) {
  const other = await page.context().newPage();
  await other.goto(`/#/characters/${id}/edit`);
  await description(other).fill(text);
  await save(other).click();
  await expect(other).toHaveURL(new RegExp(`#/characters/${id}$`));
  await other.close();
}

test("a card saved in another window since says so, keeps what was typed, and writes mine only when asked @desktop", async ({ page, request }) => {
  const { id } = await card(request);
  await page.goto(`/#/characters/${id}/edit`);
  await tagline(page).fill("Mine");
  await savedElsewhere(page, id, "Theirs");

  await save(page).click();
  await expect(told(page)).toBeVisible();
  // At the keyboard, the choice is the next stop, not the top of the form.
  await expect(page.getByRole("button", { name: t("characters.form.seeSaved") })).toBeFocused();
  await expect(tagline(page)).toHaveValue("Mine");
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}/edit$`));
  const kept = await read(request, id);
  expect([kept.tagline, kept.description], "the save wrote over the other window's").toEqual(["As made", "Theirs"]);

  await page.getByRole("button", { name: t("characters.form.keepMine") }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  const mine = await read(request, id);
  expect([mine.tagline, mine.description]).toEqual(["Mine", "Terse. Does not repeat herself."]);
});

test("the saved version takes the place of what was typed only once the person agrees to lose it", async ({ page, request }) => {
  const { id } = await card(request);
  await page.goto(`/#/characters/${id}/edit`);
  await tagline(page).fill("Mine");
  await savedElsewhere(page, id, "Theirs");
  await save(page).click();
  await expect(told(page)).toBeVisible();

  const see = page.getByRole("button", { name: t("characters.form.seeSaved") });
  await see.click();
  await expect(page.getByRole("alertdialog", { name: t("characters.form.seeSavedQuestion") })).toBeVisible();
  await answer(page, false);
  await expect(see).toBeFocused();
  await expect(tagline(page)).toHaveValue("Mine");
  await expect(told(page)).toBeVisible();

  await see.click();
  await answer(page, true);
  await expect(description(page)).toHaveValue("Theirs");
  // The form drawn again begins at its title, not at the top of the page.
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await expect(tagline(page)).toHaveValue("As made");
  await expect(told(page)).toHaveCount(0);
  // The form is the card as it is now: its save is an ordinary one.
  await tagline(page).fill("After");
  await save(page).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  const after = await read(request, id);
  expect([after.tagline, after.description]).toEqual(["After", "Theirs"]);
});

test("a form saved, whose portrait then failed, is saved again as its own save", async ({ page, request }) => {
  const { id } = await card(request);
  await page.goto(`/#/characters/${id}/edit`);
  await tagline(page).fill("First");
  await page.locator('input[type="file"]').setInputFiles({ name: "face.png", mimeType: "image/png", buffer: PNG });
  await page.route("**/api/characters/*/avatar", (route) => route.fulfill(badGateway));
  await save(page).click();
  await expect(page.getByText("HTTP 500")).toBeVisible();

  await page.unroute("**/api/characters/*/avatar");
  // A second later: the first save is not the card as the form first read it any more.
  await page.waitForTimeout(1_100);
  await tagline(page).fill("Second");
  await save(page).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  await expect(told(page)).toHaveCount(0);
  const saved = await read(request, id);
  expect(saved.tagline).toBe("Second");
  expect((saved as Card & { avatar_url: string | null }).avatar_url).toBeTruthy();
});

test("a favourite chosen elsewhere is not undone by a save of the form", async ({ page, request }) => {
  const { id } = await card(request);
  await page.goto(`/#/characters/${id}/edit`);
  await expect(tagline(page)).toHaveValue("As made");
  // A favourite is no edit of the card: the form's save is written, and leaves it chosen.
  await request.put(`${API}/api/characters/${id}`, { data: { is_favorite: true } });
  await tagline(page).fill("Mine");
  await save(page).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  const saved = await read(request, id);
  expect([saved.tagline, saved.is_favorite]).toEqual(["Mine", true]);
});

test.describe("what a save from a form left behind says fits a phone", () => {
  for (const locale of ["en", "fr", "de", "es"]) {
    test(`in ${locale}`, async ({ page, request }) => {
      await page.addInitScript((chosen) => localStorage.setItem("evermind:locale", chosen), locale);
      for (const [width, height, root] of [[390, 844, ""], [320, 640, "32px"]] as const) {
        const { id } = await card(request);
        await page.setViewportSize({ width, height });
        if (root) await page.addInitScript(rootAt, root);
        await page.goto(`/#/characters/${id}/edit`);
        await page.reload();
        await expect(tagline(page, locale)).toHaveValue("As made");
        await request.put(`${API}/api/characters/${id}`, { data: { description: "Theirs" } });
        await save(page, locale).click();
        await expect(told(page, locale)).toBeVisible();
        expect(await misfits(page), `at ${width}px`).toEqual([]);
        await page.getByRole("button", { name: t("characters.form.seeSaved", undefined, locale) }).click();
        await expect(page.getByRole("alertdialog")).toBeVisible();
        expect(await misfits(page, "[role=alertdialog]"), `the box at ${width}px`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
      }
    });
  }
});
