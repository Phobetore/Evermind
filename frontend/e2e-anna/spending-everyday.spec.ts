import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import type { Catalog } from "../src/data/anna/host";
import { misfits, rootAt, wordPieces } from "../e2e/fixtures";
import { answer, closeWindow, later, makeConversation, open, openPanel, openTab, scriptModel, seed, send, speaks, spent } from "./fixtures";
import { CATALOG } from "./keys";

/** Spending as a person comes to it: they play, then look at what it took, by period and by what it was for,
 *  save it to a file, clear what is old. What is slow, refused or left half-way is held by spending.spec.ts, and
 *  the words of each screen, in each language and at each width, by languages.spec.ts. */

/** The models the host lists here, in Energy a million tokens, each at prices of its own: an amount worked out
 *  at another's, or in another unit, is another amount. */
const SMALL = { modelName: "qwen3.8-flash", displayName: "Quill Small", pricing: { unit: "per_million_tokens", inputCU: 150, outputCU: 600 } };
const LARGE = { modelName: "lantern-9", displayName: "Lantern Nine", pricing: { unit: "per_million_tokens", inputCU: 2_000, outputCU: 8_000 } };
/** 2,000 tokens read and 100 written by the small one: 0.36 Energy. */
const bread = { pieces: ["Fresh ", "bread."], usage: { prompt: 2_000, completion: 100 } };
/** 3,000 read and 50 written by the large one, which the host served in place of the one asked: 6.40. */
const cake = { pieces: ["And ", "cake."], usage: { prompt: 3_000, completion: 50 }, model: LARGE.modelName };

/** A conversation, where the host lists these models to the pages opened after this. */
async function conversationWhereHostLists(page: Page, ...models: Catalog["models"]) {
  const convo = await makeConversation(page);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [CATALOG, JSON.stringify({ models })]);
  return convo;
}

const total = (page: Page) => page.locator("[data-total]");
const detail = (page: Page) => page.locator("[data-line-detail]");
/** What the line opened took, and over how many calls. */
const tookInAll = (page: Page) => detail(page).locator("p").filter({ hasText: /\d calls?$/ });
const choose = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

/** What each of these elements says, a piece a line of it, its spaces and the marks around a name set aside. */
const said = (each: Locator) => each.evaluateAll((elements) => elements.map((element) => (element as HTMLElement).innerText
  .replace(/[\u2066-\u2069]/g, "").split("\n").map((piece) => piece.replace(/\s+/g, " ").trim()).filter(Boolean)));

/** The lines of the list as it stands: the name of each, its amount, then what it holds. */
async function listSays(page: Page, lines: string[][]): Promise<void> {
  await expect.poll(() => said(page.locator("[data-cut-list] [data-key]"))).toEqual(lines);
}

/** A conversation with four calls on each of the last `days` days, its reply of `n` days ago at `n + 1` Energy:
 *  the sum of a few days is no other days'. The day is the 10th of March, in the afternoon. */
async function conversationOver(page: Page, days: number) {
  await page.clock.install({ time: "2026-03-10T15:04:00" });
  const convo = await makeConversation(page);
  const title = "Harbour night";
  await seed(page, ({ data }, { id, title }) => data.conversations.update(id, { title }), { id: convo.id, title });
  await spent(page, { id: convo.id, title, character: { id: convo.character_id, name: "Vane" } }, days, Array.from({ length: days }, (_, n) => n + 1));
  return { id: convo.id, title };
}

test("two replies, a line written for the person and Remember are each counted, under the model that served them and what they were for", async ({ page }) => {
  const convo = await conversationWhereHostLists(page, SMALL, LARGE);
  await scriptModel(page, "run", [bread, cake]);
  await scriptModel(page, "stream", [{ pieces: ["I sit ", "down."], credits: 0.31, usage: { prompt: 900, completion: 8 } }]);
  await scriptModel(page, "complete", [{
    pieces: [JSON.stringify({ facts: [{ content: "She bakes at night.", turn: 2 }], summary: "Bread, then cake." })],
    credits: 0.22, usage: { prompt: 700, completion: 40 },
  }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Is there bread?", 3);
  await send(page, "And cake?", 5);
  await page.getByTitle("Write my reply for me (editable before sending)").click();
  await expect(page.locator("textarea").first()).toHaveValue("I sit down.");
  await openPanel(page);
  await page.getByRole("button", { name: "Remember", exact: true }).click();
  await expect(page.getByRole("button", { name: "She bakes at night.", exact: true })).toBeVisible();

  // The line of its panel has them all, and leads to it in Spending.
  const line = page.locator("[data-spent-line]");
  await expect(line).toHaveText("This conversation: 7.29 Energy since the start");
  await line.click();
  await expect(tookInAll(page)).toHaveText("7.29 Energy4 calls");
  await expect.poll(() => said(detail(page).getByRole("listitem"))).toEqual([
    ["Lantern Nine: 6.40 Energy"], ["Quill Small: 0.89 Energy"],
    ["Replies: 6.76 Energy"], ["Write mine for me: 0.31 Energy"], ["Automatic memory: 0.22 Energy"],
  ]);
  await page.getByRole("button", { name: "Close" }).click();
  await expect(detail(page)).toHaveCount(0);

  await expect(total(page)).toHaveText("7.29 Energy");
  await expect(page.locator("[data-outside]")).toHaveText("of which 0.53 Energy outside replies: automatic memory, card assistant…");
  await listSays(page, [["Is there bread?", "7.29 Energy", "Vane · 4 calls"]]);
  await choose(page, "By model");
  await expect(page.locator("[data-service] h3")).toHaveText("Anna7.29 Energy");
  await listSays(page, [["Lantern Nine", "6.40 Energy", "1 call"], ["Quill Small", "0.89 Energy", "3 calls"]]);
  await choose(page, "By use");
  await listSays(page, [["Replies", "6.76 Energy", "2 calls"], ["Write mine for me", "0.31 Energy", "1 call"], ["Automatic memory", "0.22 Energy", "1 call"]]);
  await page.getByText("How it is counted").click();
  await expect.poll(() => said(page.locator("details").getByRole("listitem"))).toEqual([
    ["said by Anna: 0.53 Energy"], ["computed at Anna's price: 6.76 Energy"],
  ]);
});

test("a line written for the person counts at once in the panel left open beside the conversation", async ({ page }) => {
  test.skip(test.info().project.name === "phone", "On a phone the panel stands over the box: it is closed for the pen, and reads its line again as it opens.");
  const convo = await conversationWhereHostLists(page, SMALL);
  await scriptModel(page, "run", [bread]);
  await scriptModel(page, "stream", [{ pieces: ["I sit ", "down."], credits: 0.31, usage: { prompt: 900, completion: 8 } }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Is there bread?", 3);
  await openPanel(page);
  const line = page.locator("[data-spent-line]");
  await expect(line).toHaveText("This conversation: 0.36 Energy since the start");
  await page.getByTitle("Write my reply for me (editable before sending)").click();
  await expect(page.locator("textarea").first()).toHaveValue("I sit down.");
  await expect(line).toHaveText("This conversation: 0.67 Energy since the start");
});

test("a reply, and one stopped, are at what the host says they took: nothing of them is worked out", async ({ page }) => {
  const convo = await conversationWhereHostLists(page, SMALL);
  // Neither amount is the one the prices of the list would make.
  await scriptModel(page, "run", [
    { ...bread, credits: 1.25 }, { pieces: Array.from({ length: 60 }, (_, i) => `crumb${i} `), every: 200, usage: bread.usage, credits: 0.5, afterCancel: 3 },
  ]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Is there bread?", 3);
  await page.locator("textarea").first().fill("Tell me of it.");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.getByText("crumb3", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: /^Stop/ }).click();
  await expect(page.getByRole("button", { name: /^Stop/ })).toHaveCount(0);
  await openPanel(page);
  const line = page.locator("[data-spent-line]");
  await expect(line).toHaveText("This conversation: 1.75 Energy since the start", { timeout: 15_000 });
  await line.click();
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByText("How it is counted").click();
  await expect.poll(() => said(page.locator("details").getByRole("listitem"))).toEqual([["said by Anna: 1.75 Energy"]]);
});

test("each period counts its own days, and each split the calls of the period", async ({ page }) => {
  const { title } = await conversationOver(page, 45);
  await open(page, "/spending");
  // Each day has 0.31 Energy of the card assistant beside its reply, and a call of a model with no price.
  for (const [period, amount, bars] of [
    ["30 days", "474.30 Energy + 30 calls at an unknown price", 30],
    ["This month", "58.10 Energy + 10 calls at an unknown price", 10],
    ["Last month", "694.68 Energy + 28 calls at an unknown price", 28],
    // From the 25th of January: past a month, a bar is a week.
    ["Since the start", "1,048.95 Energy + 45 calls at an unknown price", 8],
    ["7 days", "30.17 Energy + 7 calls at an unknown price", 7],
  ] as const) {
    await choose(page, period);
    await expect(total(page)).toHaveText(amount);
    await expect(page.locator("[data-bar]")).toHaveCount(bars);
  }
  await expect(page.getByText("The 7 days before:")).toHaveText("The 7 days before: 79.17 Energy + 7 calls at an unknown price");

  await listSays(page, [["Qwen 3.8 Flash", "30.17 Energy", "14 calls"], ["unlisted-model", "price unknown", "7 calls · 14,000 tokens read · 560 written"]]);
  await expect(page.locator("[data-free]")).toContainText("Fake Free");
  await choose(page, "By character");
  await listSays(page, [
    ["Vane", "28.00 Energy + 7 calls at an unknown price", "14 calls"], ["New card", "2.17 Energy", "7 calls"], ["Serana deleted", "0 Energy", "7 calls"],
  ]);
  await choose(page, "By conversation");
  await listSays(page, [
    [title, "28.00 Energy + 7 calls at an unknown price", "Vane · 14 calls"], ["Long gone deleted", "0 Energy", "Serana · 7 calls"],
  ]);
  await choose(page, "By use");
  await listSays(page, [
    ["Replies", "28.00 Energy", "14 calls · and 7 calls to free models"], ["Card assistant", "2.17 Energy", "7 calls"],
    ["Write mine for me", "price unknown", "7 calls · 14,000 tokens read · 560 written"],
  ]);
});

test.describe("on a device in France", () => {
  test.use({ locale: "fr-FR", timezoneId: "Europe/Paris" });

  test("the file opens in its spreadsheet, at its own times, its amounts in Energy", async ({ page }) => {
    await page.clock.install({ time: "2026-03-10T14:04:00Z" });
    await speaks(page, "fr");
    const convo = await conversationWhereHostLists(page, SMALL);
    await scriptModel(page, "run", [bread]);
    await scriptModel(page, "stream", [{ pieces: ["Je m'assieds."], credits: 0.31, usage: { prompt: 900, completion: 8 } }]);
    await open(page, `/chat/${convo.id}`);
    await page.locator("textarea").first().fill("Du pain ?");
    await page.getByTitle("Envoyer", { exact: true }).click();
    await expect(page.locator("[data-message-id]")).toHaveCount(3);
    await page.getByTitle("Écrire ma réplique à ma place (modifiable avant envoi)").click();
    await expect(page.locator("textarea").first()).toHaveValue("Je m'assieds.");

    await open(page, "/spending");
    await expect(total(page)).toHaveText("0,67 Energy");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Exporter (CSV)" }).click();
    const file = (await readFile(await (await download).path())).toString("utf8");
    // What tells a spreadsheet that the file is in UTF-8.
    expect(file.startsWith("\ufeff")).toBe(true);
    const [header, ...rows] = file.slice(1).trimEnd().split("\r\n").map((row) => row.split(";"));
    const calls = rows.map((row) => Object.fromEntries(header.map((column, n) => [column, row[n]])));
    for (const { started_at } of calls) expect(started_at).toMatch(/^2026-03-10 15:\d\d:\d\d$/);
    expect(calls).toMatchObject([
      {
        purpose: "reply", outcome: "whole", conversation_title: "Du pain ?", card_name: "Vane", service_name: "Anna", model_id: "qwen3.8-flash", model_name: "Quill Small",
        tokens_in: "2000", tokens_out: "100", price_in: "150,0", price_out: "600,0", cost: "0,36", cost_source: "computed", currency: "energy",
      },
      { purpose: "pen", outcome: "whole", tokens_in: "900", tokens_out: "8", cost: "0,31", cost_source: "reported", currency: "energy" },
    ]);
  });
});

test("a clear of what came before a day says what goes, and leaves that day and those after", async ({ page }) => {
  await conversationOver(page, 5);
  await open(page, "/spending?per=30");
  await expect(total(page)).toHaveText("16.55 Energy + 5 calls at an unknown price");
  const sheet = page.getByRole("dialog");
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.locator("input[type=date]").fill("2026-03-09");
  await expect(sheet.getByRole("radio", { name: "Before" })).toBeChecked();
  await expect(sheet).toContainText("12 calls, from March 6 to March 8.");
  await sheet.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator("main").getByRole("status")).toContainText("History cleared: 12 calls.");
  await expect(total(page)).toHaveText("3.62 Energy + 2 calls at an unknown price");

  await page.reload();
  await expect(total(page)).toHaveText("3.62 Energy + 2 calls at an unknown price");
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet).toContainText("8 calls, from March 9 to March 10.");
});

test("a conversation deleted with its name kept stays in Spending under it, said deleted", async ({ page }) => {
  const { id, title } = await conversationOver(page, 1);
  await open(page, "/chat");
  const row = page.locator(`main a[href$="/chat/${id}"]`);
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await answer(page, true);
  await expect(row).toHaveCount(0);
  await open(page, "/spending?cut=conversation");
  await expect(page.locator(`[data-key="${id}"]`)).toHaveText(`${title} deleted1.00 Energy + 1 call at an unknown priceVane · 2 calls`);
});

test("a reply whose window closed is counted once, at what the host counted, in the window that reads it to its end", async ({ page }) => {
  const convo = await conversationWhereHostLists(page, SMALL);
  await scriptModel(page, "run", [{ ...bread, pieces: Array.from({ length: 40 }, (_, n) => `Word ${n + 1}. `), every: 700 }]);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Wait for me.");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.locator(".msg-body").last()).toContainText("Word 2.");

  const next = await closeWindow(page, { after: 61_000 });
  await expect(next.locator("[data-message-id]").last()).toContainText("Word 40.", { timeout: 20_000 });
  await open(next, "/spending?cut=use");
  const once = async () => {
    await expect(total(next)).toHaveText("0.36 Energy");
    await listSays(next, [["Replies", "0.36 Energy", "1 call"]]);
  };
  await once();
  // More than an hour later, when a line the first window had left under way would count as a reply stopped.
  await later(next, 61 * 60_000);
  await next.reload();
  await once();
});

test("a reply the host turned away before a word took nothing, and Spending says so", async ({ page }) => {
  const convo = await conversationWhereHostLists(page, SMALL);
  await scriptModel(page, "run", [{ pieces: [], fail: { code: "quota_exceeded", after: -1 } }]);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Is there bread?");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.getByText("You do not have enough Energy left for this reply.", { exact: false })).toBeVisible();

  await open(page, "/spending");
  await expect(total(page)).toHaveText("0 Energy");
  await listSays(page, [["Quill Small", "nothing", "1 call"]]);
});

test("a reply by a model the host lists with no price says so, with what it read and wrote, wherever its cost is said", async ({ page }) => {
  const convo = await conversationWhereHostLists(page, { modelName: SMALL.modelName, displayName: SMALL.displayName }, LARGE);
  await scriptModel(page, "run", [bread]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Is there bread?", 3);
  await openPanel(page);
  await expect(page.locator("[data-spent-line]")).toHaveText("This conversation: price unknown since the start");

  await open(page, "/spending");
  await expect(total(page)).toHaveText("price unknown");
  await expect(page.locator("[data-bars-legend]")).toContainText(": price unknown");
  await listSays(page, [["Quill Small", "price unknown", "1 call · 2,000 tokens read · 100 written"]]);
});

test("a card the assistant wrote says on her page what that took, once saved, and leads to her line", async ({ page }) => {
  await open(page, "/characters/new");
  await scriptModel(page, "stream", [{
    pieces: [JSON.stringify({ name: "Mira", tagline: "A thief of the docks", description: "She lives by the harbour.", greeting: "Looking for something?" })],
    credits: 0.52, usage: { prompt: 1_500, completion: 200 },
  }]);
  await page.getByPlaceholder(/^Describe the character you want/).fill("A thief of the docks.");
  await page.getByRole("button", { name: "Generate the card" }).click();
  await expect(page.getByLabel("First message")).toHaveValue("Looking for something?");
  await page.getByRole("button", { name: "Create card" }).click();

  const line = page.locator("[data-spent-line]");
  await expect.poll(() => said(line)).toEqual([["Spent with Mira since the start: 0.52 Energy"]]);
  await line.click();
  await expect(tookInAll(page)).toHaveText("0.52 Energy1 call");
  await expect(page.getByRole("heading", { name: "Mira" })).toBeVisible();
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`a total of seven figures in Energy is drawn whole on a phone, in ${locale}`, async ({ page }) => {
    const convo = await makeConversation(page);
    // With the calls of the day the fixture adds to it: 1,234,567.89 in all.
    await spent(page, { id: convo.id, title: "Harbour night", character: { id: convo.character_id, name: "Vane" } }, 1, [1_234_567.58]);
    await speaks(page, locale);
    const figures = new Intl.NumberFormat(locale, { minimumFractionDigits: 2 }).format(1_234_567.89);
    for (const [width, height] of [[390, 844], [320, 640]] as const) {
      for (const root of ["16px", "32px"]) {
        const where = `at ${width}px, root ${root}`;
        await page.setViewportSize({ width, height });
        await page.goto("about:blank");
        await open(page, "/spending?per=7");
        await page.evaluate(rootAt, root);
        await expect(total(page)).toContainText(figures);
        expect.soft(await wordPieces(page, "[data-total]", figures), where).toEqual([figures]);
        expect.soft(await misfits(page, "[data-total]", { words: true, syllables: true }), where).toEqual([]);
      }
    }
  });
}

test("a clear made in another window is read as this one comes back, and a split chosen then shows nothing from before it", async ({ page }) => {
  await conversationOver(page, 5);
  await open(page, "/spending?per=30");
  await expect(total(page)).toHaveText("16.55 Energy + 5 calls at an unknown price");

  const other = await openTab(page);
  const sheet = other.getByRole("dialog");
  await other.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.locator("input[type=date]").fill("2026-03-09");
  await expect(sheet).toContainText("12 calls, from March 6 to March 8.");
  await sheet.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(other.locator("main").getByRole("status")).toContainText("History cleared: 12 calls.");
  await other.close();

  await page.bringToFront();
  // A browser under test never leaves the front: what it says as a window comes back is said for it.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(total(page)).toHaveText("3.62 Energy + 2 calls at an unknown price");
  await choose(page, "By conversation");
  await page.getByRole("combobox", { name: "By model" }).selectOption({ label: "Qwen 3.8 Flash" });
  await expect(page.getByText(/^With \u2068Qwen 3.8 Flash\u2069: /)).toBeVisible();
  await expect(total(page)).toHaveText("3.62 Energy + 2 calls at an unknown price");
});

test("this window reads Spending again as it takes the focus back", async ({ page }) => {
  await conversationOver(page, 5);
  await open(page, "/spending?per=30");
  await expect(total(page)).toHaveText("16.55 Energy + 5 calls at an unknown price");
  const other = await openTab(page);
  const sheet = other.getByRole("dialog");
  await other.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet).toContainText("20 calls, from");
  await sheet.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(other.locator("main").getByRole("status")).toContainText("History cleared: 20 calls.");
  await other.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(total(page)).toHaveText("0 Energy");
});
