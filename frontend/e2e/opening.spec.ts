import { expect, test } from "@playwright/test";
import { API } from "../playwright.config";
import { conversation, inLocale, makeCharacter, misfits, t } from "./fixtures";

/** The opening shown on a card's page when a conversation is started is the one it starts on; the
 *  others stay beside it, a touch of an arrow away. */

const made: string[] = [];
test.afterEach(async ({ request }) => {
  for (const id of made.splice(0)) await request.delete(`${API}/api/characters/${id}`);
});

const OPENINGS = {
  // A blank one between: the page and the server count the card's ranks, not the ones shown.
  alternate_greetings: ["  ", "The lamp was still warm.", "Rain ran down the glass."],
};

test("a conversation started on the second of three openings starts on it, the others beside it", { tag: "@desktop" }, async ({ page, request }) => {
  const card = await makeCharacter(request, OPENINGS);
  made.push(card.id);
  await page.goto(`/#/characters/${card.id}`);
  await page.getByRole("button", { name: t("characters.detail.nextGreeting") }).click();
  await expect(page.getByText(t("characters.detail.greetingOf", { index: 2, count: 3 }))).toBeVisible();
  await expect(page.getByText("The lamp was still warm.")).toBeVisible();

  await page.getByRole("button", { name: t("characters.detail.startConversationButton") }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(t("cards.startChatModal.openingShown", { index: 2, count: 3 }));
  await dialog.getByRole("button", { name: t("cards.startChatModal.enterButton") }).click();
  await page.waitForURL(/#\/chat\//);
  const id = page.url().split("/chat/")[1];

  const [first] = (await conversation(request, id)).messages;
  expect(first.active_index).toBe(1);
  const opening = page.locator(`[data-message-id="${first.id}"]`);
  await expect(opening).toContainText("The lamp was still warm.");
  await expect(opening).toContainText("2/3");
  await opening.getByRole("button", { name: t("chat.message.prevVariantAriaLabel") }).click();
  await expect(opening).toContainText("The door was already open.");
  await expect(opening).toContainText("1/3");
  const next = opening.getByRole("button", { name: t("chat.message.nextVariantAriaLabel") });
  await next.click();
  await next.click();
  await expect(opening).toContainText("Rain ran down the glass.");
  await expect(opening).toContainText("3/3");
});

test("a conversation started from the home page starts on the first opening, and says which of several", async ({ page, request }) => {
  const card = await makeCharacter(request, OPENINGS);
  made.push(card.id);
  // What the home page opens: the card's page with its start window already up.
  await page.goto(`/#/characters/${card.id}?start=1`);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(t("cards.startChatModal.openingShown", { index: 1, count: 3 }));
  await dialog.getByRole("button", { name: t("cards.startChatModal.enterButton") }).click();
  await page.waitForURL(/#\/chat\//);
  const [first] = (await conversation(request, page.url().split("/chat/")[1])).messages;
  expect([first.active_index, first.content]).toEqual([0, "The door was already open."]);
});

test("a card with one opening says nothing of which", async ({ page, request }) => {
  const card = await makeCharacter(request);
  made.push(card.id);
  await page.goto(`/#/characters/${card.id}?start=1`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: t("cards.startChatModal.enterButton") })).toBeEnabled();
  await expect(dialog).not.toContainText(t("cards.startChatModal.openingShown", { index: 1, count: 1 }));
});

test("the start window says which opening in every language, and it and the arrows of the openings hold on a small phone with large text", async ({ page, request }) => {
  const card = await makeCharacter(request, OPENINGS);
  made.push(card.id);
  for (const locale of ["en", "fr", "de", "es"]) {
    await inLocale(page, locale);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/characters/${card.id}?start=1`);
    // A hash alone loads no page: loaded again, in the language just chosen, at its own root.
    await page.reload();
    const dialog = page.getByRole("dialog");
    const said = dialog.getByText(t("cards.startChatModal.openingShown", { index: 1, count: 3 }, locale));
    await expect(said, locale).toBeVisible();
    expect(await misfits(page, "dialog"), locale).toEqual([]);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.documentElement.style.setProperty("font-size", "32px"));
    await said.scrollIntoViewIfNeeded();
    await expect(said, locale).toBeInViewport();
    expect(await misfits(page, "dialog"), locale).toEqual([]);
    // And the arrows of the openings on the page under it.
    expect(await misfits(page, "main"), locale).toEqual([]);
  }
});
