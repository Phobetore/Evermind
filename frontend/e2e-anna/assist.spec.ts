import { expect, test, type Page } from "@playwright/test";
import { later, open, scriptModel, stored, storedUnder } from "./fixtures";

/** The card assistant writing a card from the host's model, field after field, in sight; a page
 *  reloaded in the middle keeps the fields that were complete, and says why the rest is missing. */

const CARD = {
  name: "Mira", tagline: "A thief of the docks", description: "She lives by the harbour, and steals from it.",
  personality: "Quick, wary.", scenario: "A night market.", greeting: "Looking for something?",
  alternate_greetings: ["You again."], example_dialogues: "<START>\n{{user}}: Hi.\n{{char}}: Hm.",
  tags: ["thief"], lore_entries: [{ keys: ["Docks"], content: "Where the ships come in." }],
};

/** The card as a model writes it, twelve characters at a time, `every` ms apart. */
function written(every: number) {
  const text = JSON.stringify(CARD);
  return { pieces: Array.from({ length: Math.ceil(text.length / 12) }, (_, i) => text.slice(i * 12, (i + 1) * 12)), every };
}

const brief = (page: Page) => page.getByPlaceholder(/^Describe the character you want/);
const stop = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });
const nameField = (page: Page) => page.getByLabel("Name", { exact: true });
const taglineField = (page: Page) => page.getByLabel("Tagline");
const done = (page: Page) => page.getByRole("list", { name: "Fields written" }).getByRole("listitem").filter({ hasText: /done$/ });

async function ask(page: Page, every: number) {
  await scriptModel(page, "stream", [written(every)]);
  await open(page, "/characters/new");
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
