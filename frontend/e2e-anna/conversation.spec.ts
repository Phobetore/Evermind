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
