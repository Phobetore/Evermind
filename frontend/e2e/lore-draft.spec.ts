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

const brief = (page: Page) => page.getByPlaceholder(/^Describe the character you want/);
const generate = (page: Page) => page.getByRole("button", { name: "Generate the card" });
/** The keywords made tags under the lorebook, by the buttons that take each away. */
const typedKeys = (page: Page) => page.locator("[data-lore-draft]").getByRole("button", { name: /^Remove / });
/** A card that lacks nothing the assistant writes, so that only an entry can be added to it. */
const FULL = {
  personality: "Dry.", scenario: "A door.", alternate_greetings: ["Shut."], example_dialogues: "Hm.", tags: ["dry"], card_rules: 2,
  lore_entries: [{ keys: ["gate"], content: "The gate shuts at dusk." }],
};

/** What the page sends when the card is asked for, and what the model read of it, both answered by
 *  the test: nothing is written. */
async function asked(page: Page): Promise<Record<string, unknown>> {
  const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/api/characters/assist"));
  await page.route("**/api/characters/assist", (route) => route.fulfill({
    status: 422, json: { error: "Too long.", kind: "brief_too_long", params: { needed: 20_000, context: 16_384 } },
  }));
  await brief(page).fill("A seller of maps");
  await generate(page).click();
  const body = (await sent).postDataJSON();
  await expect(page.getByRole("alert").filter({ hasText: "too long for this model" })).toBeVisible();
  await page.unroute("**/api/characters/assist");
  return body;
}

test("the card assistant is told of the entry being typed, whichever half it has, and a refusal leaves it as it was", async ({ page, request }) => {
  const card = await makeCharacter(request, { lore_entries: [{ keys: ["gate"], content: "The gate shuts at dusk." }] });
  await page.goto(`/#/characters/${card.id}/edit`);
  // With nothing typed, or spaces alone, the request is the one it was before there was a draft.
  const before = await asked(page);
  expect(before.existing).not.toHaveProperty("lore_draft");
  await content(page).fill("  ");
  await keys(page).fill(" ");
  const { client_id: first, ...spaces } = await asked(page);
  const { client_id: second, ...none } = before;
  expect(first).not.toBe(second);
  expect(spaces).toEqual(none);

  await content(page).fill("The bell rings at noon.");
  expect((await asked(page)).existing).toEqual({
    ...before.existing as object, lore_draft: { keys: [], content: "The bell rings at noon." },
  });
  await expect(content(page)).toHaveValue("The bell rings at noon.");

  // An entry of the book being edited goes as it stands in its box, once, in its own place.
  await page.locator("textarea").filter({ hasText: "The gate shuts at dusk." }).fill("The gate is never shut.");
  await content(page).fill("");
  await keys(page).fill("bell");
  await keys(page).press("Enter");
  // A second word left in the box, whose placeholder went with the first.
  await page.locator("[data-lore-draft] input").fill("noon");
  const body = await asked(page) as { existing: { lore_entries: { keys: string[]; content: string }[]; lore_draft: unknown } };
  expect(body.existing.lore_entries.map((e) => [e.keys, e.content])).toEqual([[["gate"], "The gate is never shut."]]);
  expect(body.existing.lore_draft).toEqual({ keys: ["bell", "noon"], content: "" });
  await expect(page.getByRole("button", { name: "Remove bell" })).toBeVisible();
});

test("an entry the model writes on the subject of the one being typed is not added, nor counted", async ({ page, request }) => {
  const card = await makeCharacter(request, FULL);
  await page.goto(`/#/characters/${card.id}/edit`);
  await keys(page).fill("Líghthouse");
  await keys(page).press("Enter");
  await content(page).fill("Nobody has lit it since the flood.");
  const ended = cardEnds(page);
  // The stand-in model answers with one entry, its keyword "lighthouse".
  await brief(page).fill("A seller of maps MOCK_LORE");
  await generate(page).click();
  await ended;
  await expect(page.getByRole("status").filter({ hasText: t("characters.assist.addedNothing") })).toBeVisible();
  await expect(page.locator("textarea").filter({ hasText: "The lighthouse keeper is her brother." })).toHaveCount(0);
  await expect(typedKeys(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Remove Líghthouse" })).toBeVisible();
  await expect(content(page)).toHaveValue("Nobody has lit it since the flood.");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${card.id}$`));
  expect(await loreOf(request, card.id)).toEqual([
    { keys: ["gate"], content: "The gate shuts at dusk." },
    { keys: ["Líghthouse"], content: "Nobody has lit it since the flood." },
  ]);
});

/** A card being written whose end is the test's to give, with what the model wrote: the person types
 *  until then. */
async function heldJob(page: Page, id: string) {
  const running = {
    id, running: true, seconds: 1, thought: 0, written: 0, fields: [], lore: 0, writing: null,
    draft: null, missing: [], cut: false, unread: false, stopped: false, error: null,
  };
  let now: Record<string, unknown> = running;
  await page.route("**/api/characters/assist", (route) => route.fulfill({ status: 202, json: { id } }));
  await page.route(`**/api/characters/assist/${id}`, (route) => route.fulfill({ json: now }));
  return { ends: (how: Record<string, unknown>) => { now = { ...running, running: false, ...how }; } };
}
const stop = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });
const entryBox = (page: Page, text: string | RegExp) => page.locator("textarea").filter({ hasText: text });

test("an entry finished and added while the card is written, and one typed since, keep their subjects, and a failure leaves what is typed", async ({ page, request }) => {
  const card = await makeCharacter(request, FULL);
  await page.goto(`/#/characters/${card.id}/edit`);
  const job = await heldJob(page, "written");
  await content(page).fill("Élise keeps the toll bridge.");
  await brief(page).fill("A seller of maps");
  await generate(page).click();
  await expect(stop(page)).toBeVisible();
  await keys(page).fill("Élise");
  await page.getByRole("button", { name: t("lorebook.addEntryButton") }).click();
  await expect(content(page)).toHaveValue("");
  await keys(page).fill("mill");
  await content(page).fill("The mill grinds at night.");
  job.ends({ draft: { lore_entries: [
    { keys: ["the toll bridge", "elise"], content: "Its keeper, again." },
    { keys: ["Mill", "the miller"], content: "It grinds, again." },
    { keys: ["docks"], content: "Where salt is sold." },
  ] } });
  await expect(page.getByRole("status").filter({ hasText: t("characters.assist.addedLore", { count: 1 }) })).toBeVisible();
  await expect(entryBox(page, "Where salt is sold.")).toBeVisible();
  await expect(entryBox(page, /, again\.$/)).toHaveCount(0);

  (await heldJob(page, "failed")).ends({ error: { error: "Connection reset.", kind: "model_connection_lost" } });
  await generate(page).click();
  await expect(page.locator("p[role=alert]")).toBeVisible();
  await expect(content(page)).toHaveValue("The mill grinds at night.");
  await expect(page.getByRole("button", { name: "Remove mill" })).toBeVisible();
});

const WRITTEN = { draft: { lore_entries: [
  { keys: ["the keeper", "elise"], content: "She keeps it, again." },
  { keys: ["docks"], content: "Where salt is sold." },
] } };

test("an entry finished and saved with a new card while it is written keeps its subject once the form opens again", async ({ page, request }) => {
  const name = `Finished ${Date.now()}`;
  await page.goto("/#/characters/new");
  await page.getByLabel("Name", { exact: true }).fill(name);
  const job = await heldJob(page, "saved-meanwhile");
  await content(page).fill("Élise keeps the toll bridge.");
  await brief(page).fill("A seller of maps");
  await generate(page).click();
  await expect(stop(page)).toBeVisible();
  await keys(page).fill("Élise");
  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page).toHaveURL(/#\/characters\/(?!new$)[^/]+$/);
  const id = page.url().split("/").pop()!;

  await page.getByRole("link", { name: "Edit" }).click();
  await expect(stop(page)).toBeVisible();
  job.ends(WRITTEN);
  await expect(entryBox(page, "Where salt is sold.")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  expect(await loreOf(request, id)).toEqual([
    { keys: ["Élise"], content: "Élise keeps the toll bridge." },
    { keys: ["docks"], content: "Where salt is sold." },
  ]);
});

test("an entry begun, finished and saved while the card is written keeps its subject once the form opens again", async ({ page, request }) => {
  const card = await makeCharacter(request, FULL);
  await page.goto(`/#/characters/${card.id}/edit`);
  const job = await heldJob(page, "begun-since");
  await brief(page).fill("A seller of maps");
  await generate(page).click();
  await expect(stop(page)).toBeVisible();
  await keys(page).fill("Élise");
  await content(page).fill("Élise keeps the toll bridge.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${card.id}$`));

  await page.getByRole("link", { name: "Edit" }).click();
  await expect(stop(page)).toBeVisible();
  // The book's own "gate", which the card was asked for with, is no subject kept from it.
  const guard = { keys: ["gate", "the guard"], content: "He opens it at dawn." };
  job.ends({ draft: { lore_entries: [...WRITTEN.draft.lore_entries, guard] } });
  await expect(page.getByRole("status").filter({ hasText: t("characters.assist.addedLore", { count: 2 }) })).toBeVisible();
  await expect(entryBox(page, "Where salt is sold.")).toBeVisible();
  await expect(entryBox(page, guard.content)).toBeVisible();
  await expect(entryBox(page, /, again\.$/)).toHaveCount(0);
});

test("a start asked again after its answer was lost leaves out the twin of an entry added between the two", async ({ page, request }) => {
  const card = await makeCharacter(request, FULL);
  await page.goto(`/#/characters/${card.id}/edit`);
  // The server begins the card, and the page never hears of it.
  const ids: string[] = [];
  let lost = true;
  await page.route("**/api/characters/assist", async (route) => {
    const answer = await route.fetch();
    ids.push((await answer.json()).id);
    if (lost) await route.abort();
    else await route.fulfill({ response: answer });
    lost = false;
  });
  await content(page).fill("Nobody has lit it since the flood.");
  // The stand-in model answers with one entry, its keyword "lighthouse".
  await brief(page).fill("A seller of maps MOCK_LORE");
  await generate(page).click();
  await expect(page.locator("p[role=alert]")).toBeVisible();

  await keys(page).fill("Líghthouse");
  await page.getByRole("button", { name: t("lorebook.addEntryButton") }).click();
  const ended = cardEnds(page);
  await generate(page).click();
  await ended;
  expect(ids).toEqual([ids[0], ids[0]]);
  await expect(page.getByRole("status").filter({ hasText: t("characters.assist.addedNothing") })).toBeVisible();
  await expect(entryBox(page, "The lighthouse keeper is her brother.")).toHaveCount(0);
  await expect(entryBox(page, "Nobody has lit it since the flood.")).toHaveCount(1);
});

test("an entry added before the card is asked for shares a keyword with a new one, which covers something else", async ({ page, request }) => {
  const card = await makeCharacter(request, FULL);
  await page.goto(`/#/characters/${card.id}/edit`);
  const job = await heldJob(page, "told-of-it");
  await keys(page).fill("harbour");
  await content(page).fill("The harbour freezes in winter.");
  await page.getByRole("button", { name: t("lorebook.addEntryButton") }).click();
  await brief(page).fill("A seller of maps");
  await generate(page).click();
  await expect(stop(page)).toBeVisible();
  job.ends({ draft: { lore_entries: [{ keys: ["harbour", "quay"], content: "Where the boats unload." }] } });
  await expect(page.getByRole("status").filter({ hasText: t("characters.assist.addedLore", { count: 1 }) })).toBeVisible();
  await expect(entryBox(page, "Where the boats unload.")).toBeVisible();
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
