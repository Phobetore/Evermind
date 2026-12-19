import { expect, test, type Page } from "@playwright/test";
import { answer, makeConversation, open, scriptModel } from "./fixtures";

/** What the calls of this edition cost, in Energy: said beside the conversation they were for, reply after
 *  reply, and kept once it is deleted, under no name when that is asked for. */

/** 0.303354 Energy, for these counts at the price the stand-in host lists. */
const counted = { pieces: ["Fresh ", "bread."], firstAfter: 300, usage: { prompt: 2_091, completion: 83 } };

const opener = (page: Page) => page.getByRole("button", { name: "Conversation memory and settings" });
const closer = (page: Page) => page.getByRole("button", { name: "Close panel" });

async function openPanel(page: Page) {
  await expect(opener(page).or(closer(page)).first()).toBeVisible();
  if (await opener(page).isVisible()) await opener(page).click();
  await expect(closer(page)).toBeVisible();
}

async function send(page: Page, words: string, messages: number) {
  // On a phone the panel stands over the box.
  if (test.info().project.name === "phone" && await closer(page).isVisible()) await closer(page).click();
  await page.locator("textarea").first().fill(words);
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.locator("[data-message-id]")).toHaveCount(messages);
  await expect(page.getByTitle("Stop generation")).toHaveCount(0);
}

test("a conversation says what it has cost, reply after reply, and deleted without its name it has cost the same", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [counted, counted]);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  const said = page.locator("[data-spent-line]");
  await expect(said).toHaveCount(0);
  await send(page, "Is there bread?", 3);
  await openPanel(page);
  await expect(said).toContainText(/\b0\.30\sEnergy/);
  await send(page, "And cake?", 5);
  await openPanel(page);
  await expect(said).toContainText(/\b0\.61\sEnergy/);

  await open(page, "/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").locator("label", { hasText: "Do not keep its name there" }).click();
  await answer(page, true);
  await expect(row).toHaveCount(0);
  await open(page, "/spending?cut=conversation");
  await expect(page.locator("[data-total]")).toContainText(/\b0\.61\sEnergy/);
  await expect(page.locator("[data-cut-list]")).toContainText("Deleted conversation");
  await expect(page.locator("[data-cut-list]")).not.toContainText("Is there bread?");
  expect(errors).toEqual([]);
});
