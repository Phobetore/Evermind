import { expect, test, type Page } from "@playwright/test";
import { t } from "../e2e/fixtures";
import { conversationWith, listing, open, scriptModel, send } from "./fixtures";

/** What a model has just read takes a tenth to be read again, for some minutes: what the page says is then less, and is
 *  another once those minutes are past, before anything can be asked for on it. */

const MINUTE = 60_000;
const line = (page: Page) => page.locator("[data-energy-line]");
const sendButton = (page: Page) => page.getByTitle("Send", { exact: true });
const figure = async (page: Page) => Number((await line(page).innerText()).match(/reply ([\d.]+)/)?.[1] ?? NaN);
const runs = (page: Page) => page.evaluate(() => {
  const { store } = window.evermindFake!;
  store.pull();
  return store.model.runs.length;
});

/** A conversation whose card is long enough for its beginning to be read again, one reply after it was opened: what a reply was
 *  said to take before, and after. */
async function replied(page: Page): Promise<{ before: number; after: number }> {
  await listing(page, {});
  const convo = await conversationWith(page, ["Where is the key?", "Under the mat."], { description: `A baker. ${"She keeps the oven lit through the night. ".repeat(200)}` });
  await scriptModel(page, "run", [1, 2, 3].map((n) => ({ pieces: [`The door gives way, ${n}.`], usage: { prompt: 3_060, completion: 110 }, credits: "priced" as const })));
  await page.clock.install();
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText(/reply \d/);
  const before = await figure(page);
  await send(page, "And the door?", 5);
  await expect.poll(() => figure(page)).toBeLessThan(before - 0.08);
  return { before, after: await figure(page) };
}

test("a reply takes less just after another, and as much as ever once the minutes are past, said with no gesture and nothing seen of it", async ({ page }) => {
  const { after } = await replied(page);
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    new MutationObserver(() => seen.push(document.querySelector("[data-energy-line]")!.textContent!)).observe(document.querySelector("[data-energy-line]")!, { childList: true, characterData: true, subtree: true });
  });
  await page.clock.runFor(3 * MINUTE);
  expect(await figure(page)).toBe(after);
  await expect(sendButton(page)).toBeDisabled();
  await page.locator("textarea").first().fill("And then?");
  await expect(sendButton(page)).toBeEnabled();
  await page.clock.runFor(MINUTE);
  await expect.poll(() => figure(page)).toBeGreaterThan(after + 0.08);
  await expect(sendButton(page)).toBeEnabled();
  await expect(page.locator("textarea").first()).toHaveValue("And then?");
  // The new figure took the place of the old one, and the line never said that it was being worked out.
  expect((await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).filter((said) => !/reply \d/.test(said))).toEqual([]);
});

test("nothing leaves on a figure that is no longer so, as a phone that slept wakes: the page works it out again first", async ({ page }) => {
  const { after } = await replied(page);
  await page.locator("textarea").first().fill("And then?");
  // Its timers stood still with it.
  await page.evaluate((ms) => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + ms;
  }, 12 * MINUTE);
  await sendButton(page).click();
  await expect.poll(() => figure(page)).toBeGreaterThan(after + 0.08);
  expect(await runs(page)).toBe(1);
  await expect(page.locator("textarea").first()).toHaveValue("And then?");
  await sendButton(page).click();
  await expect(page.locator("[data-message-id]")).toHaveCount(7);
  expect(await runs(page)).toBe(2);
});

test("the last reply written again says less than a new one, as its model has just read the whole of it", async ({ page }) => {
  await replied(page);
  const title = await page.locator("[data-message-id]").last().getByTitle(new RegExp(`^${t("chat.message.regenerateTitle")} · `)).getAttribute("title");
  const on = await page.locator("[data-message-id]").last().getByTitle(new RegExp(`^${t("chat.message.continueTitle")} · `)).getAttribute("title");
  const amount = (said: string | null) => Number(said!.match(/([\d.]+)\u00a0Energy/)![1]);
  expect(amount(on)).toBe(await figure(page));
  expect(amount(title)).toBeLessThanOrEqual(amount(on));
});
