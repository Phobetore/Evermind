import { expect, test } from "@playwright/test";
import { conversationWith, makeConversation, open, seed } from "./fixtures";

/** The list of conversations, searched. This edition does not search the messages: its field finds
 *  titles and characters' names, and says so. */

test("the list's field finds titles and names, and says it searches nothing else", async ({ page }) => {
  const named = await makeConversation(page, { name: "Wilhelmina" });
  const titled = await conversationWith(page, ["The lantern is lit.", "Nobody answers."], { name: "Other" });
  await seed(page, ({ data }, id) => data.conversations.update(id, { title: "Harbour night" }), titled.id);
  await open(page, "/chat");
  const field = page.getByRole("searchbox", { name: "Search titles and characters…" });
  const rows = page.locator('main a[href*="#/chat/"]');

  await field.fill("wilhelmina");
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute("href", `#/chat/${named.id}`);

  await field.fill("HARBOUR");
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute("href", `#/chat/${titled.id}`);

  // Words of a message alone: not searched here, and not said to be in no conversation.
  await field.fill("lantern");
  await expect(page.getByRole("status").filter({ hasText: "No title or character holds these words." })).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(page.getByText("Searching the messages…")).toHaveCount(0);
  await expect(page.getByText("No conversation holds these words.")).toHaveCount(0);
});
