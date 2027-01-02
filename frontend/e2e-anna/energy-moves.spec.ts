import { expect, test, type Page } from "@playwright/test";
import { t } from "../e2e/fixtures";
import { conversationWith, listing, open } from "./fixtures";

/** What the page says an action takes moves with what it is said of: the words typed for the pen, the host's list once it
 *  comes. */

const line = (page: Page) => page.locator("[data-energy-line]");
const figure = async (page: Page, name: string) => Number((await line(page).innerText()).match(new RegExp(`${name} ([\\d.,]+)`))![1].replace(",", ""));
const question = (page: Page) => page.getByRole("alertdialog", { name: /^Use about/ });
const calls = (page: Page, kind: "runs" | "streams" | "completions") => page.evaluate((kind) => {
  const { store } = window.evermindFake!;
  store.pull();
  return store.model[kind].length;
}, kind);
const STORY = ["Where is the key?", "Under the mat."];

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
