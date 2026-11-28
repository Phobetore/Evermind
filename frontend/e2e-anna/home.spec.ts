import { expect, test, type Page } from "@playwright/test";
import { makeCard, open } from "./fixtures";

/** The home page of the edition: its grid of cards, read from the store, and its search, made in
 *  the page over the names and taglines at once and over the descriptions after. */

const tileOf = (page: Page, id: string) => page.locator(`main a.card-tile[href$="/characters/${id}"]`);
const searchOf = (page: Page) => page.getByPlaceholder("Search by name, mood…");

test("the grid shows each card with its name, its text and its tags", async ({ page }) => {
  const tagged = await makeCard(page, { name: "Lamplighter", tagline: "Keeps the lamp lit", tags: ["quiet", "night"] });
  const untold = await makeCard(page, {
    name: "Untold", tagline: "", description: '# Untold\n<img src="face.png">\nWalks the harbour at dawn.',
  });
  await open(page, "/");

  const tile = tileOf(page, tagged.id);
  await expect(tile.getByRole("heading", { name: "Lamplighter" })).toBeVisible();
  await expect(tile.locator(".card-text")).toHaveText("Keeps the lamp lit");
  await expect(tile.locator(".card-tags > span")).toHaveText(["quiet", "night"]);
  // With no tagline, the description says what the card is about, from its first real words.
  await expect(tileOf(page, untold.id).locator(".card-text")).toHaveText("Walks the harbour at dawn.");

  await tile.click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${tagged.id}$`));
});

test("the search finds a card by its name, its tagline or a word of its description, and the tabs sort them", async ({ page }) => {
  const sung = await makeCard(page, { name: "Éloïse", tagline: "Sings at 100% of her voice", kind: "scenario" });
  const hidden = await makeCard(page, { name: "Mira", tagline: "Nothing to see", description: "She walks the brumelune shore." });
  await open(page, "/");
  await expect(tileOf(page, sung.id)).toBeVisible();
  await expect(tileOf(page, hidden.id)).toBeVisible();

  await searchOf(page).fill("ÉLOÏSE");
  await expect(tileOf(page, hidden.id)).toHaveCount(0);
  await expect(tileOf(page, sung.id)).toBeVisible();

  await searchOf(page).fill("100%");
  await expect(tileOf(page, hidden.id)).toHaveCount(0);
  await expect(tileOf(page, sung.id)).toBeVisible();

  // Found in the description alone: searched for after the names, in the store.
  await searchOf(page).fill("brumelune");
  await expect(tileOf(page, hidden.id)).toBeVisible();
  await expect(tileOf(page, sung.id)).toHaveCount(0);
  await expect(page.getByText("The descriptions could not be searched", { exact: false })).toHaveCount(0);

  await searchOf(page).fill("");
  await page.getByRole("button", { name: "Scenarios", exact: true }).click();
  await expect(tileOf(page, sung.id)).toBeVisible();
  await expect(tileOf(page, hidden.id)).toHaveCount(0);
  await page.getByRole("button", { name: "Characters", exact: true }).click();
  await expect(tileOf(page, hidden.id)).toBeVisible();
  await expect(tileOf(page, sung.id)).toHaveCount(0);
});
