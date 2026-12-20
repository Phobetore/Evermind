import { expect, test, type Locator, type Page } from "@playwright/test";
import { answer, makeConversation, open, openTab, scriptModel } from "./fixtures";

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

test("a panel left open follows a reply reloaded then stopped, and what another window adds", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "The panel stands over the box there, and is closed to write.");
  const convo = await makeConversation(page);
  const long = { pieces: Array.from({ length: 60 }, (_, n) => `Word ${n + 1}. `), firstAfter: 200, every: 150, usage: counted.usage };
  await scriptModel(page, "run", [counted, long, counted, counted, counted]);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  const said = page.locator("[data-spent-line]");
  const amountIn = async (words: Locator) => Number((await words.innerText()).match(/([\d.]+)\sEnergy/)?.[1] ?? 0);
  /** Waits for the panel to say more than `before`: what a window just opened on Spending says. */
  const moved = async (before: number) => {
    await expect.poll(() => amountIn(said), { timeout: 20_000 }).toBeGreaterThan(before);
    const other = await openTab(page);
    await open(other, "/spending?per=all");
    await expect(other.locator("[data-total]")).toBeVisible();
    const amount = await amountIn(said);
    expect(await amountIn(other.locator("[data-total]"))).toBe(amount);
    await other.close();
    return amount;
  };
  await send(page, "One.", 3);
  const one = await moved(0);

  await page.locator("textarea").first().fill("Two.");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.locator(".msg-body").last()).toContainText("Word 2.");
  await page.reload();
  await openPanel(page);
  await expect.poll(() => amountIn(said)).toBe(one);
  await page.getByTitle("Stop generation").click();
  await expect(page.getByTitle("Stop generation")).toHaveCount(0);
  // Nothing more is done here: that end could not say what it cost, and the line is read again.
  const stopped = await moved(one);
  await send(page, "Three.", 7);
  const three = await moved(stopped);
  expect(three - stopped).toBeCloseTo(one, 1);

  const tab = await openTab(page);
  await expect(tab.locator("[data-message-id]")).toHaveCount(7);
  await send(tab, "From another window.", 9);
  await tab.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("[data-message-id]")).toHaveCount(9);
  await send(page, "Five.", 11);
  expect(await moved(three + one + 0.1) - three).toBeCloseTo(2 * one, 1);
});
