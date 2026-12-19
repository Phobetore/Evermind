import { expect, test } from "@playwright/test";
import { answer, makeCard, makeConversation, open, picture, seed, storedKeys } from "./fixtures";

/** Cards kept by the edition itself: their portraits, their place in the list, and what goes
 *  with them. */

test("a card made with a portrait is there after a reload, small in the list and whole on its page", async ({ page }) => {
  await open(page, "/characters/new");
  await page.getByLabel("Name", { exact: true }).fill("Portrayed");
  await page.locator('input[type="file"]').setInputFiles({
    name: "face.png", mimeType: "image/png", buffer: await picture(page, 900, 1200),
  });
  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page).toHaveURL(/#\/characters\/(?!new$)[^/]+$/);
  const id = page.url().slice(page.url().lastIndexOf("/") + 1);

  await page.reload();
  await open(page, "/");
  const tile = page.locator(`a[href$="/characters/${id}"]`).locator("img");
  await expect(tile).toBeVisible();
  const small = await tile.evaluate((img: HTMLImageElement) => ({ src: img.currentSrc, height: img.naturalHeight }));
  expect(small.src).toMatch(/^data:image\//);
  expect(small.src.length, "the list draws the thumbnail").toBeLessThanOrEqual(12_000);
  expect(small.height).toBeLessThanOrEqual(160);

  await open(page, `/characters/${id}`);
  const portrait = page.getByRole("img", { name: "Portrayed" }).first();
  await expect(portrait).toBeVisible();
  // The portrait as it was kept: 768 px on its longest side.
  await expect.poll(() => portrait.evaluate((img: HTMLImageElement) => img.naturalHeight)).toBe(768);
  expect(await portrait.evaluate((img: HTMLImageElement) => img.currentSrc)).toMatch(/^data:image\//);
});

test("the starter library installs a card with its portrait", async ({ page }) => {
  await open(page, "/");
  await page.getByTitle("Starter library").click();
  const library = page.getByRole("dialog");
  const first = library.getByRole("button", { name: "Install" }).first();
  await first.click();
  await expect(library.getByText("Installed")).toBeVisible({ timeout: 20_000 });
  await library.getByRole("button", { name: /close/i }).first().click();

  const tile = page.locator("a.card-tile").first();
  await expect(tile.locator("img")).toBeVisible();
  expect(await tile.locator("img").evaluate((img: HTMLImageElement) => img.currentSrc)).toMatch(/^data:image\//);
  expect(await tile.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
});

test("deleting asks in a dialog of the interface", async ({ page }) => {
  const card = await makeCard(page, { name: "Kept" });
  // The browser's own box would answer itself here and delete: it must never be asked.
  page.on("dialog", (dialog) => {
    throw new Error(`The browser was asked: ${dialog.message()}`);
  });
  await open(page, `/characters/${card.id}/edit`);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  // The edition counts the card's conversations too: with none, the card is asked about alone.
  await expect(page.getByRole("alertdialog")).toContainText(/Delete ".Kept."\?/);
  await answer(page, false);

  await page.reload();
  await open(page, "/");
  await expect(page.locator(`a.card-tile[href$="/characters/${card.id}"]`)).toBeVisible();
});

test("a card deleted takes its conversations off the list at once", async ({ page }) => {
  const convo = await makeConversation(page, { name: "Leaving" });
  const other = await makeConversation(page, { name: "Staying" });
  await open(page, "/chat");
  await expect(page.locator(`main a[href$="/chat/${convo.id}"]`)).toBeVisible();

  await open(page, `/characters/${convo.character_id}/edit`);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await answer(page, true);
  await expect(page).toHaveURL(/#\/$/);

  await open(page, "/chat");
  await expect(page.locator(`main a[href$="/chat/${other.id}"]`)).toBeVisible();
  await expect(page.locator(`main a[href$="/chat/${convo.id}"]`)).toHaveCount(0);
  // The list leaves out a dead card's conversations on its own: their stories must be gone too. The
  // page that deleted the card takes them away; left before that, the next day's sweep would.
  await expect.poll(async () => (await storedKeys(page)).filter((key) => key.startsWith(`c/${convo.id}`))).toEqual([]);
  expect(await storedKeys(page)).toContain(`c/${other.id}`);
  // And what the store says, not only what the page remembers.
  await page.reload();
  await expect(page.locator(`main a[href$="/chat/${other.id}"]`)).toBeVisible();
  await expect(page.locator(`main a[href$="/chat/${convo.id}"]`)).toHaveCount(0);
  expect(await seed(page, ({ data }) => data.conversations.list().then((all) => all.map((c) => c.id))))
    .toEqual([other.id]);
});
