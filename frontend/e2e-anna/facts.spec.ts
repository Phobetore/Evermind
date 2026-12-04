import { expect, test, type Page } from "@playwright/test";
import { makeConversation, open, seed } from "./fixtures";

/** The facts in the panel of an edition that keeps nothing forgotten: a fact is corrected where it
 *  stands, and one forgotten goes, with no way back offered and no list of the forgotten. */

async function openPanel(page: Page) {
  const opener = page.getByRole("button", { name: "Conversation memory and settings" });
  const close = page.getByRole("button", { name: "Close panel" });
  await expect(opener.or(close).first()).toBeVisible();
  if (await opener.isVisible()) await opener.click();
  await expect(close).toBeVisible();
}

test("a fact is corrected in place, and one forgotten goes with no undo and no list of the forgotten", async ({ page }) => {
  const convo = await makeConversation(page);
  await seed(page, async ({ data }, id) => {
    await data.memories.create(id, { content: "She keeps the key." });
    await data.memories.create(id, { content: "The ferry runs on Tuesdays." });
  }, convo.id);
  await open(page, `/chat/${convo.id}`);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  await openPanel(page);

  await page.getByRole("button", { name: "She keeps the key.", exact: true }).click();
  await page.getByRole("textbox", { name: "The fact, as it should read", exact: true }).fill("She lost the key.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "She lost the key.", exact: true })).toBeVisible();
  await expect(page.getByText("This fact is yours now: the memory will no longer change it.", { exact: true })).toBeVisible();

  const ferry = page.getByRole("button", { name: "The ferry runs on Tuesdays.", exact: true });
  await page.locator("[data-fact]").filter({ has: ferry }).getByRole("button", { name: "Forget this fact" }).click();
  await expect(ferry).toBeHidden();
  await expect(page.getByText("Fact forgotten.", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  await expect(page.locator("aside details")).toHaveCount(0);
  await page.reload();
  await openPanel(page);
  await expect(page.getByRole("button", { name: "She lost the key.", exact: true })).toBeVisible();
  await expect(ferry).toHaveCount(0);
});
