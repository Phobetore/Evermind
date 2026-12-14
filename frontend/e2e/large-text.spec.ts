import { expect, test, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, inLocale, makeCharacter, misfits, rootAt, t, wordPieces } from "./fixtures";

/**
 * The pages that did not fit a small phone at a very large text size: 320 by 640, with a root of
 * 32 px, as Safari and Firefox set it for the largest system text. Each is measured whole, in the
 * languages whose words are the longest.
 */

const LOCALES = ["en", "fr", "de"] as const;

async function large(page: Page, locale: string) {
  await inLocale(page, locale);
  await page.addInitScript(rootAt, "32px");
  await page.setViewportSize({ width: 320, height: 640 });
}

async function at32(page: Page) {
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
}

/** A character with a conversation that has a reply, so that her page lists it. */
async function characterWithConversation(request: Parameters<typeof makeCharacter>[0]) {
  const card = await makeCharacter(request, { name: "Wilhelmina" });
  const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: card.id } })).json();
  await chat(request, { conversation_id: convo.id, mode: "send", content: "Tell me." });
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title: "An evening at the lighthouse" } });
  return { card, convo };
}

for (const locale of LOCALES) {
  test(`a character's page fits, in ${locale}`, async ({ page, request }) => {
    const { card } = await characterWithConversation(request);
    await large(page, locale);
    await page.goto(`/#/characters/${card.id}`);
    await at32(page);
    await expect(page.locator("main button", { hasText: "An evening at the lighthouse" })).toBeVisible();
    expect(await misfits(page)).toEqual([]);
  });
}

for (const locale of [...LOCALES, "es"] as const) {
  test(`the list of conversations behind its window of deletion fits, in ${locale}`, async ({ page, request }) => {
    const { convo } = await characterWithConversation(request);
    await large(page, locale);
    await page.goto("/#/chat");
    await at32(page);
    const row = page.locator(`main a[href="#/chat/${convo.id}"]`);
    await row.scrollIntoViewIfNeeded();
    await row.getByRole("button", { name: t("common.delete", undefined, locale), exact: true }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    expect(await misfits(page)).toEqual([]);
  });

  test(`a character's form behind its window of deletion fits, in ${locale}`, async ({ page, request }) => {
    const card = await makeCharacter(request, { name: "Wilhelmina" });
    await large(page, locale);
    await page.goto(`/#/characters/${card.id}/edit`);
    await at32(page);
    await page.locator("main").getByRole("button", { name: t("common.delete", undefined, locale), exact: true }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    expect(await misfits(page)).toEqual([]);
  });
}

/** Puts in the card form all it can draw: two tags and several openings, an entry saved with its
 *  settings opened, an entry half written that a press of Add refused, and the advanced settings. */
async function fillCardForm(page: Page, locale: string) {
  const say = (key: string) => t(key, undefined, locale);
  const typed = async (box: Locator, ...words: string[]) => {
    for (const word of words) {
      await box.fill(word);
      await box.press("Enter");
    }
  };
  const main = page.locator("main");
  // A box of tags by what is around it: its placeholder goes with the first tag.
  await typed(main.locator("label", { hasText: say("characters.form.tagsLabel") }).locator("input"), "Dunkelelfenkönigin", "enemies to lovers");
  for (const opening of ["The gate was shut.", "The lamp had gone out."]) {
    await main.getByRole("button", { name: say("characters.form.addGreetingButton"), exact: true }).click();
    await page.keyboard.type(opening);
  }
  const keys = main.locator("[data-lore-draft] input");
  const content = main.getByPlaceholder(say("lorebook.contentPlaceholder"));
  await typed(keys, "Leuchtturmwärterin", "the old lighthouse");
  await content.fill("The old lighthouse is lit by Wilhelmina alone.");
  await main.getByRole("button", { name: say("lorebook.addEntryButton"), exact: true }).click();
  await main.getByRole("button", { name: t("lorebook.settingsFor", { name: "Leuchtturmwärterin" }, locale), exact: true }).click();
  await typed(main.getByLabel(say("lorebook.secondaryKeysLabel"), { exact: true }), "Schiffbrüchige");
  await main.getByLabel(say("lorebook.placeLabel")).selectOption("4");
  await typed(keys, "Hafenmeisterei");
  await main.getByRole("button", { name: say("lorebook.addEntryButton"), exact: true }).click();
  await expect(main.getByText(say("lorebook.entryRequiredError"))).toBeVisible();
  await main.getByRole("button", { name: say("characters.form.advancedSettingsToggle") }).click();
}

for (const locale of [...LOCALES, "es"] as const) {
  test(`the card form, all of it opened, fits and is read whole, in ${locale}`, async ({ page, request }) => {
    const card = await makeCharacter(request, {
      name: "Wilhelmina", card_rules: 2, tags: ["slow burn"],
      creator_notes_multilingual: { de: "Für lange Abende." },
      lore_entries: [{ keys: ["Sturmflut", "the night of the flood"], content: "The flood took the lower town." }],
    });
    await large(page, locale);
    for (const address of ["/#/characters/new", `/#/characters/${card.id}/edit`]) {
      await page.goto(address);
      await at32(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.getByPlaceholder(t("lorebook.keysPlaceholder", undefined, locale))).toBeVisible();
      expect.soft(await misfits(page, "main", { words: true }), `${address}, as it opens`).toEqual([]);
      await fillCardForm(page, locale);
      expect.soft(await misfits(page, "main", { words: true }), `${address}, all of it opened`).toEqual([]);
    }
  });
}

// The syllables of the form's longest German labels, by where each may be cut.
const SYLLABLES: Record<string, number[]> = { Ausgangssituation: [3, 8, 10, 12, 13], Zweitstichwörter: [5, 10, 13] };

test("a german label of the card form longer than its line is cut between its syllables", async ({ page, request }) => {
  const card = await makeCharacter(request, { card_rules: 2, lore_entries: [{ keys: ["Flut"], content: "The flood." }] });
  await large(page, "de");
  await page.goto(`/#/characters/${card.id}/edit`);
  await at32(page);
  // Hyphenation reads the page's language.
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.getByRole("button", { name: t("lorebook.settingsFor", { name: "Flut" }, "de"), exact: true }).click();
  for (const [word, syllables] of Object.entries(SYLLABLES)) {
    const pieces = await wordPieces(page, "main", word);
    expect(pieces.length, `"${word}" fits its line: nothing is looked at`).toBeGreaterThan(1);
    const cuts = pieces.slice(0, -1).map((_, i) => pieces.slice(0, i + 1).join("").length);
    for (const at of cuts) expect(syllables, `"${word}" drawn as ${pieces.join(" / ")}`).toContain(at);
  }
});
