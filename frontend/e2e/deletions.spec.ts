import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { answer, chat, conversationWithReply, inLocale, makeCharacter, makeConversation, misfits, rootAt, t } from "./fixtures";

/** A window that deletes says what goes with what it deletes: a conversation's messages and its
 *  memory, the messages after one, a card's conversations. */

const box = (page: Page) => page.getByRole("alertdialog");

/** A sentence found as it is within a longer text, its stops and brackets taken literally. */
const within = (sentence: string) => new RegExp(sentence.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

/** The window closed by its No, in the language of the page. */
async function no(page: Page, locale: string) {
  await box(page).getByRole("button", { name: t("common.cancel", undefined, locale), exact: true }).click();
  await expect(box(page)).toHaveCount(0);
}

/** A conversation of three messages whose memory holds two facts in force, and one forgotten. */
async function rememberingConversation(request: APIRequestContext) {
  const convo = await conversationWithReply(request);
  const url = `${API}/api/conversations/${convo.id}/memories`;
  const facts = [];
  for (const content of ["Vane hides a key.", "The door was open.", "It rains."]) {
    facts.push(await (await request.post(url, { data: { content } })).json());
  }
  await request.delete(`${API}/api/memories/${facts[0].id}`);
  return convo;
}

/** A card with `count` conversations of its own. */
async function cardWith(request: APIRequestContext, count: number) {
  const card = await makeCharacter(request);
  for (let n = 0; n < count; n++) {
    await request.post(`${API}/api/conversations`, { data: { character_id: card.id } });
  }
  return card;
}

const what = (count: number, facts: number, locale = "en") =>
  t("chatList.confirmDeleteWhat", { count, facts: t("chatList.factCount", { count: facts }, locale) }, locale);

test("deleting a conversation says how many messages and facts go with it, and that what it cost stays", async ({ page, request }) => {
  const convo = await rememberingConversation(request);
  await page.goto("/#/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  await row.getByRole("button", { name: t("common.delete"), exact: true }).click();

  await expect(box(page)).toContainText(what(3, 2));
  await expect(box(page)).toContainText(t("spending.kept"));
  // Heard as the window opens, after its question, which names it alone: the focus is on Cancel,
  // and what is said under the question is not read out otherwise.
  await expect(box(page)).toHaveAccessibleName(t("chatList.confirmDelete", { title: `⁨${convo.title}⁩` }));
  // Its sentences, each once, and not the tick's words: heard before the tick says it is one, they
  // would read as a statement, the opposite of what the unticked box does, and again as it takes
  // the focus.
  await expect(box(page)).toHaveAccessibleDescription(`${what(3, 2)} ${t("spending.kept")}`);
  await expect(box(page)).not.toHaveAccessibleDescription(within(t("spending.forgetTick")));
  await expect(box(page).getByRole("checkbox", { name: t("spending.forgetTick"), exact: true })).not.toBeChecked();
  await answer(page, false);
  await expect(row).toBeVisible();
});

test("deleting a conversation left at its greeting, or with no message at all, says what goes in its own words", async ({ page, request }) => {
  const greeted = await makeConversation(request);
  const bare = await makeConversation(request, { greeting: "" });
  await request.post(`${API}/api/conversations/${bare.id}/memories`, { data: { content: "Vane hides a key." } });
  try {
    await page.goto("/#/chat");
    for (const [id, said] of [
      [greeted.id, t("chatList.confirmDeleteWhat", { count: 1, facts: t("chatList.factCount", { count: 0 }) })],
      [bare.id, t("chatList.confirmDeleteMemory", { facts: t("chatList.factCount", { count: 1 }) })],
    ]) {
      await page.locator(`main a[href$="/chat/${id}"]`).getByRole("button", { name: t("common.delete"), exact: true }).click();
      await expect(box(page)).toHaveAccessibleDescription(within(said));
      await answer(page, false);
    }
    expect(t("chatList.confirmDeleteWhat", { count: 1, facts: "0 facts" })).toBe(
      "Its message and its memory (0 facts, its summary) will be erased for good.",
    );
  } finally {
    await request.delete(`${API}/api/characters/${greeted.character_id}`);
    await request.delete(`${API}/api/characters/${bare.character_id}`);
  }
});

test("Delete from here says how many messages follow, and what the memory does", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  await chat(request, { conversation_id: convo.id, mode: "send", content: "And then?" });
  await page.goto(`/#/chat/${convo.id}`);
  const messages = page.locator("[data-message-id]");
  await expect(messages).toHaveCount(5);

  // The question is the window's name, and what the memory does is said under it, and heard after.
  const memory = t("chat.message.confirmDeleteMemory");
  for (const [index, question, said] of [
    [0, t("chat.message.confirmDeleteFrom", { count: 4 }), memory],
    [3, t("chat.message.confirmDeleteFrom", { count: 1 }), memory],
    [4, t("chat.message.confirmDeleteLast"), ""],
  ] as const) {
    await messages.nth(index).getByTitle(t("chat.message.deleteFromTitle")).click();
    await expect(box(page)).toHaveAccessibleName(question);
    await expect(box(page)).toHaveAccessibleDescription(said);
    await answer(page, false);
  }
  expect(t("chat.message.confirmDeleteFrom", { count: 1 })).toBe("Delete this message and the one after it?");
  expect(memory).toBe("The memory goes back to what it knew then.");
  await expect(messages).toHaveCount(5);
});

test("deleting a card says how many conversations go with it, read as the window opens", async ({ page, request }) => {
  for (const [count, question] of [
    [2, (name: string) => t("characters.form.confirmDeleteWith", { name, count: 2 })],
    [1, (name: string) => t("characters.form.confirmDeleteWith", { name, count: 1 })],
    [0, (name: string) => t("characters.form.confirmDeleteAlone", { name })],
  ] as const) {
    const card = await cardWith(request, count);
    try {
      await page.goto(`/#/characters/${card.id}/edit`);
      await page.getByRole("button", { name: t("common.delete"), exact: true }).click();
      // The name is set apart, as the question was: its own direction kept in a sentence.
      await expect(box(page)).toHaveAccessibleName(question(`⁨${card.name}⁩`));
      await expect(box(page)).toHaveAccessibleDescription(t("spending.kept"));
      await answer(page, false);
    } finally {
      await request.delete(`${API}/api/characters/${card.id}`);
    }
  }
});

test("a card's conversations that cannot be read, or not in time, leave the question as it was", async ({ page, request }) => {
  const card = await cardWith(request, 2);
  const question = t("characters.form.confirmDelete", { name: `⁨${card.name}⁩` });
  const read = (url: URL) => url.pathname.endsWith("/api/conversations") && url.searchParams.has("character_id");
  try {
    await page.goto(`/#/characters/${card.id}/edit`);
    const remove = page.getByRole("button", { name: t("common.delete"), exact: true });

    await page.route(read, (route) => route.abort("connectionreset"));
    await remove.click();
    await expect(box(page)).toHaveAccessibleName(question);
    await answer(page, false);

    // A read that never comes back does not hold the question back for long.
    await page.unroute(read);
    await page.route(read, () => {});
    const asked = Date.now();
    await remove.click();
    await expect(box(page)).toHaveAccessibleName(question, { timeout: 6000 });
    expect(Date.now() - asked).toBeLessThan(5000);
    await answer(page, false);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await request.delete(`${API}/api/characters/${card.id}`);
  }
});

test("a card's page left while its conversations are read asks nothing, and its Delete says it is busy meanwhile", async ({ page, request }) => {
  const card = await cardWith(request, 2);
  const read = (url: URL) => url.pathname.endsWith("/api/conversations") && url.searchParams.has("character_id");
  try {
    await page.goto("/#/");
    await page.goto(`/#/characters/${card.id}/edit`);
    const remove = page.locator("main").getByRole("button", { name: t("common.delete"), exact: true });
    await expect(remove).toBeVisible();
    // A slow link: the count comes back after the person has gone, and well within its patience.
    await page.route(read, async (route) => {
      await new Promise((later) => setTimeout(later, 1500));
      await route.continue().catch(() => {});
    });
    const counted = page.waitForResponse((response) => read(new URL(response.url())));
    let reads = 0;
    page.on("request", (sent) => {
      if (read(new URL(sent.url()))) reads++;
    });

    await remove.click();
    await expect(remove).toHaveAttribute("aria-busy", "true");
    // Pressed again while it counts, as one does when nothing seems to happen: it has heard.
    await remove.click({ force: true });
    await page.goBack();
    await expect(page).toHaveURL(/#\/$/);
    await counted;
    // Time for a window to open, had it been asked for.
    await page.waitForTimeout(1000);
    await expect(box(page), "a question about a page the person has left").toHaveCount(0);
    expect((await request.get(`${API}/api/characters/${card.id}`)).ok()).toBe(true);
    expect(reads, "a second press while it counted counted again").toBe(1);

    // Back on the page, the count read in time, the window opens and Delete is no longer busy.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.goForward();
    await remove.click();
    await expect(box(page)).toHaveAccessibleName(t("characters.form.confirmDeleteWith", { name: `⁨${card.name}⁩`, count: 2 }));
    await expect(remove).not.toHaveAttribute("aria-busy", "true");
    await answer(page, false);
    await expect(remove).toBeFocused();
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await request.delete(`${API}/api/characters/${card.id}`);
  }
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the three windows that delete fit a phone, and a small one with very large text, in ${locale}`, async ({ page, request }) => {
    const convo = await rememberingConversation(request);
    const card = await cardWith(request, 2);
    try {
      await inLocale(page, locale);
      for (const [size, root] of [[{ width: 390, height: 844 }, 16], [{ width: 320, height: 640 }, 32]] as const) {
        if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
        await page.setViewportSize(size);
        const said = `${size.width}px`;

        await page.goto("about:blank");
        await page.goto("/#/chat");
        await page.locator(`main a[href$="/chat/${convo.id}"]`)
          .getByRole("button", { name: t("common.delete", undefined, locale), exact: true }).click();
        await expect(box(page)).toContainText(what(3, 2, locale));
        await expect(box(page)).toHaveAccessibleDescription(`${what(3, 2, locale)} ${t("spending.kept", undefined, locale)}`);
        expect(await misfits(page, '[role="alertdialog"]'), said).toEqual([]);
        await no(page, locale);

        await page.goto(`/#/chat/${convo.id}`);
        await page.locator("[data-message-id]").first()
          .getByTitle(t("chat.message.deleteFromTitle", undefined, locale)).click();
        await expect(box(page)).toHaveAccessibleName(t("chat.message.confirmDeleteFrom", { count: 2 }, locale));
        expect(await misfits(page, '[role="alertdialog"]'), said).toEqual([]);
        await no(page, locale);

        await page.goto(`/#/characters/${card.id}/edit`);
        await page.getByRole("button", { name: t("common.delete", undefined, locale), exact: true }).click();
        await expect(box(page)).toHaveAccessibleName(
          t("characters.form.confirmDeleteWith", { name: `⁨${card.name}⁩`, count: 2 }, locale),
        );
        expect(await misfits(page, '[role="alertdialog"]'), said).toEqual([]);
        await no(page, locale);
      }
    } finally {
      await request.delete(`${API}/api/characters/${card.id}`);
      await request.delete(`${API}/api/characters/${convo.character_id}`);
    }
  });
}

test("a deletion's window goes at the yes, before the server answers, with or without the name kept", async ({ page, request }) => {
  for (const tick of [false, true]) {
    const convo = await makeConversation(request);
    await page.goto("/#/chat");
    // Already there the second time, it would show the list it had.
    await page.reload();
    const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
    let answered = () => {};
    const held = new Promise<void>((resolve) => (answered = resolve));
    await page.route(`**/api/conversations/${convo.id}*`, async (route) => {
      if (route.request().method() === "DELETE") await held;
      await route.continue();
    });
    await row.getByRole("button", { name: t("common.delete"), exact: true }).click();
    if (tick) await box(page).locator("label").click();
    await answer(page, true);
    await expect(box(page)).toHaveCount(0);
    await expect(row).toBeVisible();
    answered();
    await expect(row).toHaveCount(0);
  }
});
