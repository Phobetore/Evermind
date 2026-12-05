import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { cardEnds, inLocale, makeCharacter, misfits, t } from "./fixtures";

/** An entry typed under the lorebook and never added is kept by the save, or stops it and says why:
 *  it is never lost without a word. */

async function loreOf(request: APIRequestContext, id: string): Promise<{ keys: string[]; content: string }[]> {
  const card = await (await request.get(`${API}/api/characters/${id}`)).json();
  return card.lore_entries.map((e: { keys: string[]; content: string }) => ({ keys: e.keys, content: e.content }));
}

const keys = (page: Page) => page.getByPlaceholder(t("lorebook.keysPlaceholder"));
const content = (page: Page) => page.getByPlaceholder(t("lorebook.contentPlaceholder"));

test("an entry typed and not added goes with the card, made or saved again @desktop", async ({ page, request }) => {
  const name = `Draft ${Date.now()}`;
  await page.goto("/#/characters/new");
  await page.getByLabel("Name", { exact: true }).fill(name);
  await keys(page).fill("harbour");
  await keys(page).press("Enter");
  await content(page).fill("The harbour freezes in winter.");
  // The section does not say it is empty while an entry is being typed in it.
  await expect(page.getByText(t("lorebook.emptyState"))).toHaveCount(0);
  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page).toHaveURL(/#\/characters\/(?!new$)[^/]+$/);
  const made = (await (await request.get(`${API}/api/characters`)).json())
    .filter((c: { name: string }) => c.name === name);
  expect(made).toHaveLength(1);
  expect(await loreOf(request, made[0].id)).toEqual([{ keys: ["harbour"], content: "The harbour freezes in winter." }]);

  // Edited: a word still in its box, never made a tag, counts as the keyword. The save is reached
  // with the box still focused, as a tap does on iOS Safari: no blur makes the word a tag first.
  await page.getByRole("link", { name: "Edit" }).click();
  await content(page).fill("The bell rings at noon.");
  await keys(page).fill("bell");
  await expect(keys(page)).toBeFocused();
  await page.getByRole("button", { name: "Save", exact: true }).dispatchEvent("click");
  await expect(page).toHaveURL(new RegExp(`#/characters/${made[0].id}$`));
  expect(await loreOf(request, made[0].id)).toEqual([
    { keys: ["harbour"], content: "The harbour freezes in winter." },
    { keys: ["bell"], content: "The bell rings at noon." },
  ]);
});

test("an entry with no keyword stops the save, which says so, until it is finished or cleared", async ({ page, request }) => {
  const card = await makeCharacter(request, { lore_entries: [{ keys: ["gate"], content: "The gate shuts at dusk." }] });
  await page.goto(`/#/characters/${card.id}/edit`);
  await content(page).fill("The bell rings at noon.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: t("lorebook.draftUnfinished") })).toBeVisible();
  // The keyword is what it lacks: the keyboard is put there.
  await expect(keys(page)).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`#/characters/${card.id}/edit$`));
  expect(await loreOf(request, card.id)).toEqual([{ keys: ["gate"], content: "The gate shuts at dusk." }]);

  // Stopped again, it is said again: a new alert, which a screen reader announces anew.
  const first = await page.getByRole("alert").filter({ hasText: t("lorebook.draftUnfinished") }).elementHandle();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => first!.evaluate((node) => node.isConnected)).toBe(false);
  await expect(page.getByRole("alert").filter({ hasText: t("lorebook.draftUnfinished") })).toHaveCount(1);

  await page.getByRole("button", { name: t("lorebook.clearDraftButton") }).click();
  await expect(content(page)).toHaveValue("");
  await expect(page.getByText(t("lorebook.draftUnfinished"))).toHaveCount(0);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${card.id}$`));
  expect(await loreOf(request, card.id)).toEqual([{ keys: ["gate"], content: "The gate shuts at dusk." }]);
});

test("what Add entry says of an unfinished entry goes once it is finished, and a stopped save says it once", async ({ page, request }) => {
  const card = await makeCharacter(request);
  await page.goto(`/#/characters/${card.id}/edit`);
  const lacks = page.getByText(t("lorebook.entryRequiredError"));
  const unfinished = page.getByText(t("lorebook.draftUnfinished"));

  await content(page).fill("The bell rings at noon.");
  await page.getByRole("button", { name: t("lorebook.addEntryButton") }).click();
  await expect(lacks).toBeVisible();
  // Stopped by the save as well: one sentence says what the entry lacks, not two.
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(unfinished).toBeVisible();
  await expect(lacks).toHaveCount(0);

  // Finished, nothing says it lacks anything, and the save takes it.
  await keys(page).fill("bell");
  await keys(page).press("Enter");
  await expect(lacks).toHaveCount(0);
  await expect(unfinished).toHaveCount(0);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${card.id}$`));
  expect(await loreOf(request, card.id)).toEqual([{ keys: ["bell"], content: "The bell rings at noon." }]);
});

test("the card assistant adds its entries and leaves the one being typed as it was", async ({ page, request }) => {
  await makeCharacter(request);
  const name = `Assisted ${Date.now()}`;
  await page.goto("/#/characters/new");
  await keys(page).fill("bell");
  await keys(page).press("Enter");
  await content(page).fill("The bell rings at noon.");
  const ended = cardEnds(page);
  await page.getByPlaceholder(/^Describe the character you want/).fill("A seller of maps MOCK_LORE");
  await page.getByRole("button", { name: "Generate the card" }).click();
  await ended;
  await expect(page.locator("textarea").filter({ hasText: "The lighthouse keeper is her brother." })).toBeVisible();
  await expect(content(page)).toHaveValue("The bell rings at noon.");

  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page).toHaveURL(/#\/characters\/(?!new$)[^/]+$/);
  const made = (await (await request.get(`${API}/api/characters`)).json())
    .filter((c: { name: string }) => c.name === name);
  expect(await loreOf(request, made[0].id)).toEqual([
    { keys: ["lighthouse"], content: "The lighthouse keeper is her brother." },
    { keys: ["bell"], content: "The bell rings at noon." },
  ]);
});

test("a form whose only change is an entry being typed asks before it is left", async ({ page, request }) => {
  const card = await makeCharacter(request);
  await page.goto(`/#/characters/${card.id}`);
  await page.getByRole("link", { name: "Edit" }).click();
  await content(page).fill("The bell rings at noon.");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: t("characters.form.stay") }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(content(page)).toHaveValue("The bell rings at noon.");
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`what a stopped save says of the entry fits a phone, in ${locale}`, async ({ page, request }) => {
    const card = await makeCharacter(request);
    await inLocale(page, locale);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/characters/${card.id}/edit`);
    await page.getByPlaceholder(t("lorebook.keysPlaceholder", undefined, locale)).fill("bell");
    await page.getByPlaceholder(t("lorebook.keysPlaceholder", undefined, locale)).press("Enter");
    // Opened, the advanced settings put the save button a screen or more below the lorebook.
    await page.getByRole("button", { name: t("characters.form.advancedSettingsToggle", undefined, locale) }).click();
    const save = page.getByRole("button", { name: t("common.save", undefined, locale), exact: true });
    await save.scrollIntoViewIfNeeded();
    await expect(page.getByPlaceholder(t("lorebook.contentPlaceholder", undefined, locale))).not.toBeInViewport();
    await save.click();
    const said = page.getByRole("alert").filter({ hasText: t("lorebook.draftUnfinished", undefined, locale) });
    await expect(said).toBeVisible();
    await expect(said).toBeInViewport();
    // The content is what it lacks this time.
    await expect(page.getByPlaceholder(t("lorebook.contentPlaceholder", undefined, locale))).toBeFocused();
    // Brought into view with its way out, wherever the save button was.
    await expect(page.getByRole("button", { name: t("lorebook.clearDraftButton", undefined, locale) })).toBeInViewport();
    expect(await misfits(page, "[data-lore-unfinished]")).toEqual([]);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.documentElement.style.setProperty("font-size", "32px"));
    expect(await misfits(page, "[data-lore-unfinished]")).toEqual([]);
  });
}
