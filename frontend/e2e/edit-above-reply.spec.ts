import { expect, test, type Page } from "@playwright/test";
import { chat, conversation, conversationWithReply, inLocale, misfits, replyEnds, rootAt, stopTurn, t } from "./fixtures";

/** A message of the person's changed, with the reply under it written to the old text: the page
 *  says so once, and offers to redo the reply, the old one kept beside it. */

const toastOf = (page: Page) => page.locator("[data-chat-toast]");

/** Its text changed, or saved as it was, from the message's own editor. */
async function rewrite(page: Page, id: string, text: string, locale = "en") {
  const message = page.locator(`[data-message-id="${id}"]`);
  await message.getByTitle(t("chat.message.editTitle", {}, locale)).click();
  const editor = message.locator("textarea");
  await editor.fill(text);
  await message.getByRole("button", { name: t("common.save", {}, locale) }).click();
  await expect(editor).toHaveCount(0);
}

test("a message changed above the last reply offers to redo it, and only then", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  await chat(request, { conversation_id: convo.id, mode: "send", content: "And then?" });
  const [first, , last, reply] = (await conversation(request, convo.id)).messages.slice(-4);
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator(`[data-message-id="${reply.id}"]`)).toBeVisible();

  // A message further up, and the last one saved as it was: nothing to say.
  await rewrite(page, first.id, "Tell me everything.");
  await rewrite(page, last.id, last.content);
  // The line, were it said, comes with the new words on screen. Looked for once they are, and not
  // waited on: it goes by itself after a few seconds.
  await expect(page.locator(`[data-message-id="${first.id}"]`)).toContainText("Tell me everything.");
  expect(await toastOf(page).count()).toBe(0);

  await rewrite(page, last.id, "And then, at the door?");
  await expect(toastOf(page)).toContainText(t("chat.message.editedAbove"));
  const redo = toastOf(page).getByRole("button", { name: t("chat.message.redoReply") });
  const over = replyEnds(page, convo.id);
  await redo.click();
  await over;

  const now = (await conversation(request, convo.id)).messages.at(-1);
  expect(now.id).toBe(reply.id);
  expect(now.variants).toHaveLength(2);
  expect(now.variants[0]).toBe(reply.content);
  expect(now.active_index).toBe(1);
});

test("nothing is said while a reply is being written", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { slowly: true });
  const [last, reply] = (await conversation(request, convo.id)).messages.slice(-2);
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator(`[data-message-id="${reply.id}"]`).getByTitle(t("chat.message.regenerateTitle")).click();
  // The reply's own buttons go while another version is written.
  await expect(page.locator(`[data-message-id="${reply.id}"]`).getByTitle(t("chat.message.continueTitle"))).toHaveCount(0);

  await rewrite(page, last.id, "Something else.");

  // The line, were it said, comes with the new words on screen. Looked for once they are, and not
  // waited on: it goes by itself after a few seconds.
  await expect(page.locator(`[data-message-id="${last.id}"]`)).toContainText("Something else.");
  expect(await toastOf(page).count()).toBe(0);
  await stopTurn(request, convo.id);
});

test("nothing is said when no reply follows the message changed", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { failing: true });
  // Two messages whose replies failed: the person's, one after the other, under a reply.
  await chat(request, { conversation_id: convo.id, mode: "send", content: "And then?" });
  await chat(request, { conversation_id: convo.id, mode: "send", content: "Hello?" });
  const [answered, first, second] = (await conversation(request, convo.id)).messages.slice(-3);
  expect([answered.role, first.role, second.role]).toEqual(["assistant", "user", "user"]);
  await page.goto(`/#/chat/${convo.id}`);

  // Followed by another of the person's, then by none.
  await rewrite(page, first.id, "And then, at the door?");
  await expect(page.locator(`[data-message-id="${first.id}"]`)).toContainText("And then, at the door?");
  expect(await toastOf(page).count()).toBe(0);
  await rewrite(page, second.id, "Are you there?");
  await expect(page.locator(`[data-message-id="${second.id}"]`)).toContainText("Are you there?");
  expect(await toastOf(page).count()).toBe(0);
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the line and its button fit a narrow phone at the largest text, in ${locale}`, async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript(rootAt, "32px");
    await inLocale(page, locale);
    const convo = await conversationWithReply(request);
    const [last] = (await conversation(request, convo.id)).messages.slice(-2);
    await page.goto(`/#/chat/${convo.id}`);

    await rewrite(page, last.id, "Something else.", locale);

    await expect(toastOf(page)).toContainText(t("chat.message.editedAbove", {}, locale));
    await expect(toastOf(page).getByRole("button", { name: t("chat.message.redoReply", {}, locale) })).toBeInViewport();
    expect(await misfits(page, "[data-chat-toast]")).toEqual([]);
  });
}
