import { expect, test, type Page } from "@playwright/test";
import { misfits, t } from "../e2e/fixtures";
import { changeStore, conversationWith, listing, open, openPanel, speaks } from "./fixtures";

/** What the page says an action takes moves with what it is said of: the words typed for the pen, the host's list once it
 *  comes, a memory started again. */

const line = (page: Page) => page.locator("[data-energy-line]");
const figure = async (page: Page, name: string) => Number((await line(page).innerText()).match(new RegExp(`${name} ([\\d.,]+)`))![1].replace(",", ""));
const question = (page: Page) => page.getByRole("alertdialog", { name: /^Use about/ });
const calls = (page: Page, kind: "runs" | "streams" | "completions") => page.evaluate((kind) => {
  const { store } = window.evermindFake!;
  store.pull();
  return store.model[kind].length;
}, kind);
const STORY = ["Where is the key?", "Under the mat."];

/** Leaves the automatic memory of a conversation stopped after three failures, and all of its story read. */
const stop = (page: Page, id: string) => changeStore(page, (entries) => {
  const root = entries.get(`f/${id}`)!;
  root.value = {
    ...(root.value as object), position: 2, misses: 3,
    failed: { pass: { error: "Stopped.", kind: "memory_paused", operation: "pass" }, last: "pass" },
  };
});

test("the pen is said to take what is typed with it, at each key, and is asked about first once that is over 20 Energy", async ({ page }) => {
  await listing(page, { read: 5_000, written: 10_000 });
  const convo = await conversationWith(page, STORY);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText(/quill \d/);
  const alone = await figure(page, "quill");
  const box = page.locator("textarea").first();
  await box.fill("I take the lamp");
  expect(await figure(page, "quill")).toBeGreaterThan(alone);
  await box.fill("");
  expect(await figure(page, "quill")).toBe(alone);
  await box.fill("A long evening at the harbour. ".repeat(600));
  expect(await figure(page, "quill")).toBeGreaterThan(20);
  await page.getByTitle(t("chat.input.ghostwriteTitle"), { exact: true }).click();
  await expect(question(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);
  expect(await calls(page, "streams")).toBe(0);
});

test("a list of prices that comes once the line is there changes the line, and what leaves is asked about at its price", async ({ page }) => {
  await listing(page, { read: 60_000, written: 120_000, left: 983 });
  const convo = await conversationWith(page, STORY);
  await page.addInitScript(() => {
    Object.defineProperty(window, "evermindFake", {
      configurable: true,
      set(fake: NonNullable<Window["evermindFake"]>) {
        fake.host.beforeCall = (call) => (call === "catalog" ? new Promise<void>((given) => setTimeout(given, 4_000)) : undefined);
        Object.defineProperty(window, "evermindFake", { configurable: true, writable: true, value: fake });
      },
    });
  });
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText(/reply 0\.\d/);
  await expect(line(page)).not.toContainText(/reply 0\.\d/, { timeout: 6_000 });
  await expect(line(page)).toContainText(/reply \d/);
  expect(await figure(page, "reply")).toBeGreaterThan(20);
  await page.locator("textarea").first().fill("And the door?");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(question(page)).toBeVisible();
  expect(await calls(page, "runs")).toBe(0);
});

test("a memory that stopped, with nothing left for it to read, goes on again at the press that is asked for, which says so", async ({ page }) => {
  const convo = await conversationWith(page, STORY);
  await stop(page, convo.id);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  const panel = page.locator("aside:has(textarea)");
  await expect(panel).toContainText("The automatic memory stopped after three failures in a row");
  await panel.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(panel).toContainText("The automatic memory is on again. There was nothing new to read.");
  await expect(panel).not.toContainText("The automatic memory stopped");
  await expect(page.getByRole("img", { name: "This conversation's memory could not be updated" })).toHaveCount(0);
  expect(await calls(page, "completions")).toBe(0);
  await page.reload();
  await openPanel(page);
  await expect(line(page)).toContainText(/reply \d/);
  await expect(panel).not.toContainText("The automatic memory stopped");
});

/** The area a finger is given around an icon, wider than the icon's own button, which is drawn whole. */
const FINGER = / wide in [12]\d$/;

for (const locale of ["en", "fr", "de", "es"]) {
  test(`what the press says of a memory that goes on again is read whole on a phone, in ${locale}`, async ({ page, hasTouch }) => {
    test.skip(!hasTouch, "a phone's widths");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await speaks(page, locale);
    const say = (key: string) => t(key, undefined, locale);
    const convo = await conversationWith(page, STORY);
    await stop(page, convo.id);
    await open(page, `/chat/${convo.id}`);
    await page.getByRole("button", { name: say("chat.header.memorySettingsAriaLabel") }).click();
    const panel = page.locator("aside:has(textarea)");
    await panel.getByRole("button", { name: say("memoryMark.retry"), exact: true }).click();
    const note = panel.getByText(say("anna.memory.restarted"));
    await expect(note).toBeVisible();
    for (const [width, root] of [[390, "16px"], [320, "16px"], [320, "32px"]] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate((size) => (document.documentElement.style.fontSize = size), root);
      // The page sets the height of its boxes again once the text has its new size.
      await expect.poll(async () => (await misfits(page, "aside:has(textarea) div:has(> p.text-moss)", { words: true })).filter((one) => !FINGER.test(one)), `at ${width}px, a root of ${root}`).toEqual([]);
    }
  });
}
