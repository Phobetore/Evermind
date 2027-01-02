import { expect, test, type Page } from "@playwright/test";
import { t } from "../e2e/fixtures";
import { answer, conversationWith, listing, open, scriptModel, send } from "./fixtures";

/** What a model has just read takes a tenth to be read again, for some minutes: what the page says is then less, and is
 *  another once those minutes are past: a press goes by what it takes then. */

const MINUTE = 60_000;
const line = (page: Page) => page.locator("[data-energy-line]");
const sendButton = (page: Page) => page.getByTitle("Send", { exact: true });
const figure = async (page: Page) => Number((await line(page).innerText()).match(/reply ([\d.]+)/)?.[1] ?? NaN);
const runs = (page: Page) => page.evaluate(() => {
  const { store } = window.evermindFake!;
  store.pull();
  return store.model.runs.length;
});

const question = (page: Page) => page.getByRole("alertdialog", { name: /^Use about [\d,.]+\s?Energy\?$/ });
/** How much it says. */
const asks = async (page: Page) => Number((await question(page).innerText()).match(/about ([\d.]+)/)![1]);
/** The phone wakes after twelve minutes: its timers stood still with it. */
const wakes = (page: Page) => page.evaluate((ms) => {
  const now = Date.now.bind(Date);
  Date.now = () => now() + ms;
}, 12 * MINUTE);
type Held = { letGo: () => void };
/** Holds what works out what an action takes, until it is let go. */
const held = async (page: Page): Promise<() => Promise<void>> => {
  await page.evaluate(() => {
    const { host } = window.evermindFake!;
    const gate = new Promise<void>((resolve) => ((window as unknown as Held).letGo = () => {
      host.beforeCall = null;
      resolve();
    }));
    host.beforeCall = (call, key) => (call === "list" && key.startsWith("hm/") ? gate : undefined);
  });
  return () => page.evaluate(() => (window as unknown as Held).letGo());
};

/** A conversation whose card is long enough for its beginning to be read again, one reply after it was opened: what a reply was
 *  said to take before, and after. `prices`: of a model that takes more, whose first reply is asked about. */
async function replied(page: Page, prices?: { read: number; written: number }): Promise<{ before: number; after: number }> {
  await listing(page, prices);
  const convo = await conversationWith(page, ["Where is the key?", "Under the mat."], { description: `A baker. ${"She keeps the oven lit through the night. ".repeat(200)}` });
  await scriptModel(page, "run", [1, 2, 3].map((n) => ({ pieces: [`The door gives way, ${n}.`], usage: { prompt: 3_060, completion: 110 }, credits: "priced" as const })));
  await page.clock.install();
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText(/reply \d/);
  const before = await figure(page);
  if (prices) {
    await page.locator("textarea").first().fill("And the door?");
    await sendButton(page).click();
    await answer(page, true);
    await expect(page.locator("[data-message-id]")).toHaveCount(5);
  } else await send(page, "And the door?", 5);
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

test("a press made on a figure that is no longer so, as a phone that slept wakes, waits for what it takes now, which is said first", async ({ page }) => {
  const { after } = await replied(page);
  await page.locator("textarea").first().fill("And then?");
  await held(page);
  await wakes(page);
  await sendButton(page).click();
  await expect(line(page)).toHaveText(t("anna.cost.counting"));
  await page.waitForTimeout(300);
  expect(await runs(page)).toBe(1);
  await expect(page.locator("textarea").first()).toHaveValue("And then?");
  await page.evaluate(() => {
    Object.assign(window, { said: new Promise<string>((resolve) => {
      const watch = new MutationObserver(() => {
        const now = document.querySelector("[data-energy-line]")!.textContent!;
        if (/reply \d/.test(now)) resolve(now);
      });
      watch.observe(document.querySelector("[data-energy-line]")!.parentElement!, { childList: true, characterData: true, subtree: true });
    }) });
    (window as unknown as Held).letGo();
  });
  const said = await page.evaluate(() => (window as unknown as { said: Promise<string> }).said);
  expect(Number(said.match(/reply ([\d.]+)/)![1])).toBeGreaterThan(after + 0.08);
  await expect(page.locator("[data-message-id]")).toHaveCount(7);
  expect(await runs(page)).toBe(2);
});

test("a press on a figure of before, for what takes over 20 Energy now, asks first", async ({ page }) => {
  const { after } = await replied(page, { read: 7_000, written: 1_000 });
  expect(after).toBeLessThan(20);
  await page.locator("textarea").first().fill("And then?");
  await wakes(page);
  await sendButton(page).click();
  await expect(question(page)).toBeVisible();
  expect(await asks(page)).toBeGreaterThan(20);
  await answer(page, false);
  await expect(page.locator("textarea").first()).toHaveValue("And then?");
  expect(await runs(page)).toBe(1);
});

test("a question answered once it would take more than it said is asked again, with what it takes now", async ({ page }) => {
  await replied(page, { read: 30_000, written: 1_000 });
  await page.locator("textarea").first().fill("And then?");
  await sendButton(page).click();
  await expect(question(page)).toBeVisible();
  const first = await asks(page);
  await page.clock.runFor(5 * MINUTE);
  await expect.poll(() => figure(page)).toBeGreaterThan(first + 20);
  // Pressed twice in a row: the second press is no yes to a question that nobody has read.
  await question(page).getByRole("button").last().dblclick();
  await expect.poll(async () => ((await question(page).isVisible()) ? asks(page) : 0)).toBeGreaterThan(first + 20);
  expect(await runs(page)).toBe(1);
  await answer(page, true);
  await expect.poll(() => runs(page)).toBe(2);
});

test("between a yes and what it takes by then, the message stays as it was sent, and what is typed is never lost", async ({ page }) => {
  await replied(page, { read: 30_000, written: 1_000 });
  const box = page.locator("textarea").first();
  await box.fill("And then?");
  await sendButton(page).click();
  await expect(question(page)).toBeVisible();
  await expect(box).not.toBeEditable();
  const letGo = await held(page);
  await page.clock.runFor(4 * MINUTE);
  await expect(line(page)).toHaveText(t("anna.cost.counting"));
  await page.waitForTimeout(600);
  await question(page).getByRole("button").last().click();
  await expect(question(page)).toHaveCount(0);
  await expect(sendButton(page).locator(".animate-spin")).toBeVisible();
  await expect(box).not.toBeEditable();
  expect(await runs(page)).toBe(1);
  await letGo();
  await expect(question(page)).toBeVisible();
  await answer(page, false);
  await expect(box).toBeEditable();
  await box.pressSequentially(" Tell me all of it.");
  await expect(box).toHaveValue("And then? Tell me all of it.");
  expect(await runs(page)).toBe(1);
});

test("the last reply written again is asked about by what it takes, and not by what a new one would", async ({ page }) => {
  await listing(page, { read: 10_000, written: 100 });
  const convo = await conversationWith(page, ["Where is the key?", "Under the mat."], { description: `A baker. ${"She keeps the oven lit through the night. ".repeat(200)}` });
  const long = Array.from({ length: 900 }, (_, n) => `Door ${n} gives way.`).join(" ");
  await scriptModel(page, "run", [{ pieces: [long], usage: { prompt: 3_060, completion: 4_500 }, credits: "priced" }, { pieces: ["It holds."] }]);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText(/reply \d/);
  await page.locator("textarea").first().fill("And the door?");
  await sendButton(page).click();
  await answer(page, true);
  await expect(page.locator("[data-message-id]")).toHaveCount(5);
  // A new one reads the long reply it follows.
  await expect.poll(() => figure(page)).toBeGreaterThan(40);
  await page.locator("[data-message-id]").last().getByTitle(/^Regenerate/).click();
  await expect.poll(() => runs(page)).toBe(2);
  expect(await page.getByRole("alertdialog").count()).toBe(0);
});

test.describe("a card", () => {
  const cost = (page: Page) => page.locator("[data-cost]");
  const costs = async (page: Page) => Number((await cost(page).innerText()).match(/([\d.]+)/)?.[1] ?? NaN);
  const generate = (page: Page) => page.getByRole("button", { name: "Generate the card", exact: true });
  const streams = (page: Page) => page.evaluate(() => {
    const { store } = window.evermindFake!;
    store.pull();
    return store.model.streams.length;
  });
  const FIELDS = {
    name: "Mira", tagline: "A thief", description: "She lives by the harbour.", personality: "Quick.", scenario: "A market.", greeting: "Looking?",
    alternate_greetings: [], example_dialogues: "", tags: [], lore_entries: [],
  };

  /** A card written once, at what a model that has just read the most of the next one takes: what it was said to take before, and
   *  after. */
  async function written(page: Page, read: number): Promise<{ before: number; after: number }> {
    await listing(page, { read, written: 100 });
    await scriptModel(page, "stream", [1, 2].map(() => ({ pieces: [JSON.stringify(FIELDS)], usage: { prompt: 6_000, completion: 900 }, credits: "priced" as const })));
    await page.clock.install();
    await open(page, "/characters/new");
    await page.getByPlaceholder(/^Describe the character you want/).fill("A thief of the docks, wary of everyone. ".repeat(400));
    await page.waitForTimeout(700);
    const before = await costs(page);
    await generate(page).click();
    if (before > 20) await answer(page, true);
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Mira");
    await expect.poll(() => costs(page)).toBeLessThan(before * 0.6);
    // Of the form as it is once its fields are filled.
    await page.waitForTimeout(1_000);
    return { before, after: await costs(page) };
  }

  test("takes less just after another, and as much as ever once the minutes are past, said with no gesture", async ({ page }) => {
    const { before, after } = await written(page, 57.47);
    await page.clock.runFor(3 * MINUTE);
    expect(await costs(page)).toBe(after);
    await page.clock.runFor(MINUTE);
    await expect.poll(() => costs(page)).toBeGreaterThan(before * 0.9);
  });

  test("pressed on a figure of before, as a phone that slept wakes, is asked about by what it takes now", async ({ page }) => {
    const { before, after } = await written(page, 5_000);
    expect(before).toBeGreaterThan(20);
    expect(after).toBeLessThan(20);
    await wakes(page);
    await generate(page).click();
    await expect(question(page)).toBeVisible();
    expect(await asks(page)).toBeGreaterThan(20);
    await answer(page, false);
    expect(await streams(page)).toBe(1);
  });

  for (const known of [true, false]) {
    test(`is asked about again where the question was read for longer than its figure was so${known ? "" : ", worked out as it was pressed"}`, async ({ page }) => {
      const { after } = await written(page, 30_000);
      expect(after).toBeGreaterThan(20);
      // Pressed before the page knows what the form of now takes.
      if (!known) await page.getByPlaceholder(/^Describe the character you want/).press("End");
      if (!known) await page.getByPlaceholder(/^Describe the character you want/).pressSequentially("A");
      await generate(page).click();
      await expect(question(page)).toBeVisible();
      const first = await asks(page);
      // What it takes now is in its place before its minutes end, under the question.
      await page.clock.runFor(3.5 * MINUTE);
      for (let n = 0; n < 40 && (await costs(page)) < first * 1.5; n++) await page.clock.runFor(1_000);
      await page.clock.runFor(30_000);
      await page.waitForTimeout(600);
      await question(page).getByRole("button").last().click();
      await expect.poll(async () => ((await question(page).isVisible()) ? asks(page) : 0)).toBeGreaterThan(first * 1.5);
      expect(await streams(page)).toBe(1);
      await answer(page, true);
      await expect.poll(() => streams(page)).toBe(2);
    });
  }
});

test("the last reply written again says less than a new one, as its model has just read the whole of it", async ({ page }) => {
  await replied(page);
  const title = await page.locator("[data-message-id]").last().getByTitle(new RegExp(`^${t("chat.message.regenerateTitle")} · `)).getAttribute("title");
  const on = await page.locator("[data-message-id]").last().getByTitle(new RegExp(`^${t("chat.message.continueTitle")} · `)).getAttribute("title");
  const amount = (said: string | null) => Number(said!.match(/([\d.]+)\u00a0Energy/)![1]);
  expect(amount(on)).toBe(await figure(page));
  expect(amount(title)).toBeLessThanOrEqual(amount(on));
});
