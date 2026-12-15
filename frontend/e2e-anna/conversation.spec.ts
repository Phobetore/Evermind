import { expect, test, type Page } from "@playwright/test";
import { STORE } from "./keys";
import { answer, changeStore, conversationWith, makeCard, makeConversation, open, seed } from "./fixtures";

/** A conversation kept by the edition: what is done to it is there after a reload. */

const message = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);

test("a conversation opens on the greeting, with the persona's name in it", async ({ page }) => {
  await seed(page, ({ data }) => data.personas.create({ name: "Owen", description: "", is_default: true }));
  const card = await makeCard(page, { name: "Greeter", greeting: "Welcome, {{user}}." });
  await open(page, `/characters/${card.id}`);
  await page.getByRole("button", { name: "Start a conversation" }).click();
  await page.getByRole("button", { name: "Enter the story" }).click();

  await expect(page).toHaveURL(/#\/chat\/[^/]+$/);
  await expect(page.locator("[data-message-id]").first()).toContainText("Welcome, Owen.");
  await page.reload();
  await expect(page.locator("[data-message-id]").first()).toContainText("Welcome, Owen.");
});

test("the panel says the persona a conversation is played as, and offers no choice of another, which this edition would not take", async ({ page }) => {
  await seed(page, async ({ data }) => {
    await data.personas.create({ name: "Owen", description: "", is_default: true });
    await data.personas.create({ name: "Mara", description: "", is_default: false });
  });
  const convo = await makeConversation(page, { scenario: "{{user}} waits for the ferry." });
  await open(page, `/chat/${convo.id}`);
  const opener = page.getByRole("button", { name: "Conversation memory and settings" });
  const close = page.getByRole("button", { name: "Close panel" });
  await expect(opener.or(close).first()).toBeVisible();
  if (await opener.isVisible()) await opener.click();

  const panel = page.locator("aside:has(textarea)");
  await expect(panel.getByText("You are playing as Owen", { exact: true })).toBeVisible();
  await expect(panel.getByText("Owen waits for the ferry.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("combobox")).toHaveCount(0);
});

test("a message edited, a branch taken, a message deleted with what follows: each is there after a reload", async ({ page }) => {
  const convo = await conversationWith(page, ["Tell me.", "Nothing to tell.", "Then leave.", "As you wish."]);
  const [, question, reply, last, end] = convo.messages;
  await open(page, `/chat/${convo.id}`);

  await message(page, reply.id).getByTitle("Edit").click();
  await message(page, reply.id).locator("textarea").fill("Everything, in time.");
  await message(page, reply.id).getByRole("button", { name: "Save" }).click();
  await expect(message(page, reply.id).locator("textarea")).toHaveCount(0);
  await page.reload();
  await expect(message(page, reply.id)).toContainText("Everything, in time.");

  await message(page, last.id).getByTitle("Delete from here").click();
  await answer(page, true);
  await expect(message(page, last.id)).toHaveCount(0);
  await expect(message(page, end.id)).toHaveCount(0);
  await page.reload();
  await expect(message(page, reply.id)).toContainText("Everything, in time.");
  await expect(page.locator("[data-message-id]")).toHaveCount(3);

  await message(page, question.id).getByTitle("Branch the story from here").click();
  await answer(page, true);
  await expect(page).not.toHaveURL(new RegExp(convo.id));
  const branch = page.url().slice(page.url().lastIndexOf("/") + 1);
  await expect(page.locator("[data-message-id]")).toHaveCount(2);
  await page.reload();
  await expect(page.locator("[data-message-id]").last()).toContainText("Tell me.");
  await expect(page.locator("[data-message-id]")).toHaveCount(2);

  await open(page, "/chat");
  await expect(page.locator(`main a[href$="/chat/${branch}"]`)).toBeVisible();
  await expect(page.locator(`main a[href$="/chat/${convo.id}"]`)).toBeVisible();
});

test("deleting a conversation asks about it alone: this edition counts none of its facts, and says nothing of them", async ({ page }) => {
  const convo = await conversationWith(page, ["Tell me.", "Nothing to tell."]);
  await open(page, "/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  await row.getByRole("button", { name: "Delete", exact: true }).click();

  const box = page.getByRole("alertdialog");
  await expect(box).toHaveAccessibleName(/^Delete the conversation /);
  await expect(box).toHaveAccessibleDescription("");
  await expect(box).not.toContainText(/memory|facts/);
  await answer(page, false);
  await expect(row).toBeVisible();
});

test("a draft typed is back after a reload", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("I was about to say");
  // Kept with the device's other values once the typing pauses: what Anna keeps, not the page.
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key) ?? "", STORE)).toContain("I was about to say");

  await page.reload();
  await expect(page.locator("textarea").first()).toHaveValue("I was about to say");
});

test("a message sent gets its reply, written in the story and there after a reload", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Are you there?");
  await page.getByRole("button", { name: "Send", exact: true }).click();

  // The stand-in of the host's models answers "Hello." to anything.
  await expect(page.locator("[data-message-id]").last()).toContainText("Hello.");
  await expect(page.locator("textarea").first()).toHaveValue("");
  await page.reload();
  await expect(page.locator("[data-message-id]")).toHaveCount(3);
  await expect(page.locator("[data-message-id]").nth(1)).toContainText("Are you there?");
  await expect(page.locator("[data-message-id]").last()).toContainText("Hello.");
});

test("a reply that only thought says to try again, and nothing of a page of AIs the edition does not have", async ({ page }) => {
  const convo = await makeConversation(page);
  await seed(page, async ({ story }, id) => {
    const message = {
      id: crypto.randomUUID().replace(/-/g, ""), role: "user", variants: ["What now?"], active_index: 0,
      meta: { unanswered: { kind: "model_only_thought", message: "Only thought." } },
      created_at: new Date().toISOString().slice(0, 19),
    };
    await story.append(id, message as never, message.id);
  }, convo.id);

  await open(page, `/chat/${convo.id}`);
  await expect(page.getByRole("alert")).toHaveText(
    "The model spent its whole answer thinking and wrote nothing. Try again: Evermind now knows it thinks first and leaves it room. If it happens again, use an AI that does not think as long.",
  );
});

test("a story with a page that cannot be read still opens, and says so", async ({ page }) => {
  // Long enough to fill pages: a story spills its oldest messages out of its root past 150 KB.
  const long = (n: number) => `${n} `.padEnd(40_000, "x");
  const convo = await conversationWith(page, [long(1), long(2), long(3), long(4), long(5), "The last word."]);
  await changeStore(page, (entries) => {
    const pages = [...entries.keys()].filter((key) => key.startsWith(`m/${convo.id}/`));
    expect(pages.length, "the story has pages").toBeGreaterThan(0);
    entries.delete(pages[0]);
  });

  await open(page, `/chat/${convo.id}`);
  await expect(page.getByText("Part of this could not be read. The rest is intact.")).toBeVisible();
  await expect(page.getByText("The last word.")).toBeVisible();
});
