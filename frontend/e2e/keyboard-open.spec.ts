import { expect, test, type Locator, type Page } from "@playwright/test";
import { chat, makeConversation, settled, t } from "./fixtures";

/**
 * A phone's keyboard, which takes the lower half of the screen. No emulation opens one: the page asks to
 * get shorter with it (index.html), so what is tried here is the page at the height it leaves, 457 px on
 * the phone it was measured on, from the one it had.
 */
const TALL = { width: 423, height: 812 };
const OVER_THE_KEYBOARD = { width: 423, height: 457 };

test.skip(({ isMobile }) => !isMobile, "a computer's keyboard hides nothing");

const edges = async (one: Locator) => {
  const box = (await one.boundingBox())!;
  return { top: box.y, bottom: box.y + box.height };
};
/** Held for a moment, and not only passed through: what is asked for once the keyboard is up has come. */
async function staysOver(page: Page, field: Locator, bottom: () => Promise<number>, what: string) {
  await page.waitForTimeout(1_000);
  await expect(async () => {
    const { top, bottom: foot } = await edges(field);
    expect(top, `${what} is over the top`).toBeGreaterThanOrEqual(0);
    expect(foot, `${what} is under what covers it`).toBeLessThanOrEqual(await bottom() + 0.5);
  }).toPass({ timeout: 5_000 });
}

test("the page asks to get shorter when a phone's keyboard opens", async ({ page }) => {
  await page.goto("/");
  expect(await page.locator("meta[name=viewport]").getAttribute("content")).toContain("interactive-widget=resizes-content");
});

test("a conversation keeps its header, its last words and its box over the keyboard", async ({ page, request }) => {
  const convo = await makeConversation(request);
  for (const content of ["First.", "Second.", "Third.", "Fourth."]) await chat(request, { conversation_id: convo.id, mode: "send", content });
  await page.setViewportSize(TALL);
  await page.goto(`/#/chat/${convo.id}`);
  const last = page.locator("[data-message-id]").last();
  const [header, form, story] = [page.locator("header"), page.locator("[data-chat-input]"), page.locator("[data-story]")];
  await expect(last).toBeVisible();
  await settled(page, true);
  const open = async () => {
    await page.locator("textarea").first().tap();
    await page.setViewportSize(OVER_THE_KEYBOARD);
    await staysOver(page, form, async () => OVER_THE_KEYBOARD.height, "the box");
    expect((await edges(header)).top).toBe(0);
    expect((await edges(story)).bottom - (await edges(story)).top, "the story has no room left").toBeGreaterThan(150);
  };

  await open();
  expect((await edges(last)).bottom, "the last words went under the box").toBeLessThanOrEqual((await edges(form)).top + 0.5);

  // Reading further up, the place being read does not move.
  await page.setViewportSize(TALL);
  await page.locator("textarea").first().blur();
  await story.evaluate((el) => el.scrollTo(0, 200));
  await expect.poll(() => story.evaluate((el) => el.scrollTop)).toBe(200);
  await open();
  expect(await story.evaluate((el) => el.scrollTop), "the story moved under the person reading it").toBe(200);
});

test("the field touched at the foot of a form comes up over the keyboard and the bar above it", async ({ page }) => {
  await page.setViewportSize(TALL);
  await page.goto("/#/characters/new");
  await page.getByRole("button", { name: t("characters.form.advancedSettingsToggle"), exact: true }).click();
  const bar = page.getByRole("navigation");
  const field = page.getByLabel(t("characters.form.versionLabel"), { exact: true });
  await settled(page, true);
  // Right over the bar, where the keyboard will be.
  await field.evaluate((el) => {
    const main = document.querySelector("main")!;
    main.scrollTop += el.getBoundingClientRect().bottom - document.querySelector("nav")!.getBoundingClientRect().top + 60;
  });
  await field.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await field.tap();
  await page.setViewportSize(OVER_THE_KEYBOARD);
  await staysOver(page, field, async () => (await edges(bar)).top, "the field");
});
