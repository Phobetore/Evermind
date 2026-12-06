import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { estimateOf, estimateOfSent, estimateText, readerOfAi } from "../src/lib/estimate";
import type { Ai, Outlook } from "../src/types";
import { addModel, chat, conversation, conversationWithReply, inLocale, makeCharacter, makeConversation, misfits, MOCK, noSidewaysScroll, replyEnds, rootAt, stamp, stopTurn, t, waysAsStarted, wordPieces } from "./fixtures";

/**
 * The way a conversation plays, under its input beside the AI's chip: the chip that names it, the
 * sheet that changes it for this conversation alone, what the AI reads, and the way chosen as a
 * conversation is made. The ways are the server's, shared by every test: each test leaves them as
 * the server starts them, the four built in at their own figures, Balanced offered.
 */

test.beforeEach(async ({ request }) => waysAsStarted(request));
test.afterEach(async ({ request }) => waysAsStarted(request));

const WAYS = ["Light", "Balanced", "Immersive", "Maximum"];

const statusRow = (page: Page) => page.locator("[data-status-row]");
const chipOf = (page: Page) => statusRow(page).getByRole("button", { name: /^Way to play:/ });
const aiChipOf = (page: Page) => statusRow(page).locator("[data-ai-chip]");
const sheetOf = (page: Page) => page.getByRole("dialog", { name: "Way to play" });
const aiSheetOf = (page: Page) => page.getByRole("dialog", { name: "Which AI answers?" });
const rowOf = (page: Page, name: string) => sheetOf(page).getByRole("list").getByRole("button", { name: new RegExp(`^${name}`) });
const toastOf = (page: Page) => page.locator("[data-chat-toast]");

async function openSheet(page: Page) {
  await chipOf(page).click();
  await expect(sheetOf(page)).toBeVisible();
  // The rows come with the whole outlook, read as the sheet opens.
  await expect(sheetOf(page).getByRole("listitem")).toHaveCount(4);
  return sheetOf(page);
}

/** An AI of its own, with what is saved on it. */
const anAi = (request: APIRequestContext, name: string, changes: Record<string, unknown>) =>
  addModel(request, { base_url: MOCK, model: `way-chip-${stamp()}`, name, changes });

async function removeAi(request: APIRequestContext, id: string) {
  await request.delete(`${API}/api/models/${id}`);
}

/** A conversation answered by this AI under this way, with `turns` long messages of the person's
 *  and their replies: past a small AI's reading capacity. */
async function story(request: APIRequestContext, aiId: string, way: string, turns: number) {
  const convo = await makeConversation(request);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: aiId, play_style: way } });
  const long = "The rain kept on over the harbour and nobody spoke of the ship. ".repeat(30);
  for (let turn = 0; turn < turns; turn++) {
    await chat(request, { conversation_id: convo.id, mode: "send", content: `${turn}. ${long}` });
  }
  return convo;
}

test("switching the way is two taps and the next turn plays it @desktop", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  await page.goto(`/#/chat/${convo.id}`);
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Balanced" }));

  const sheet = await openSheet(page);
  await expect(sheet).toContainText(t("ways.sheet.hint"));
  await expect(rowOf(page, "Balanced")).toHaveAttribute("aria-current", "true");
  await rowOf(page, "Light").click();
  await expect(sheet).toHaveCount(0);
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Light" }));
  expect((await conversation(request, convo.id)).play_style).toBe("light");

  await page.locator("textarea").first().fill("And now?");
  const ends = replyEnds(page, convo.id);
  await page.locator('button[title="Send"]').click();
  await ends;
  const after = await conversation(request, convo.id);
  expect(after.messages.at(-1).meta.context.history_limit).toBe(16);
});

test("adjusted for this conversation only", async ({ page, request }) => {
  const convo = await makeConversation(request);
  const other = await makeConversation(request);
  await page.goto(`/#/chat/${convo.id}`);
  const sheet = await openSheet(page);
  await sheet.getByText(t("ways.sheet.adjust")).click();
  await sheet.getByRole("group", { name: "Reply length to aim for" }).getByRole("button", { name: "Long", exact: true }).click();
  await expect(chipOf(page)).toHaveText("Balanced · adjusted");
  await expect.poll(async () => (await conversation(request, convo.id)).play_overrides).toEqual({ reply_length: "long" });
  await expect(sheet.getByRole("group", { name: "Reply length to aim for" }).getByRole("button", { name: "Long", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  await sheet.getByRole("button", { name: t("ways.sheet.backTo", { name: "Balanced" }) }).click();
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Balanced" }));
  expect((await conversation(request, convo.id)).play_overrides).toBeNull();

  // Adjusted again, then another conversation: it stays as it was.
  await sheet.getByRole("group", { name: "Reply length to aim for" }).getByRole("button", { name: "Short", exact: true }).click();
  await expect(chipOf(page)).toHaveText("Balanced · adjusted");
  await page.goto(`/#/chat/${other.id}`);
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Balanced" }));
  expect((await conversation(request, other.id)).play_overrides).toBeNull();
});

test("an adjusted conversation's chip says so before what the ai reads has come", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { play_overrides: { reply_length: "long" } } });
  // A slow link: what the AI reads has not come.
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/conversations/${convo.id}/outlook**`, async (route) => {
    await held;
    await route.fallback();
  });
  try {
    await page.goto(`/#/chat/${convo.id}`);
    await expect(page.locator("[data-message-id]").last()).toBeVisible();
    await expect(chipOf(page)).toHaveText("Balanced · adjusted");
  } finally {
    release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("the chip read aloud says nothing of a capacity nobody told", async ({ page, request }) => {
  const untold = await anAi(request, `Untold ${stamp()}`, {});
  try {
    const listed = (await (await request.get(`${API}/api/models`)).json())
      .find((one: { id: string }) => one.id === untold.id);
    expect(["own", "read"]).not.toContain(listed.context.source);
    const convo = await conversationWithReply(request);
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: untold.id } });
    // It rereads fewer messages than it was asked, as an AI does once what it reads is full.
    await page.route(`**/api/conversations/${convo.id}/outlook**`, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      Object.assign(body.current, { messages_included: 1, history_limit: null });
      await route.fulfill({ response, json: body });
    });
    await page.goto(`/#/chat/${convo.id}`);
    await expect(chipOf(page)).toHaveText(/^Balanced · rereads 1 of \d+$/);
    await expect(chipOf(page)).toHaveAccessibleName(/^Way to play: Balanced\. It rereads 1 message of \d+\. Change\.$/);
  } finally {
    await removeAi(request, untold.id);
  }
});

test("the link to change the way for every conversation is a thumb's height", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await page.goto(`/#/chat/${convo.id}`);
  const sheet = await openSheet(page);
  await sheet.getByText(t("ways.sheet.adjust")).click();
  const link = sheet.getByRole("link", { name: t("ways.sheet.editAll", { name: "Balanced" }) });
  await expect(link).toBeVisible();
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

test("an adjustment from another tab is kept when this one adjusts too", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await page.goto(`/#/chat/${convo.id}`);
  const sheet = await openSheet(page);
  await sheet.getByText(t("ways.sheet.adjust")).click();
  // Another tab, which this one has not heard from, makes the replies long.
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { play_overrides: { reply_length: "long" } } });
  await sheet.getByRole("group", { name: t("ways.history.label") }).getByRole("button", { name: "60", exact: true }).click();
  await expect(chipOf(page)).toHaveText("Balanced · adjusted");
  await expect.poll(async () => (await conversation(request, convo.id)).play_overrides)
    .toEqual({ reply_length: "long", history_limit: 60 });
  // The sheet shows both, as the server holds them.
  await expect(sheet.getByRole("group", { name: "Reply length to aim for" }).getByRole("button", { name: "Long", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
});

test("a small ai under immersive says it rereads n of 60 on the chip and in the sheet",async ({ page, request }) => {
  test.setTimeout(180_000);
  const small = await anAi(request, `Small ${stamp()}`, { context_own: 4096 });
  try {
    // Thirty exchanges and the greeting: 61 messages, enough for all 60 the way asks.
    const convo = await story(request, small.id, "immersive", 30);
    await page.goto(`/#/chat/${convo.id}`);
    await expect(chipOf(page)).toHaveText(/^Immersive · rereads \d+ of 60$/);
    await expect(chipOf(page)).toHaveAccessibleName(/^Way to play: Immersive\. Its reading capacity is full: it rereads \d+ messages? of 60\. Change\.$/);

    const sheet = await openSheet(page);
    await expect(sheet).toContainText(/rereads \d+ of the 60 asked/);
    await expect(sheet).toContainText("Its reading capacity is full");
    await sheet.getByText("Why", { exact: true }).click();
    await expect(sheet.getByText(/^In Light, it would reread \d+\.$/)).toBeVisible();
    await expect(sheet).toContainText(t("ways.reading.limit"));
    await expect(sheet).toContainText(/In tokens: card [\d,]+ · reminders [\d,]+ · messages reread [\d,]+ · room for the reply 2,048 · capacity 4,096/);
  } finally {
    await removeAi(request, small.id);
  }
});

test("both sheets price the current ai under the way as adjusted: the ways' of this story, the ais' of a long one", async ({ page, request }) => {
  // A short name, which the sheet does not cut in the middle; a capacity said, so that pages are.
  const priced = await anAi(request, `Dear ${Math.random().toString(36).slice(2, 6)}`, {
    price_own_in: 3, price_own_out: 15, context_own: 32768,
  });
  try {
    const convo = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: priced.id } });
    await page.goto(`/#/chat/${convo.id}`);

    // The way as it is, then adjusted: longer replies cost more, and both sheets count the adjusted.
    let sheet = await openSheet(page);
    // A story of its greeting alone: one message, said as one, and no "1 pages" anywhere.
    await expect(sheet).toContainText(`What ${priced.name} reads: ≈ `);
    await expect(sheet).toContainText(t("ways.reading.rereadOne"));
    await expect(rowOf(page, "Balanced")).toContainText(/Rereads the only message · ≈ [\d.]+ pages? sent/);
    expect(await sheet.innerText()).not.toMatch(/\b1 (messages|pages)\b/);
    const plain = await rowOf(page, "Balanced").locator("[data-estimate]").textContent();
    expect(plain).toContain("per 100 messages");
    await expect(sheet).toContainText(t("ways.card.priceNow"));
    await sheet.getByText(t("ways.sheet.adjust")).click();
    await sheet.getByRole("group", { name: "Reply length to aim for" }).getByRole("button", { name: "Long", exact: true }).click();
    await expect(chipOf(page)).toHaveText("Balanced · adjusted");
    await expect(rowOf(page, "Balanced").locator("[data-estimate]")).not.toHaveText(plain!);
    const adjusted = await rowOf(page, "Balanced").locator("[data-estimate]").textContent();
    // What the server counts this way, as adjusted, would send of the story now.
    const ai = ((await (await request.get(`${API}/api/models`)).json()) as Ai[]).find((one) => one.id === priced.id)!;
    const { current } = (await (await request.get(`${API}/api/conversations/${convo.id}/outlook?only=current`)).json()) as Outlook;
    expect(current.way.reply_length).toBe("long");
    expect(adjusted).toBe(estimateText(estimateOfSent(readerOfAi(ai), current.way, current.used_tokens), "en", (key, vars) => t(key, vars)));
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(sheet).toHaveCount(0);

    await aiChipOf(page).click();
    const aiRow = aiSheetOf(page).getByRole("list").getByRole("button", { name: new RegExp(`^${priced.name}`) });
    // Under the conversation's way: the row also says what this AI rereads of it, and what 100
    // messages of a long story would cost under the way as adjusted, as the sheet says under it.
    await expect(aiRow).toContainText(/Rereads the only message · ≈ [\d.]+ pages? sent/);
    await expect(aiRow.locator("[data-estimate]")).toHaveText(estimateText(estimateOf(readerOfAi(ai), current.way), "en", (key, vars) => t(key, vars)));
    await expect(aiSheetOf(page)).toContainText(t("ways.card.reference"));
    await aiSheetOf(page).getByRole("button", { name: "Close" }).click();

    // Opened again, the way's sheet still says the adjusted figure for the way played.
    sheet = await openSheet(page);
    await expect(rowOf(page, "Balanced").locator("[data-estimate]")).toHaveText(adjusted!);
  } finally {
    await removeAi(request, priced.id);
  }
});

test("an ai whose capacity is not said is given no pages in either sheet", async ({ page, request }) => {
  const untold = await anAi(request, `Open ${stamp()}`, { reply_cap: { mode: "unsent" } });
  try {
    const ais = await (await request.get(`${API}/api/models`)).json();
    // Neither typed nor read: Evermind counts with a size of its own.
    expect(["own", "read"]).not.toContain(ais.find((ai: { id: string }) => ai.id === untold.id).context.source);
    const convo = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: untold.id } });
    await page.goto(`/#/chat/${convo.id}`);
    await expect(aiChipOf(page)).toHaveAccessibleName(t("chat.ai.chip", { name: untold.name }));

    const sheet = await openSheet(page);
    await expect(sheet).toContainText(t("ways.reading.lineNoSizeOne"));
    expect(await sheet.innerText()).not.toMatch(/\b1 (messages|pages)\b/);
    await expect(sheet).not.toContainText(`What ${untold.name} reads`);
    await expect(sheet.locator("[data-reading-bar]")).toHaveCount(0);
    await expect(sheet).not.toContainText("capacity");
    for (const name of WAYS) {
      await expect(rowOf(page, name)).toContainText("Rereads the only message");
      await expect(rowOf(page, name)).not.toContainText("pages");
    }
    await sheet.getByRole("button", { name: "Close" }).click();

    await aiChipOf(page).click();
    const aiRow = aiSheetOf(page).getByRole("list").locator("[aria-current=true]");
    await expect(aiRow).toContainText(untold.name);
    await expect(aiRow).toContainText(t("ai.readsUntold"));
    await expect(aiRow).toContainText("Rereads the only message");
    await expect(aiRow).not.toContainText("pages");
  } finally {
    await removeAi(request, untold.id);
  }
});

test("the notices under the list say only what holds", async ({ page, request }) => {
  const unsent = await anAi(request, `Open ${stamp()}`, { reply_cap: { mode: "unsent" } });
  const fixed = await anAi(request, `Fixed ${stamp()}`, { reply_cap: { mode: "fixed", tokens: 2048 } });
  try {
    // Balanced keeps 1,024 for a reply: what an AI sent no ceiling has already.
    const underBalanced = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${underBalanced.id}`, { data: { model_id: unsent.id } });
    // A ceiling of 2,048 cuts no reply a way asks for.
    const underImmersive = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${underImmersive.id}`, { data: { model_id: fixed.id, play_style: "immersive" } });
    for (const [convo, ai] of [[underBalanced, unsent], [underImmersive, fixed]] as const) {
      await page.goto(`/#/chat/${convo.id}`);
      await expect(aiChipOf(page)).toHaveAccessibleName(`AI: ${ai.name}. Change.`);
      const sheet = await openSheet(page);
      await expect(sheet).not.toContainText("is sent no ceiling");
      await expect(sheet).not.toContainText("keeps a ceiling of");
      await expect(sheet.getByRole("button", { name: t("ways.longRoom.button") })).toHaveCount(0);
      await expect(sheet.getByRole("button", { name: "Let Evermind set it" })).toHaveCount(0);
    }
  } finally {
    for (const ai of [unsent, fixed]) await removeAi(request, ai.id);
  }
});

test("no price under the input, whatever the way and the ai", async ({ page, request }) => {
  const priced = await anAi(request, `Priced ${stamp()}`, { price_own_in: 3, price_own_out: 15 });
  try {
    const convo = await makeConversation(request);
    for (const [id, name] of [["light", "Light"], ["balanced", "Balanced"], ["immersive", "Immersive"], ["maximum", "Maximum"]]) {
      await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: priced.id, play_style: id } });
      await page.goto(`/#/chat/${convo.id}`);
      await page.reload();
      await expect(chipOf(page)).toContainText(name);
      await expect(aiChipOf(page)).toHaveAccessibleName(t("chat.ai.chip", { name: priced.name }));
      for (const word of ["$", "free", "per 100"]) {
        await expect(statusRow(page), `${word} under the input in ${name}`).not.toContainText(word);
      }
    }
  } finally {
    await removeAi(request, priced.id);
  }
});

test("a way removed on another device leaves the chip on the default", async ({ page, request }) => {
  const made = await (await request.post(`${API}/api/ways`, { data: { from: "balanced", name: "Harbour nights" } })).json();
  const turned = await conversationWithReply(request);
  const reopened = await makeConversation(request);
  for (const convo of [turned, reopened]) {
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { play_style: made.id } });
  }

  await page.goto(`/#/chat/${turned.id}`);
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Harbour nights" }));
  await request.delete(`${API}/api/ways/${made.id}`);
  await page.locator("textarea").first().fill("Still there?");
  const ends = replyEnds(page, turned.id);
  await page.locator('button[title="Send"]').click();
  await ends;
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Balanced" }));

  const again = await (await request.post(`${API}/api/ways`, { data: { from: "balanced", name: "Harbour mornings" } })).json();
  await request.patch(`${API}/api/conversations/${reopened.id}`, { data: { play_style: again.id } });
  await page.goto(`/#/chat/${reopened.id}`);
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Harbour mornings" }));
  await request.delete(`${API}/api/ways/${again.id}`);
  await chipOf(page).click();
  await expect(rowOf(page, "Balanced")).toHaveAttribute("aria-current", "true");
  await expect(sheetOf(page).getByRole("list").getByRole("button", { name: /^Harbour/ })).toHaveCount(0);
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Balanced" }));
});

test("a way changed elsewhere shows when the sheet opens again", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  for (let turn = 0; turn < 3; turn++) {
    await chat(request, { conversation_id: convo.id, mode: "send", content: `Turn ${turn}.` });
  }
  await page.goto(`/#/chat/${convo.id}`);
  const sheet = await openSheet(page);
  await expect(rowOf(page, "Balanced")).toContainText(t("ways.sheet.rowNoSize", { read: "9", total: "9" }));
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toHaveCount(0);

  expect((await request.put(`${API}/api/ways/balanced`, { data: { history_limit: 4 } })).ok()).toBe(true);
  await openSheet(page);
  await expect(rowOf(page, "Balanced")).toContainText(t("ways.sheet.rowNoSize", { read: "4", total: "9" }));
});

test("a turn that ends with the sheet open leaves it its rows, counted again", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { slowly: true });
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Slowly now.");
  await page.locator('button[title="Send"]').click();
  await expect(page.locator('button[title="Stop generation"]')).toBeVisible();
  await openSheet(page);
  await expect(rowOf(page, "Balanced")).toContainText(t("ways.sheet.rowNoSize", { read: "4", total: "4" }));
  // The reply ends while the sheet is open: the turn's end reads it all again.
  await stopTurn(request, convo.id);
  await expect(rowOf(page, "Balanced")).toContainText(t("ways.sheet.rowNoSize", { read: "5", total: "5" }));
  await expect(sheetOf(page).getByRole("listitem")).toHaveCount(4);
});

test("a turn that ends with the ais' sheet open leaves its rows their figures, counted again", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { slowly: true });
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Slowly now.");
  await page.locator('button[title="Send"]').click();
  await expect(page.locator('button[title="Stop generation"]')).toBeVisible();
  await aiChipOf(page).click();
  const row = aiSheetOf(page).getByRole("list").locator("[aria-current=true]");
  await expect(row).toContainText(t("ways.sheet.rowNoSize", { read: "4", total: "4" }));
  await stopTurn(request, convo.id);
  await expect(row).toContainText(t("ways.sheet.rowNoSize", { read: "5", total: "5" }));
});

test("the sheet answers the touch before anything it shows has come", async ({ page, request }) => {
  const convo = await makeConversation(request);
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  // The chip's short read never comes; the whole one waits until the test lets it.
  await page.route(`**/api/conversations/${convo.id}/outlook**`, async (route) => {
    if (new URL(route.request().url()).searchParams.get("only") === "current") return;
    await released;
    await route.continue();
  });
  await page.goto(`/#/chat/${convo.id}`);
  await chipOf(page).click();
  const sheet = sheetOf(page);
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText(t("ways.sheet.hint"));
  await expect(sheet.locator("[aria-busy=true]")).toHaveCount(1);
  expect(await misfits(page, "dialog")).toEqual([]);
  release();
  await expect(sheet.getByRole("listitem")).toHaveCount(4);
  await expect(rowOf(page, "Balanced")).toHaveAttribute("aria-current", "true");
});

test("a failed switch keeps the sheet open and the chip as it was", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await page.route(`**/api/conversations/${convo.id}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 500, contentType: "text/html", body: "<html>Server error</html>" })
      : route.continue());
  await page.goto(`/#/chat/${convo.id}`);
  const sheet = await openSheet(page);
  await rowOf(page, "Light").click();
  await expect(sheet.getByRole("alert")).not.toBeEmpty();
  await expect(sheet).toBeVisible();
  await expect(rowOf(page, "Light")).not.toHaveAttribute("aria-current", "true");
  await expect(rowOf(page, "Light")).not.toHaveAttribute("aria-busy", "true");
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Balanced" }));
  expect((await conversation(request, convo.id)).play_style).toBe("balanced");
});

test("the long room notice lets evermind set it", async ({ page, request }) => {
  const unsent = await anAi(request, `Open ${stamp()}`, { reply_cap: { mode: "unsent" } });
  try {
    const convo = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: unsent.id, play_style: "immersive" } });
    await page.goto(`/#/chat/${convo.id}`);
    const sheet = await openSheet(page);
    const notice = sheet.getByText(
      t("ways.longRoom.text", { name: unsent.name, tokens: "1,024" }),
    );
    await expect(notice).toBeVisible();
    const list = (await sheet.getByRole("list").boundingBox())!;
    expect((await notice.boundingBox())!.y, "the notice is not under the list").toBeGreaterThan(list.y + list.height - 1);

    await sheet.getByRole("button", { name: t("ways.longRoom.button") }).click();
    await expect(sheet).toHaveCount(0);
    await expect(toastOf(page)).toContainText(`${unsent.name} no longer has a ceiling of its own`);
    const ais = await (await request.get(`${API}/api/models`)).json();
    expect(ais.find((ai: { id: string }) => ai.id === unsent.id).reply_cap.mode).toBe("auto");
  } finally {
    await removeAi(request, unsent.id);
  }
});

test("the four ways are in sight on opening", async ({ page, request }) => {
  test.setTimeout(120_000);
  const roomy = await anAi(request, `Roomy ${stamp()}`, { context_own: 32768 });
  const capped = await anAi(request, `Capped ${stamp()}`, { reply_cap: { mode: "fixed", tokens: 1024 } });
  const small = await anAi(request, `Small ${stamp()}`, { context_own: 4096 });
  try {
    const roomyConvo = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${roomyConvo.id}`, { data: { model_id: roomy.id } });
    const cappedConvo = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${cappedConvo.id}`, { data: { model_id: capped.id, play_style: "immersive" } });
    const fullConvo = await story(request, small.id, "immersive", 10);
    // The shorter of the common phones: a taller one of the same width has only more room.
    await page.setViewportSize({ width: 390, height: 667 });
    for (const [convo, what] of [[roomyConvo, "roomy"], [cappedConvo, "capped"], [fullConvo, "full"]] as const) {
      await page.goto(`/#/chat/${convo.id}`);
      const sheet = await openSheet(page);
      if (what === "capped") await expect(sheet).toContainText("keeps a ceiling of 1,024 tokens per reply");
      if (what === "full") await expect(sheet).toContainText("Its reading capacity is full");
      for (const name of WAYS) {
        await expect(rowOf(page, name), `${name}, ${what}, at 390x667`).toBeInViewport({ ratio: 1 });
      }
      await sheet.getByRole("button", { name: "Close" }).click();
    }
  } finally {
    for (const ai of [roomy, capped, small]) await removeAi(request, ai.id);
  }
});

test("at very large text the four ways stay in reach", async ({ page, request }) => {
  const small = await anAi(request, `Small ${stamp()}`, { context_own: 4096 });
  try {
    const convo = await story(request, small.id, "immersive", 6);
    await page.addInitScript(rootAt, "32px");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/chat/${convo.id}`);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
    await openSheet(page);
    await expect(rowOf(page, "Light")).toBeInViewport({ ratio: 1 });
    const balanced = (await rowOf(page, "Balanced").boundingBox())!;
    expect(balanced.y, "Balanced does not begin in view").toBeLessThan(844);
    const bar = (await sheetOf(page).locator("[data-reading-bar]").boundingBox())!;
    const last = (await rowOf(page, "Maximum").boundingBox())!;
    expect(bar.y, "the bar is not under the list").toBeGreaterThan(last.y + last.height - 1);

    // The narrowest phone, its folds open: nothing in the sheet slides sideways.
    await page.setViewportSize({ width: 320, height: 640 });
    for (const summary of await sheetOf(page).locator("summary").all()) await summary.click();
    const sideways = await sheetOf(page).evaluate((sheet) => {
      const body = sheet.querySelector("[data-sheet] .overflow-y-auto")!;
      return body.scrollWidth - body.clientWidth;
    });
    expect(sideways, "the sheet slides sideways at 320px").toBeLessThanOrEqual(0);
    expect(await misfits(page, "dialog")).toEqual([]);

    // Each fold's title whole in each language, German's words the longest, on both phones.
    for (const locale of ["en", "fr", "de", "es"]) {
      await inLocale(page, locale);
      for (const [width, height] of [[390, 844], [320, 640]]) {
        await page.setViewportSize({ width, height });
        await page.reload();
        await statusRow(page).locator("[data-way-chip]").click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByRole("listitem")).toHaveCount(4);
        const cut = await dialog.evaluate((sheet) => [...sheet.querySelectorAll("summary")]
          .filter((summary) => summary.scrollWidth > summary.clientWidth)
          .map((summary) => `"${summary.textContent}" ${summary.scrollWidth} wide in ${summary.clientWidth}`));
        expect(cut, `in ${locale} at ${width}px`).toEqual([]);
        expect(await misfits(page, "dialog"), `in ${locale} at ${width}px`).toEqual([]);
      }
    }
  } finally {
    await removeAi(request, small.id);
  }
});

test("the header has no context bar any more @desktop", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Once more.");
  const ends = replyEnds(page, convo.id);
  await page.locator('button[title="Send"]').click();
  await ends;
  await expect(page.locator("[data-message-id]")).toHaveCount(5);
  const header = page.locator("header").first();
  await expect(header).not.toContainText("%");
  await expect(header).not.toContainText("t/s");
});

test("a new conversation is made with the way chosen", async ({ page, request }) => {
  const character = await makeCharacter(request, { name: "Ilse" });
  await page.goto(`/#/characters/${character.id}`);
  await page.getByRole("button", { name: "Start a conversation" }).click();
  const dialog = page.getByRole("dialog", { name: "Join Ilse" });
  const select = dialog.getByLabel("Way to play");
  await expect(select).toHaveValue("balanced");
  await select.selectOption({ label: "Light" });
  await dialog.getByRole("button", { name: "Enter the story" }).click();
  await expect(page).toHaveURL(/#\/chat\/[^/]+$/);
  const id = new URL(page.url()).hash.split("/").at(-1)!;
  expect((await conversation(request, id)).play_style).toBe("light");
  await expect(chipOf(page)).toHaveAccessibleName(t("ways.chip.aria", { label: "Light" }));
});

test("the sheet's german title is cut between its syllables at 320 and a 32 px root", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await inLocale(page, "de");
  await page.addInitScript(rootAt, "32px");
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await statusRow(page).locator("[data-way-chip]").click();
  const sheet = page.getByRole("dialog", { name: "Spielweise" });
  await expect(sheet).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
  const pieces = await wordPieces(page, "dialog[open] h2", "Spielweise");
  // Whole, or Spiel-weise.
  expect([["Spielweise"], ["Spiel", "weise"]], `"Spielweise" drawn as ${pieces.join(" / ")}`).toContainEqual(pieces);
});

// A laptop at the largest text with the side panel open leaves the conversation a column of about
// 190px: the chip's word breaks where it must rather than run over its chevron and out of its pill.
test("the chip's word stays in its pill in a narrow column at the largest text @desktop", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(rootAt, "32px");
  for (const [locale, name] of [["fr", "Équilibré"], ["de", "Ausgewogen"]]) {
    await inLocale(page, locale);
    await page.goto("about:blank");
    await page.goto(`/#/chat/${convo.id}`);
    const chip = statusRow(page).locator("[data-way-chip]");
    await expect(chip).toHaveText(name);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
    const fit = await chip.evaluate((pill) => {
      // The text itself, which runs past its box where it cannot break.
      const range = document.createRange();
      range.selectNodeContents(pill.children[1]);
      const right = Math.max(...[...range.getClientRects()].map((line) => line.right));
      const chevron = pill.children[2].getBoundingClientRect();
      const box = pill.getBoundingClientRect();
      return { pill: Math.round(box.width), past: Math.round(right - chevron.left), out: Math.round(pill.scrollWidth - pill.clientWidth) };
    });
    expect(fit.past, `the word over its chevron in ${locale}, in a pill of ${fit.pill}px`).toBeLessThanOrEqual(0);
    expect(fit.out, `the word out of its pill in ${locale}`).toBeLessThanOrEqual(0);
  }
});

test("the chip row wraps rather than hide", async ({ page, request }) => {
  const long = await anAi(request, "Obsidienne R1 Distill Llama 70B Instruct", { context_own: 4096 });
  try {
    const convo = await story(request, long.id, "immersive", 6);
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { play_overrides: { reminders: "essential" } } });
    for (const [width, height] of [[390, 844], [360, 740], [320, 640]]) {
      await page.setViewportSize({ width, height });
      await page.goto(`/#/chat/${convo.id}`);
      await expect(chipOf(page)).toHaveText(/^Immersive · adjusted · rereads \d+ of 13$/);
      for (const said of await statusRow(page).locator(":scope > *").all()) {
        const edge = (await said.boundingBox())!;
        expect(edge.x, `something on the row starts off the screen at ${width}px`).toBeGreaterThanOrEqual(0);
        expect(edge.x + edge.width, `something on the row is off the screen at ${width}px`).toBeLessThanOrEqual(width);
      }
      expect(await misfits(page, "[data-status-row]"), `at ${width}px`).toEqual([]);
      await noSidewaysScroll(page);
    }
  } finally {
    await removeAi(request, long.id);
  }
});
