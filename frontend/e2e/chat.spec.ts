import { expect, test, type Locator } from "@playwright/test";
import { API } from "../playwright.config";
import { conversationWithReply, makeConversation, replyEnds, stopTurn } from "./fixtures";

/** That the path works at all, on every project. What it does when things go wrong
 *  is in the specs that playwright.config.ts runs on the phone. */
test("sending a message shows the reply arriving", async ({ page, request }) => {
  // Slowly, so that the sign of it is still there however long this machine
  // takes to look.
  const convo = await conversationWithReply(request, { slowly: true });
  await page.goto(`/#/chat/${convo.id}`);

  await page.locator("textarea").first().fill("And then?");
  await page.locator('button[title="Send"]').click();

  await expect(page.getByText("And then?")).toBeVisible();
  // Something has to say the character is answering, or a slow model looks
  // like a broken one.
  await expect(page.getByTitle("Stop generation")).toBeVisible();

  // And then the words. The looking is done, so stopped here rather than left
  // writing into the tests that come next.
  await expect(page.locator(".stream-caret")).toBeVisible();
  await stopTurn(request, convo.id);
});

test("a reply that ends while the story is scrolled up leaves it where it is being read", async ({ page, request, isMobile }) => {
  const opening = Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of a long opening.`).join("\n\n");
  const convo = await makeConversation(request, { greeting: opening });
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "SLOWLY MOCK_SAYS_back" } });
  await page.goto(`/#/chat/${convo.id}`);
  const story = page.locator("[data-story]");
  await page.locator("textarea").first().fill("Go on.");
  const send = page.getByTitle("Send", { exact: true });
  const ends = replyEnds(page, convo.id);
  await (isMobile ? send.tap() : send.click());
  await expect(page.getByTitle("Stop generation")).toBeVisible();

  // Back up to the opening, told at once, or the next word would take the story down again.
  await story.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });

  const reply = page.locator("[data-message-id]").last();
  await ends;
  await expect(reply).toContainText("endback");
  await expect(reply.getByTitle("Regenerate")).toBeFocused();
  expect(await story.evaluate((el) => el.scrollTop), "taken down to the reply from what was being read").toBe(0);
});

test("a new conversation is named after its first message, as the server names it", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await page.goto(`/#/chat/${convo.id}`);

  await page.locator("textarea").first().fill("*smiles* hello");
  await page.locator('button[title="Send"]').click();

  const title = page.getByTitle("Rename conversation", { exact: true });
  await expect(title).toHaveText("hello");
  await stopTurn(request, convo.id);
});

test("a renamed conversation shows the title as it was stored, in the chat and in the list", async ({ page, request }) => {
  const convo = await makeConversation(request);
  // What the page shows, whitespace and all: a tab would read as a space once collapsed.
  const shown = (where: Locator) => where.evaluate((el) => el.textContent);

  await page.goto(`/#/chat/${convo.id}`);
  const header = page.getByTitle("Rename conversation", { exact: true });
  await header.click();
  await page.locator("h1 + input").fill("Evening\tat the inn");
  await page.keyboard.press("Enter");
  await expect.poll(() => shown(header)).toBe("Evening at the inn");

  await page.goto("/#/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  await row.getByRole("button", { name: "Rename" }).click();
  await row.locator("input").fill("Morning\tby the sea");
  await row.locator("input").press("Enter");
  await expect.poll(async () => (await shown(row))?.includes("Morning by the sea")).toBe(true);
  expect(await shown(row)).not.toContain("\t");
});
