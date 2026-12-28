import { expect, test, type Page } from "@playwright/test";
import { later, open, scriptModel, seed, stored, storedUnder } from "./fixtures";

/** The card assistant writing a card from the host's model, field after field, in sight; a page
 *  reloaded in the middle keeps the fields that were complete, and says why the rest is missing. An
 *  answer that breaks in the middle keeps what follows the break, and says it; the lorebook entry
 *  the person is typing is neither written again nor lost. */

const CARD = {
  name: "Mira", tagline: "A thief of the docks", description: "She lives by the harbour, and steals from it.",
  personality: "Quick, wary.", scenario: "A night market.", greeting: "Looking for something?",
  alternate_greetings: ["You again."], example_dialogues: "<START>\n{{user}}: Hi.\n{{char}}: Hm.",
  tags: ["thief"], lore_entries: [{ keys: ["Docks"], content: "Where the ships come in." }],
};

/** The card as a model breaks it: the dialogue of its other opening in straight quotes left as they
 *  are, the second before a comma, which no reading takes as text. */
const BROKEN = JSON.stringify(CARD).replace('"You again."', '"*She leans in.* "Closer", she whispers."');

/** An answer as a model writes it, twelve characters at a time, `every` ms apart. */
function written(every: number, text: string) {
  return { pieces: Array.from({ length: Math.ceil(text.length / 12) }, (_, i) => text.slice(i * 12, (i + 1) * 12)), every };
}

const brief = (page: Page) => page.getByPlaceholder(/^Describe the character you want/);
const stop = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });
const nameField = (page: Page) => page.getByLabel("Name", { exact: true });
const taglineField = (page: Page) => page.getByLabel("Tagline");
/** An entry of the lorebook, by its content. */
const entry = (page: Page, text: string | RegExp) => page.locator("textarea").filter({ hasText: text });
const done = (page: Page) => page.getByRole("list", { name: "Fields written" }).getByRole("listitem").filter({ hasText: /done$/ });

async function ask(page: Page, every: number, text = JSON.stringify(CARD)) {
  await scriptModel(page, "stream", [written(every, text)]);
  await open(page, "/characters/new");
  await generate(page);
}

async function generate(page: Page) {
  await brief(page).fill("A thief of the docks.");
  await page.getByRole("button", { name: "Generate the card" }).click();
}

test("a card is written in sight, and fills the form", async ({ page }) => {
  await ask(page, 150);

  await expect(stop(page)).toBeVisible();
  await expect(done(page).first(), "a field done before the end").toBeVisible();
  await expect(stop(page)).toHaveCount(0, { timeout: 20_000 });
  await expect(nameField(page)).toHaveValue("Mira");
  await expect(taglineField(page)).toHaveValue("A thief of the docks");
  await expect(page.getByLabel("First message")).toHaveValue("Looking for something?");
  await expect(brief(page)).toBeEnabled();
});

test("a reload while the card is written keeps what was complete, and says why the rest is not there", async ({ page }) => {
  await ask(page, 700);
  await expect(done(page).filter({ hasText: "Tagline" })).toBeVisible({ timeout: 20_000 });
  // Kept by the page as it beats: what the next page finds is what the card's root holds.
  await expect.poll(async () => {
    const [root] = await storedUnder(page, "t/assist/");
    return root ? ((await stored<{ text: string }>(page, root))?.text ?? "") : "";
  }, { timeout: 20_000 }).toContain('"description"');

  // Once the page that wrote it has been gone longer than a living page is ever silent.
  await later(page, 61_000);
  await page.reload();
  await expect(page.getByText(
    "The window that was writing this card was closed or reloaded before it was done: the fields that were complete are kept.",
  )).toBeVisible({ timeout: 20_000 });
  await expect(stop(page)).toHaveCount(0);
  await expect(nameField(page)).toHaveValue("Mira");
  await expect(taglineField(page)).toHaveValue("A thief of the docks");
  await expect(page.getByLabel("First message")).toHaveValue("");
});

test("a card whose answer breaks in the middle keeps what follows the break, and says a part could not be read", async ({ page }) => {
  await ask(page, 40, BROKEN);

  await expect(page.getByRole("status").filter({
    hasText: "Part of what the AI wrote could not be read. Missing: Alternate openings. Press Generate again to write only what is missing.",
  })).toBeVisible({ timeout: 20_000 });
  await expect(nameField(page)).toHaveValue("Mira");
  await expect(page.getByLabel("First message")).toHaveValue("Looking for something?");
  await expect(page.getByRole("button", { name: "Remove thief" })).toBeVisible();
  await expect(entry(page, "Where the ships come in.")).toBeVisible();
  await expect(page.locator("textarea").filter({ hasText: "She leans in" }), "an opening cut at a quote is no opening").toHaveCount(0);
});

test("an answer in words is quoted as it was written, and says to put the idea another way: there is no other AI to ask", async ({ page }) => {
  const words = "I would rather not write this one.\n\n**What** about <b>her rival</b>, the harbour master?";
  await ask(page, 40, words);

  await expect(page.getByRole("alert")).toHaveText(
    "The AI answered with a message instead of writing the card. This is often a refusal, sometimes just a question. Here is what it wrote:",
    { timeout: 20_000 });
  expect(await page.locator("blockquote").evaluate((el) => (el as HTMLElement).innerText)).toBe(words);
  await expect(page.getByText("Put your idea another way, then press Generate again.", { exact: true })).toBeVisible();
  await expect(page.getByText(/Still missing/)).toHaveCount(0);
});

test("entries typed before the card is asked for, or while it is written, are neither written again nor lost", async ({ page }) => {
  await open(page, "/characters/new");
  await scriptModel(page, "stream", [written(120, JSON.stringify({ ...CARD, lore_entries: [
    { keys: ["the toll bridge", "elise"], content: "Its keeper, again." },
    { keys: ["Mill", "the miller"], content: "It grinds, again." },
    { keys: ["the forge", "FORGE"], content: "Its fire, again." },
    ...CARD.lore_entries,
  ] }))]);
  const typed = page.locator("[data-lore-draft]");
  const type = async (keyword: string, content: string) => {
    await typed.locator("input").fill(keyword);
    await typed.locator("textarea").fill(content);
  };
  const add = async () => {
    await page.getByRole("button", { name: "Add entry" }).click();
    await expect(typed.locator("textarea")).toHaveValue("");
  };
  await type("Élise", "Élise keeps the toll bridge.");
  await generate(page);
  await expect(stop(page)).toBeVisible();
  await add();
  await type("mill", "The mill grinds at night.");
  await add();
  await type("forge", "The forge is cold.");
  await expect(stop(page), "still being written").toBeVisible();

  await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
  await expect(entry(page, "Where the ships come in.")).toBeVisible();
  await expect(entry(page, /, again\.$/)).toHaveCount(0);
  await expect(typed.locator("textarea")).toHaveValue("The forge is cold.");

  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page).toHaveURL(/#\/characters\/(?!new$)[^/]+$/);
  const id = page.url().split("/").pop()!;
  const card = await seed(page, ({ data }, id) => data.characters.get(id), id);
  expect(card.lore_entries.map(({ keys, content }) => [keys, content])).toEqual([
    [["Élise"], "Élise keeps the toll bridge."],
    [["mill"], "The mill grinds at night."],
    [["Docks"], "Where the ships come in."],
    [["forge"], "The forge is cold."],
  ]);
});
