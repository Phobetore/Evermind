import { expect, test } from "@playwright/test";
import { API } from "../playwright.config";
import {
  answer, chat, conversation, conversationWithReply, errorLine, inLocale, makeConversation, misfits, replyEnds, rootAt,
  stamp, t,
} from "./fixtures";

/** A conversation's title is made of whole words, a branch is told apart from the story it came
 *  from by its number, and one that ends on the person's message says so, with what asks for its
 *  reply. */

test("a first message longer than a title gives one cut at a word, not inside one", async ({ page, request }) => {
  const convo = await makeConversation(request);
  const said = "Je pousse la porte de la taverne enfumée et je cherche des yeux le vieux marchand d'épices";
  expect(said).toHaveLength(90);
  await chat(request, { conversation_id: convo.id, mode: "send", content: said });

  const { title } = await conversation(request, convo.id);
  expect(title).toBe("Je pousse la porte de la taverne enfumée et je cherche des…");
  await page.goto("/#/chat");
  await expect(page.locator(`main a[href$="/chat/${convo.id}"]`)).toContainText(title);
});

test("two branches of a story are told apart from it in the list by their numbers", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  const title = `Crypt ${stamp()}`;
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title } });
  const reply = convo.messages.at(-1).id;
  const branches = [];
  for (let n = 0; n < 2; n++) {
    branches.push(await (await request.post(`${API}/api/messages/${reply}/branch`, { data: {} })).json());
  }

  await page.goto("/#/chat");
  const row = (id: string) => page.locator(`main a[href$="/chat/${id}"]`);
  await expect(row(convo.id)).toContainText(title);
  await expect(row(branches[0].id)).toContainText(`${title} (2)`);
  await expect(row(branches[1].id)).toContainText(`${title} (3)`);
});

test("a branch made on the person's own message says it stops there, as a note, and asks for the reply", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  const theirs = page.locator(`[data-message-id="${convo.messages[1].id}"]`);
  await page.goto(`/#/chat/${convo.id}`);
  await theirs.getByTitle(t("chat.message.branchTitle")).click();
  await answer(page, true);
  await expect(page).not.toHaveURL(new RegExp(convo.id));
  const branch = page.url().split("/").pop()!;

  const note = page.locator("[data-branch-end]");
  await expect(note.getByRole("status")).toHaveText(t("chat.branchEnd.text"));
  await expect(errorLine(page), "said as if something had failed").toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);

  const ended = replyEnds(page, branch);
  await note.getByRole("button", { name: t("chat.branchEnd.ask"), exact: true }).click();
  await ended;
  await expect(note).toHaveCount(0);
  const messages = page.locator("[data-message-id]");
  await expect(messages).toHaveCount(3);
  const story = (await conversation(request, branch)).messages;
  expect(story.map((m: { role: string }) => m.role)).toEqual(["assistant", "user", "assistant"]);
  expect(story[1].meta.unanswered).toBeUndefined();
  // Opened again, the branch says nothing more: its reply came.
  await page.reload();
  await expect(messages).toHaveCount(3);
  await expect(note).toHaveCount(0);
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the note of a branch that stops at the person's message fits a phone, and a small one with very large text, in ${locale}`, async ({ page, request }) => {
    const convo = await conversationWithReply(request);
    const branch = await (await request.post(`${API}/api/messages/${convo.messages[1].id}/branch`, { data: {} })).json();
    await inLocale(page, locale);
    for (const [size, root] of [[{ width: 390, height: 844 }, 16], [{ width: 320, height: 640 }, 32]] as const) {
      if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
      await page.setViewportSize(size);
      await page.goto("about:blank");
      await page.goto(`/#/chat/${branch.id}`);
      const note = page.locator("[data-branch-end]");
      await expect(note.getByRole("status")).toHaveText(t("chat.branchEnd.text", undefined, locale));
      await expect(note.getByRole("button", { name: t("chat.branchEnd.ask", undefined, locale), exact: true })).toBeVisible();
      expect(await misfits(page, "[data-branch-end]"), `${size.width}px`).toEqual([]);
    }
  });
}
