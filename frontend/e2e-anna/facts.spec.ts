import { expect, test, type Page } from "@playwright/test";
import { conversationWith, makeConversation, open, seed } from "./fixtures";
import { MODEL } from "./keys";

/** The facts in the panel, as the server's edition shows them: a fact is corrected where it
 *  stands, one forgotten comes back by Undo or from the list of the forgotten, one the memory
 *  corrected says what it said before and is put back to it, and those sent with the last reply
 *  are marked. On the desktop, and at a phone's 390 px. */

test.beforeEach(async ({ page }, info) => {
  if (info.project.name === "phone") await page.setViewportSize({ width: 390, height: 844 });
});

async function openPanel(page: Page) {
  const opener = page.getByRole("button", { name: "Conversation memory and settings" });
  const close = page.getByRole("button", { name: "Close panel" });
  await expect(opener.or(close).first()).toBeVisible();
  if (await opener.isVisible()) await opener.click();
  await expect(close).toBeVisible();
}

/** What the stand-in of the host's models answers next, read when the page next opens. */
async function answers(page: Page, scripts: { run?: unknown[]; complete?: unknown[] }) {
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [MODEL, JSON.stringify(scripts)]);
}

const memoryAnswer = (value: unknown) => ({ pieces: [JSON.stringify(value)] });
const fact = (page: Page, content: string) => page.getByRole("button", { name: content, exact: true });
const rowOf = (page: Page, content: string) => page.locator("[data-fact]").filter({ has: fact(page, content) });

test("a fact is corrected in place, and one forgotten comes back by Undo or from the list of the forgotten", async ({ page }) => {
  const convo = await makeConversation(page);
  await seed(page, async ({ data }, id) => {
    await data.memories.create(id, { content: "She keeps the key." });
    await data.memories.create(id, { content: "The ferry runs on Tuesdays." });
  }, convo.id);
  await open(page, `/chat/${convo.id}`);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  await openPanel(page);
  // This edition has no search of meaning: the facts that are not pinned go the newest first.
  await expect(page.getByText(/the others once their message is older than the last messages it reads, the newest first/)).toBeVisible();

  await fact(page, "She keeps the key.").click();
  await page.getByRole("textbox", { name: "The fact, as it should read", exact: true }).fill("She lost the key.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(fact(page, "She lost the key.")).toBeVisible();
  await expect(page.getByText("This fact is yours now: the memory will no longer change it.", { exact: true })).toBeVisible();

  const ferry = fact(page, "The ferry runs on Tuesdays.");
  await rowOf(page, "The ferry runs on Tuesdays.").getByRole("button", { name: "Forget this fact" }).click();
  await expect(ferry).toBeHidden();
  await expect(page.locator("[data-fact-forgotten]")).toHaveText(/Fact forgotten\./);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(ferry).toBeVisible();

  await rowOf(page, "The ferry runs on Tuesdays.").getByRole("button", { name: "Forget this fact" }).click();
  await expect(ferry).toBeHidden();
  await page.reload();
  await openPanel(page);
  await expect(fact(page, "She lost the key.")).toBeVisible();
  await expect(ferry).toHaveCount(0);
  await page.getByText("Forgotten (1)", { exact: true }).click();
  const forgotten = page.locator("aside details li").filter({ hasText: "The ferry runs on Tuesdays." });
  await forgotten.getByRole("button", { name: "Put back", exact: true }).click();
  await expect(ferry).toBeVisible();
  await expect(page.getByText(/^Forgotten \(/)).toHaveCount(0);
  await page.reload();
  await openPanel(page);
  await expect(ferry).toBeVisible();
});

test("a fact the memory corrected says so, and is put back to what it said before", async ({ page }) => {
  const convo = await conversationWith(page, ["Where is the key?", "Here, with me.", "Keep it.", "I will."]);
  await answers(page, {
    complete: [
      memoryAnswer({ facts: [{ content: "She keeps the key.", turn: 2 }], summary: "She took the key." }),
      memoryAnswer({ updated_facts: [{ replaces: "F1", content: "She lost the key." }], summary: "She lost it." }),
    ],
  });
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  await page.getByRole("button", { name: "Remember", exact: true }).click();
  await expect(fact(page, "She keeps the key.")).toBeVisible();

  await seed(page, async ({ story }, id) => {
    for (const [n, content] of ["The key is gone.", "Then I lost it."].entries()) {
      const message = {
        id: crypto.randomUUID().replace(/-/g, ""), role: n % 2 ? "assistant" : "user", variants: [content],
        active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19),
      };
      await story.append(id, message as never, message.id);
    }
  }, convo.id);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  await page.getByRole("button", { name: "Remember", exact: true }).click();
  await expect(page.getByText("1 fact(s) corrected.", { exact: true })).toBeVisible();
  await expect(fact(page, "She lost the key.")).toBeVisible();

  await rowOf(page, "She lost the key.").getByRole("button", { name: "corrected at message 7", exact: true }).click();
  await expect(page.getByText("Before: She keeps the key.", { exact: true })).toBeVisible();
  await rowOf(page, "She lost the key.").getByRole("button", { name: "Put back", exact: true }).click();

  await expect(fact(page, "She keeps the key.")).toBeVisible();
  await expect(page.getByText("This fact is yours now: the memory will no longer change it.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^corrected at message/ })).toHaveCount(0);
  await page.reload();
  await openPanel(page);
  await expect(fact(page, "She keeps the key.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^corrected at message/ })).toHaveCount(0);
});

test("the facts sent with the last reply are marked, and the list can show only them", async ({ page }) => {
  const convo = await conversationWith(page, ["Hello.", "The tide is low."]);
  await seed(page, async ({ data }, id) => {
    await data.memories.create(id, { content: "Rain all week.", is_pinned: true });
    await data.memories.create(id, { content: "The ferry runs on Tuesdays." });
  }, convo.id);
  await answers(page, { run: [{ pieces: ["The ferry ", "left at dawn."] }] });
  await open(page, `/chat/${convo.id}`);

  await page.locator("textarea").first().fill("Where is the ferry?");
  await page.locator('button[title="Send"]').click();
  await expect(page.getByText("The ferry left at dawn.", { exact: true })).toBeVisible();
  await openPanel(page);

  await expect(rowOf(page, "Rain all week.").getByRole("img", { name: "Sent with the last reply" })).toBeVisible();
  const sent = page.locator("[data-fact]").getByRole("img", { name: "Sent with the last reply" });
  const count = await sent.count();
  expect(count).toBeGreaterThan(0);
  await page.getByRole("button", { name: `Sent with the last reply (${count})`, exact: true }).click();
  await expect(page.locator("[data-fact]")).toHaveCount(count);
  await page.getByRole("button", { name: "All (2)", exact: true }).click();
  await expect(page.locator("[data-fact]")).toHaveCount(2);

  // Read again, the conversation still names them.
  await page.reload();
  await openPanel(page);
  await expect(rowOf(page, "Rain all week.").getByRole("img", { name: "Sent with the last reply" })).toBeVisible();
});
