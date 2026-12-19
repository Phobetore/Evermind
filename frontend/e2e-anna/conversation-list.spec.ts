import { expect, test, type Page } from "@playwright/test";
import { conversationWith, makeConversation, open, seed } from "./fixtures";

/** The list of conversations, searched: its titles and its characters' names at once, its messages
 *  from the store once the typing pauses, a conversation found by a message opened at that message. */

const field = (page: Page) => page.getByRole("searchbox", { name: "Titles, characters, messages…" });
const rows = (page: Page) => page.locator('main a[href*="#/chat/"]');
const said = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });

test("the list's field finds titles and names, which open a conversation at its end", async ({ page }) => {
  const named = await makeConversation(page, { name: "Wilhelmina" });
  const titled = await conversationWith(page, ["The lantern is lit.", "Nobody answers."], { name: "Other" });
  await seed(page, ({ data }, id) => data.conversations.update(id, { title: "Harbour night" }), titled.id);
  await open(page, "/chat");

  await field(page).fill("wilhelmina");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toHaveAttribute("href", `#/chat/${named.id}`);

  await field(page).fill("HARBOUR");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toHaveAttribute("href", `#/chat/${titled.id}`);
  await expect(rows(page).locator("mark")).toHaveCount(0);

  // One character is asked of the titles alone.
  await field(page).fill("§");
  await expect(said(page, "No title or character holds these words.")).toBeVisible();
});

test("a word of a message finds its conversation, in bold in the words around it, and opens it at the message", async ({ page }) => {
  await makeConversation(page, { name: "Elsewhere" });
  const convo = await conversationWith(page, ["*Éloïse lifts the lantern high.*\n\nNobody answers.", "The door stays shut."], { name: "Other" });
  await open(page, "/chat");

  await field(page).fill("eloise lifts");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toHaveAttribute("href", `#/chat/${convo.id}?at=1&q=eloise+lifts`);
  await expect(rows(page)).toContainText("Éloïse lifts the lantern high. Nobody answers.");
  await expect(rows(page).locator("mark")).toHaveText("Éloïse lifts");

  await rows(page).getByText("the lantern high.").click();
  const found = page.locator(`[data-message-id="${convo.messages[1].id}"]`);
  await expect(found).toBeInViewport();
  await expect(found).toHaveAttribute("data-found");

  await open(page, "/chat");
  await field(page).fill("nowhere at all");
  await expect(said(page, "No conversation holds these words.")).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});

test("a message far up a long story is found, and opened on screen", async ({ page }) => {
  // Long enough for the store to keep its beginning in pages of its own.
  const lines = Array.from({ length: 60 }, (_, i) => `${i === 2 ? "The word was moonstone." : `Line ${i}.`} ${"The waves come and go. ".repeat(180)}`);
  const convo = await conversationWith(page, lines);
  await open(page, "/chat");
  await field(page).fill("moonstone");
  await rows(page).locator("mark").click();
  const found = page.locator(`[data-message-id="${convo.messages[3].id}"]`);
  await expect(found).toBeInViewport();
  await expect(found).toHaveAttribute("data-found");
});
