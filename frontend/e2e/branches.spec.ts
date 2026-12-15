import { expect, test, type Locator } from "@playwright/test";
import { API } from "../playwright.config";
import {
  answer, chat, conversation, conversationWithReply, errorLine, inLocale, makeConversation, misfits, replyEnds, rootAt,
  stamp, t,
} from "./fixtures";

/** A conversation's title is made of whole words, a branch is told apart from the story it came
 *  from by its number, and one that ends on the person's message says so, with what asks for its
 *  reply. */

/** Where `text` is drawn in the element, at its last occurrence: the box of each of its glyphs, and
 *  whether each lies inside the element and inside every box around it that cuts what overflows. A
 *  text cut off by an ellipsis is laid out all the same, past the edge, where nobody sees it. */
async function drawn(scope: Locator, text: string): Promise<{ glyphs: number; inside: boolean }> {
  await scope.page().evaluate(() => document.fonts.ready);
  return scope.evaluate((root, wanted) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let found: { node: Node; at: number } | null = null;
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const at = (node.textContent ?? "").lastIndexOf(wanted);
      if (at >= 0) found = { node, at };
    }
    if (!found) return { glyphs: 0, inside: false };
    const range = document.createRange();
    range.setStart(found.node, found.at);
    range.setEnd(found.node, found.at + wanted.length);
    const glyphs = [...range.getClientRects()].filter((r) => r.width > 0);
    let inside = true;
    for (let el = found.node.parentElement; el; el = el.parentElement) {
      if (el === root || getComputedStyle(el).overflowX !== "visible") {
        const box = el.getBoundingClientRect();
        if (glyphs.some((g) => g.left < box.left - 0.5 || g.right > box.right + 0.5)) inside = false;
      }
      if (el === root) break;
    }
    return { glyphs: glyphs.length, inside };
  }, text);
}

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

test("a branch's number stays drawn where its title is cut, in the list, over the story and on the card's page, on a phone and a small one with very large text", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await chat(request, {
    conversation_id: convo.id, mode: "send",
    content: "Je pousse la porte de la taverne enfumée et je cherche des yeux le vieux marchand d'épices",
  });
  const story = await conversation(request, convo.id);
  expect([...story.title]).toHaveLength(59);
  const reply = story.messages.at(-1).id;
  const branches: { id: string }[] = [];
  for (let n = 0; n < 2; n++) {
    branches.push(await (await request.post(`${API}/api/messages/${reply}/branch`, { data: {} })).json());
  }
  const numbered = [[branches[0].id, "(2)"], [branches[1].id, "(3)"]] as const;

  await inLocale(page, "fr");
  for (const [size, root] of [[{ width: 390, height: 844 }, 16], [{ width: 320, height: 640 }, 32]] as const) {
    if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
    await page.setViewportSize(size);
    const said = `${size.width}px`;
    await page.goto("about:blank");
    await page.goto("/#/chat");
    for (const [id, number] of numbered) {
      const row = page.locator(`main a[href$="/chat/${id}"]`);
      await expect(row).toContainText(`${story.title} ${number}`);
      expect(await drawn(row, number), `${number} in its row at ${said}`).toEqual({ glyphs: 1, inside: true });
    }
    for (const [id, number] of numbered) {
      await page.goto(`/#/chat/${id}`);
      const title = page.getByTitle(t("chat.header.renameTitle", undefined, "fr"), { exact: true });
      await expect(title).toHaveText(`${story.title} ${number}`);
      expect(await drawn(title, number), `${number} over the story at ${said}`).toEqual({ glyphs: 1, inside: true });
    }
    // And on the card's page, among its conversations.
    await page.goto(`/#/characters/${story.character_id}`);
    const theirs = page.locator("section", {
      has: page.getByRole("heading", { name: t("characters.detail.yourConversationsHeading", undefined, "fr") }),
    }).getByRole("button");
    await expect(theirs).toHaveCount(3);
    for (const [, number] of numbered) {
      const row = theirs.filter({ hasText: `${story.title} ${number}` });
      expect(await drawn(row, number), `${number} on the card's page at ${said}`).toEqual({ glyphs: 1, inside: true });
    }
  }
});

/** How far past its right edge the text runs in the box that cuts what overflows, around the last
 *  occurrence of `text`: above zero, an ellipsis takes the place of its last letters, however
 *  little it runs past. */
async function pastItsBox(scope: Locator, text: string): Promise<number> {
  await scope.page().evaluate(() => document.fonts.ready);
  return scope.evaluate((root, wanted) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let found: Node | null = null;
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      if ((node.textContent ?? "").includes(wanted)) found = node;
    }
    let box = found?.parentElement ?? null;
    while (box && box !== root && getComputedStyle(box).overflowX === "visible") box = box.parentElement;
    if (!box || box === root) throw new Error(`"${wanted}" is in no box that cuts it`);
    const range = document.createRange();
    range.selectNodeContents(box);
    return range.getBoundingClientRect().right - box.getBoundingClientRect().right;
  }, text);
}

test("a short title of a conversation with no branch is drawn whole on a phone, where the count beside it gives way", async ({ page, request }) => {
  const convo = await makeConversation(request);
  const title = "Le bal";
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title } });
  const count = t("chatList.messageCount", { count: (await conversation(request, convo.id)).messages.length }, "fr");

  await inLocale(page, "fr");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  await expect(row).toContainText(`${title} · ${count}`);
  // The count is what does not fit; a hundredth of a pixel given by the title would cut it too.
  expect(await pastItsBox(row, count), "the count beside it").toBeGreaterThan(0);
  expect(await pastItsBox(row, title), "the title").toBeLessThanOrEqual(0.01);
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
