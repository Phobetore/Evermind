import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, inLocale, makeConversation, misfits, openPanel, rootAt, settled, t } from "./fixtures";

/**
 * The facts in the panel: a fact is corrected where it stands, a fact forgotten can be had back,
 * what the memory corrected says so and can be put back, and the facts sent with the last reply
 * are marked. On a phone first.
 */

const said = (key: string, vars?: Record<string, string | number>, locale = "en") =>
  t(`chat.panel.facts.${key}`, vars, locale);

type Fact = {
  id: string; content: string; source: string; is_pinned: boolean; previous_content: string | null;
  corrected_at: number | null; created_at: string; source_position: number;
};

const factsOf = async (request: APIRequestContext, id: string): Promise<Fact[]> =>
  (await request.get(`${API}/api/conversations/${id}/memories`)).json();

/** A conversation with one exchange and the two facts the mock's pass writes of it; `corrected`
 *  has a second pass correct the first of them. */
async function withFacts(request: APIRequestContext, { corrected = false } = {}) {
  const convo = await makeConversation(request);
  const remember = async () => expect((await request.post(
    `${API}/api/conversations/${convo.id}/memories/extract`, { timeout: 60_000 })).ok()).toBe(true);
  expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "First question." })).ok()).toBe(true);
  await remember();
  if (corrected) {
    expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "MOCK_CORRECTS" })).ok()).toBe(true);
    await remember();
  }
  return { convo, facts: await factsOf(request, convo.id) };
}

async function opened(page: Page, id: string, locale = "en") {
  await inLocale(page, locale);
  await page.goto(`/#/chat/${id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  return openPanel(page, locale);
}

/** What does not fit, in each part of the facts the panel draws that is there: the choice of what
 *  to show, the box a fact is corrected in, what a corrected fact said before, the words of a fact
 *  the memory corrected, the line under the list and the forgotten. Not the rows' icons, which a
 *  touch screen gives a reach wider than they are, on purpose. */
async function factsMisfit(page: Page): Promise<string[]> {
  const found: string[] = [];
  for (const part of ["[data-fact-chips]", "[data-fact-search]", "[data-fact-editor]", "[data-fact-before]",
    "[data-fact-words]:has(button[aria-expanded])", "[data-fact-forgotten]", "[data-facts-told]", "aside details"]) {
    if (await page.locator(part).count()) found.push(...(await misfits(page, part)).map((m) => `${part}: ${m}`));
  }
  return found;
}

test("a fact is corrected where it stands, and is the person's from then on", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { convo, facts: [first] } = await withFacts(request);
  const panel = await opened(page, convo.id);

  await panel.getByRole("button", { name: first.content, exact: true }).click();
  const box = panel.getByRole("textbox", { name: said("editLabel"), exact: true });
  await expect(box).toHaveValue(first.content);
  await expect(box).toBeFocused();
  // The caret at the end, where a correction most often adds.
  expect(await box.evaluate((b: HTMLTextAreaElement) => [b.selectionStart, b.selectionEnd]))
    .toEqual([first.content.length, first.content.length]);
  expect(await factsMisfit(page), "editing, at 390px").toEqual([]);
  await box.fill("Vane trusts the player.");
  await panel.getByRole("button", { name: t("common.save"), exact: true }).click();

  const fact = panel.getByRole("button", { name: "Vane trusts the player.", exact: true });
  await expect(fact).toBeVisible();
  await expect(box).toBeHidden();
  await expect(fact).toBeFocused();
  await expect(panel.getByText(said("yoursNow"), { exact: true })).toBeVisible();
  await expect(fact).toHaveAccessibleDescription(new RegExp(`${said("yoursNow")}$`));
  const saved = (await factsOf(request, convo.id)).find((f) => f.id === first.id)!;
  expect([saved.content, saved.source]).toEqual(["Vane trusts the player.", "user"]);

  // Escape lets go of what was typed, and the focus is back on the fact.
  await fact.click();
  await box.fill("Something else.");
  await box.press("Escape");
  await expect(box).toBeHidden();
  await expect(fact).toBeFocused();
  await expect(panel).toBeVisible();
  expect((await factsOf(request, convo.id)).find((f) => f.id === first.id)!.content).toBe("Vane trusts the player.");

  // And so does Cancel.
  await fact.click();
  await box.fill("Something else.");
  await panel.getByRole("button", { name: t("common.cancel"), exact: true }).click();
  await expect(box).toBeHidden();
  await expect(fact).toBeFocused();
});

test("a fact says the message it comes from, counted from the first as a person counts", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { convo } = await withFacts(request);
  // The opening, the question and the reply: the pass reads up to the third.
  const facts = await factsOf(request, convo.id);
  expect(facts.map((fact) => fact.source_position)).toContain(2);
  const panel = await opened(page, convo.id, "fr");
  for (const fact of facts.filter((each) => each.source_position > 0)) {
    const told = said("messageBadge", { number: fact.source_position + 1 }, "fr");
    const button = panel.getByRole("button", { name: fact.content, exact: true });
    await expect(button.getByText(told, { exact: true })).toBeVisible();
    await expect(button).toHaveAccessibleDescription(told);
  }
});

test("a fact forgotten can be had back for nine seconds, and from the forgotten after", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { convo, facts: [first, second] } = await withFacts(request);
  await page.clock.install();
  const panel = await opened(page, convo.id);
  const fact = panel.getByRole("button", { name: first.content, exact: true });
  // Said where the fact was, which is where the person is looking.
  const line = panel.locator("[data-fact-forgotten]").filter({ hasText: said("forgotten") });
  const undo = panel.getByRole("button", { name: said("undo"), exact: true });
  const forget = () => panel.getByRole("button", { name: said("forgetAriaLabel") }).first().click();
  await expect(fact).toBeVisible();

  await forget();
  await expect(fact).toBeHidden();
  await expect(line).toBeVisible();
  expect(await factsMisfit(page), "forgotten, at 390px").toEqual([]);
  await undo.click();
  await expect(fact).toBeVisible();
  await expect(line).toBeHidden();
  expect((await factsOf(request, convo.id)).map((f) => f.id).sort()).toEqual([first.id, second.id].sort());

  await forget();
  await expect(line).toBeVisible();
  await page.clock.runFor(8_500);
  await expect(undo).toBeVisible();
  await page.clock.runFor(1_000);
  await expect(undo).toBeHidden();

  // At the end of the list, folded: each forgotten fact with a way to put it back.
  const fold = panel.getByText(said("forgottenList", { count: 1 }), { exact: true });
  await fold.click();
  await expect(panel.getByText(first.content, { exact: true })).toBeVisible();
  expect(await factsMisfit(page), "the forgotten, at 390px").toEqual([]);
  await panel.getByRole("button", { name: said("putBack"), exact: true }).click();
  await expect(fact).toBeVisible();
  await expect(fold).toBeHidden();
  expect(await (await request.get(`${API}/api/conversations/${convo.id}/memories?forgotten=1`)).json()).toEqual([]);
});

/** A conversation with `count` facts written by hand, none pinned. */
async function withManyFacts(request: APIRequestContext, count: number) {
  const convo = await makeConversation(request);
  for (let n = 1; n <= count; n++) {
    await request.post(`${API}/api/conversations/${convo.id}/memories`, { data: { content: `Fact number ${n} of a long list.` } });
  }
  return convo;
}

test("the way back from a fact forgotten is where the fact was, on a small phone with a long list", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const convo = await withManyFacts(request, 15);
  const panel = await opened(page, convo.id, "de");
  // Where a person would touch it: in the middle of the screen, not at its edge.
  const forget = panel.getByRole("button", { name: said("forgetAriaLabel", undefined, "de") }).first();
  await forget.evaluate((button) => button.scrollIntoView({ block: "center" }));

  await forget.click();

  await expect(panel.getByRole("button", { name: "Fact number 1 of a long list.", exact: true })).toBeHidden();
  await expect(panel.getByRole("button", { name: said("undo", undefined, "de"), exact: true })).toBeInViewport();
  await expect(panel.getByRole("status").and(panel.locator("[data-facts-told]"))).toHaveText(said("forgotten", undefined, "de"));
  expect(await factsMisfit(page), "forgotten in place, at 320px in de").toEqual([]);
});

test("a fact forgotten and undone is back between its neighbours, with the focus, on a small phone", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const convo = await withManyFacts(request, 15);
  const listed = await factsOf(request, convo.id);
  // One written in the same second as the fact above it, as a pass writes several: only the order
  // the server keeps tells them apart.
  const at = [7, 8, 6, 9, 5, 10, 4, 11, 3, 12, 2, 13, 1].find((n) => listed[n].created_at === listed[n - 1].created_at)!;
  const target = listed[at];
  const panel = await opened(page, convo.id, "de");
  const words = panel.getByRole("button", { name: target.content, exact: true });
  const forget = panel.locator("[data-fact]").filter({ has: page.getByRole("button", { name: target.content, exact: true }) })
    .getByRole("button", { name: said("forgetAriaLabel", undefined, "de") });
  await forget.evaluate((button) => button.scrollIntoView({ block: "center" }));

  await forget.click();
  await panel.getByRole("button", { name: said("undo", undefined, "de"), exact: true }).click();

  await expect(panel.locator("[data-fact-words] button")).toHaveText(listed.map((f) => f.content));
  await expect(words).toBeFocused();
  await expect(words).toBeInViewport();
});

test("a fact put back from the forgotten stands where the server lists it, with the focus, on a small phone", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const convo = await withManyFacts(request, 15);
  const listed = await factsOf(request, convo.id);
  // One written in the same second as the fact above it: only the order the server keeps tells them apart.
  const at = [7, 8, 6, 9, 5, 10, 4, 11, 3, 12, 2, 13, 1].find((n) => listed[n].created_at === listed[n - 1].created_at)!;
  const target = listed[at];
  const other = listed[at + 1];
  const panel = await opened(page, convo.id, "de");
  const forget = (content: string) => panel.locator("[data-fact]")
    .filter({ has: page.getByRole("button", { name: content, exact: true }) })
    .getByRole("button", { name: said("forgetAriaLabel", undefined, "de") });
  // A second one forgotten after it: the way back in the list is that one's, not the first's.
  await forget(target.content).click();
  await forget(other.content).click();

  await panel.getByText(said("forgottenList", { count: 2 }, "de"), { exact: true }).click();
  await panel.getByRole("listitem").filter({ hasText: target.content })
    .getByRole("button", { name: said("putBack", undefined, "de"), exact: true }).click();

  const words = panel.getByRole("button", { name: target.content, exact: true });
  await expect(panel.locator("[data-fact-words] button"))
    .toHaveText(listed.filter((f) => f.id !== other.id).map((f) => f.content));
  await expect(words).toBeFocused();
  await expect(words).toBeInViewport();
});

test("a fact the memory corrected says so, shows what it said, and puts that back as the person's", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { convo, facts } = await withFacts(request, { corrected: true });
  const fact = facts.find((f) => f.previous_content)!;
  expect(fact, "the mock's second pass corrects a fact").toBeTruthy();
  const panel = await opened(page, convo.id);

  const badge = panel.getByRole("button", { name: said("correctedBadge", { number: fact.corrected_at! + 1 }), exact: true });
  await expect(badge).toHaveAttribute("aria-expanded", "false");
  await badge.click();
  await expect(badge).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByText(said("before", { text: fact.previous_content! }), { exact: true })).toBeVisible();
  expect(await factsMisfit(page), "corrected, at 390px").toEqual([]);

  await panel.getByRole("button", { name: said("putBack"), exact: true }).click();
  const back = panel.getByRole("button", { name: fact.previous_content!, exact: true });
  await expect(back).toBeVisible();
  await expect(badge).toBeHidden();
  await expect(panel.getByText(said("yoursNow"), { exact: true })).toBeVisible();
  const saved = (await factsOf(request, convo.id)).find((f) => f.id === fact.id)!;
  expect([saved.content, saved.source, saved.previous_content]).toEqual([fact.previous_content, "user", null]);
});

test("a fact put back to the words a later pass wrote again is listed once", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { convo, facts } = await withFacts(request, { corrected: true });
  const fact = facts.find((f) => f.previous_content)!;
  expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "Third question." })).ok()).toBe(true);
  expect((await request.post(`${API}/api/conversations/${convo.id}/memories/extract`, { timeout: 60_000 })).ok()).toBe(true);
  expect((await factsOf(request, convo.id)).filter((f) => f.content === fact.previous_content),
    "the third pass writes the old words again").toHaveLength(1);
  const panel = await opened(page, convo.id);

  await panel.getByRole("button", { name: said("correctedBadge", { number: fact.corrected_at! + 1 }), exact: true }).click();
  await panel.getByRole("button", { name: said("putBack"), exact: true }).click();

  await expect(panel.getByRole("button", { name: said("putBack"), exact: true })).toBeHidden();
  await expect(panel.getByRole("button", { name: fact.previous_content!, exact: true })).toHaveCount(1);
  expect((await factsOf(request, convo.id)).filter((f) => f.content === fact.previous_content)
    .map((f) => [f.id, f.source])).toEqual([[fact.id, "user"]]);
});

test("the facts sent with the last reply are marked, and can be shown alone @desktop", async ({ page, request }) => {
  const { convo } = await withFacts(request);
  // Theirs goes with every reply; the pass's two tell of turns the model still reads.
  const theirs = await (await request.post(`${API}/api/conversations/${convo.id}/memories`, {
    data: { content: "The lamp is never lit." },
  })).json();
  expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "Second question." })).ok()).toBe(true);
  const panel = await opened(page, convo.id);

  const mark = panel.getByRole("img", { name: said("sentMark"), exact: true });
  await expect(mark).toHaveCount(1);
  // Heard with the fact, by one who goes from fact to fact.
  await expect(panel.getByRole("button", { name: theirs.content, exact: true })).toHaveAccessibleDescription(said("sentMark"));
  const all = panel.getByRole("button", { name: said("showAll", { count: 3 }), exact: true });
  const sent = panel.getByRole("button", { name: said("showSent", { count: 1 }), exact: true });
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByRole("button", { name: said("forgetAriaLabel") })).toHaveCount(3);

  await sent.click();
  await expect(sent).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByRole("button", { name: said("forgetAriaLabel") })).toHaveCount(1);
  await expect(panel.getByRole("button", { name: theirs.content, exact: true })).toBeVisible();
  await all.click();
  await expect(panel.getByRole("button", { name: said("forgetAriaLabel") })).toHaveCount(3);
});

test("a conversation whose last reply names no facts has no marks and no choice of what to show", async ({ page, request }) => {
  const { convo } = await withFacts(request);
  // The reply as one written before replies named their facts.
  const messages = (await (await request.get(`${API}/api/conversations/${convo.id}`)).json()).messages;
  await page.route(`**/api/conversations/${convo.id}`, async (route) => {
    const read = await (await route.fetch()).json();
    for (const m of read.messages ?? []) delete m.meta?.context?.fact_ids;
    await route.fulfill({ json: read });
  });
  expect(messages.at(-1).meta.context.fact_ids).toEqual([]);
  const panel = await opened(page, convo.id);
  await expect(panel.getByRole("button", { name: said("forgetAriaLabel") })).toHaveCount(2);
  await expect(panel.getByRole("img", { name: said("sentMark"), exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: said("showAll", { count: 2 }), exact: true })).toHaveCount(0);
});

test("a fact added by hand is pinned, and the box stays in view with a way to see it on a long list", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const convo = await withManyFacts(request, 15);
  const panel = await opened(page, convo.id, "de");
  const de = (key: string) => said(key, undefined, "de");
  const input = panel.getByPlaceholder(de("addPlaceholder"));
  // At the bottom edge of the screen, as a phone leaves the box it brings up the keyboard for.
  await input.evaluate((box) => box.scrollIntoView({ block: "end" }));
  await input.fill("The bridge fell in the spring.");
  await input.press("Enter");

  // Pinned, it goes to the top of the list, far above: the box and what is said stay in view.
  const told = panel.getByRole("status").filter({ hasText: de("addedPinned") });
  await expect(told.getByRole("button", { name: de("showAdded"), exact: true })).toBeInViewport({ ratio: 1 });
  await expect(told).toBeInViewport({ ratio: 1 });
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(input).toBeFocused();
  const fact = panel.getByRole("button", { name: "The bridge fell in the spring.", exact: true });
  await expect(fact).not.toBeInViewport();
  expect(await factsMisfit(page), "added, at 320px in de").toEqual([]);

  await told.getByRole("button", { name: de("showAdded"), exact: true }).click();
  await expect(fact).toBeInViewport();
  await expect(fact).toBeFocused();
  const row = panel.locator("[data-fact]").filter({ has: page.getByRole("button", { name: "The bridge fell in the spring.", exact: true }) });
  await expect(row).toHaveAttribute("data-just-added", "");
  await expect(row.getByRole("button", { name: de("unpinTitle"), exact: true })).toBeVisible();
  await expect(row).not.toHaveAttribute("data-just-added", "", { timeout: 5_000 });
  const saved = (await factsOf(request, convo.id)).find((f) => f.content === "The bridge fell in the spring.")!;
  expect([saved.is_pinned, saved.source]).toEqual([true, "user"]);
});

test("a fact added while only the sent are shown is shown with all the others @desktop", async ({ page, request }) => {
  const { convo } = await withFacts(request);
  await request.post(`${API}/api/conversations/${convo.id}/memories`, { data: { content: "The lamp is never lit." } });
  expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "Second question." })).ok()).toBe(true);
  const panel = await opened(page, convo.id);
  await panel.getByRole("button", { name: said("showSent", { count: 1 }), exact: true }).click();

  const input = panel.getByPlaceholder(said("addPlaceholder"));
  await input.fill("The bridge fell in the spring.");
  await input.press("Enter");

  await expect(panel.getByRole("button", { name: said("showAll", { count: 4 }), exact: true })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: said("showAdded"), exact: true }).click();
  await expect(panel.getByRole("button", { name: "The bridge fell in the spring.", exact: true })).toBeInViewport();
});

test("the box a fact is added in is one line high beside its button, with a mouse as on a touch screen @desktop", async ({ page, request }) => {
  const convo = await makeConversation(request);
  const panel = await opened(page, convo.id);
  const box = panel.getByPlaceholder(said("addPlaceholder"), { exact: true });
  await expect(box).toBeVisible();
  // Once the panel has stopped rising into place (a phone's covers the story), and both at once: two
  // reads apart, the panel would have moved between them.
  await settled(page);
  const [field, button] = await panel.evaluate((aside, [placeholder, name]) => [
    [...aside.querySelectorAll("textarea")].find((el) => el.placeholder === placeholder)!,
    [...aside.querySelectorAll("button")].find((el) => el.getAttribute("aria-label") === name)!,
  ].map((el) => {
    const { y, height } = el.getBoundingClientRect();
    return { y, height };
  }), [said("addPlaceholder"), said("addAriaLabel")]);
  expect(Math.abs(button.y + button.height / 2 - (field.y + field.height / 2)), "not on one row").toBeLessThan(1);
  expect(field.height, "the box is taller than its button").toBeLessThanOrEqual(button.height + 1);
  // Under the height of two lines, which a box of text would have, and its button with it.
  const twoLines = await box.evaluate((el) => {
    const style = getComputedStyle(el);
    const sides = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"] as const;
    return 2 * parseFloat(style.lineHeight) + sides.reduce((sum, side) => sum + parseFloat(style[side]), 0);
  });
  expect(field.height, "the box is as high as two lines").toBeLessThan(twoLines);
});

/** The field that finds a fact among many, by the name a person hears for it. */
const searchOf = (panel: Locator, locale = "en") =>
  panel.getByRole("searchbox", { name: said("search", undefined, locale), exact: true });

/** A conversation with `filler` facts written by hand, then these, none pinned. */
async function withFactsAmong(request: APIRequestContext, filler: number, contents: string[]) {
  const convo = await withManyFacts(request, filler);
  for (const content of contents) {
    await request.post(`${API}/api/conversations/${convo.id}/memories`, { data: { content } });
  }
  return convo;
}

const ACCENTED = ["Éloïse garde la clé du phare.", "Frère Anselme ment au sujet de la cloche.", "Le cœur de la forêt est interdit."];

test("among 150 facts, the field finds one whatever its accents, and emptied gives the list back", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const convo = await withFactsAmong(request, 147, ACCENTED);
  const panel = await opened(page, convo.id, "fr");
  const search = searchOf(panel, "fr");
  const words = panel.locator("[data-fact-words] button");
  await expect(panel.locator("[data-fact]")).toHaveCount(150);

  await search.fill("eloise");
  await expect(words).toHaveText([ACCENTED[0]]);
  await search.fill("FRERE ANSELME");
  await expect(words).toHaveText([ACCENTED[1]]);
  await search.fill("coeur");
  await expect(words).toHaveText([ACCENTED[2]]);
  expect(await factsMisfit(page), "found, at 390px in fr").toEqual([]);

  // Nothing found is said, with what was sought.
  await search.fill("licorne");
  await expect(panel.locator("[data-fact]")).toHaveCount(0);
  await expect(panel.getByRole("status").filter({ hasText: said("noMatch", { text: "licorne" }, "fr") })).toBeVisible();

  await search.fill("");
  await expect(panel.locator("[data-fact]")).toHaveCount(150);
  await expect(panel.getByText(said("noMatch", { text: "licorne" }, "fr"))).toHaveCount(0);
});

test("the field comes past 20 facts, and a fact added, corrected or put back that it would hide empties it", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const convo = await withManyFacts(request, 20);
  const panel = await opened(page, convo.id);
  const search = searchOf(panel);
  await expect(panel.locator("[data-fact]")).toHaveCount(20);
  await expect(search).toHaveCount(0);

  const input = panel.getByPlaceholder(said("addPlaceholder"));
  await input.fill("The bridge fell in the spring.");
  await input.press("Enter");
  await expect(search).toBeVisible();

  // Found by the field, forgotten, undone: it is still found, the field kept.
  await search.fill("number 7 of");
  await expect(panel.locator("[data-fact-words] button")).toHaveText(["Fact number 7 of a long list."]);
  await panel.getByRole("button", { name: said("forgetAriaLabel") }).click();
  await panel.getByRole("button", { name: said("undo"), exact: true }).click();
  await expect(panel.locator("[data-fact-words] button")).toHaveText(["Fact number 7 of a long list."]);
  await expect(search).toHaveValue("number 7 of");

  // A fact added that the field would hide empties it, to be seen with the others.
  await input.fill("The ferry runs at dawn.");
  await input.press("Enter");
  await expect(search).toHaveValue("");
  await expect(panel.locator("[data-fact]")).toHaveCount(22);

  // A fact corrected out of what the field holds stays in sight, the field emptied.
  await search.fill("ferry");
  await panel.getByRole("button", { name: "The ferry runs at dawn.", exact: true }).click();
  await panel.getByRole("textbox", { name: said("editLabel"), exact: true }).fill("The boat runs at dawn.");
  await panel.getByRole("button", { name: t("common.save"), exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(panel.getByRole("button", { name: "The boat runs at dawn.", exact: true })).toBeFocused();

  // A fact put back from the forgotten that the field would hide empties it too.
  await search.fill("bridge");
  await panel.getByRole("button", { name: said("forgetAriaLabel") }).click();
  await search.fill("number 3 of");
  await panel.getByText(said("forgottenList", { count: 1 }), { exact: true }).click();
  await panel.getByRole("listitem").filter({ hasText: "The bridge fell in the spring." })
    .getByRole("button", { name: said("putBack"), exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(panel.getByRole("button", { name: "The bridge fell in the spring.", exact: true })).toBeFocused();

  // Down to 20 facts, the field stays while the panel is open, emptied too, with the focus of the
  // one typing in it.
  await search.fill("bridge");
  await panel.getByRole("button", { name: said("forgetAriaLabel") }).click();
  await search.fill("boat");
  await panel.getByRole("button", { name: said("forgetAriaLabel") }).click();
  await expect(panel.locator("[data-fact]")).toHaveCount(0);
  await expect(search).toBeVisible();
  await search.press("ControlOrMeta+a");
  await search.press("Backspace");
  await expect(panel.locator("[data-fact]")).toHaveCount(20);
  await expect(search).toBeFocused();
  // Left for the list, it stays: going, it would pull the list up under a finger.
  await search.press("Tab");
  await expect(search).not.toBeFocused();
  await expect(search).toBeVisible();

  // Opened again on 20 facts, the panel has no field.
  await page.reload();
  await expect(page.locator("textarea").first()).toBeVisible();
  const again = await openPanel(page);
  await expect(again.locator("[data-fact]")).toHaveCount(20);
  await expect(searchOf(again)).toHaveCount(0);
});

test("the field finds among what the chosen chip shows, and says none holds the words only when none does", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // The pass's two facts tell of turns the model still reads, so the next reply goes without them;
  // the 20 written by hand go with it.
  const { convo, facts } = await withFacts(request);
  for (let n = 1; n <= 20; n++) {
    await request.post(`${API}/api/conversations/${convo.id}/memories`, { data: { content: `Fact number ${n} of a long list.` } });
  }
  expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "Second question." })).ok()).toBe(true);
  const crypt = facts.find((f) => f.content.includes("crypt"))!;
  const panel = await opened(page, convo.id);
  const search = searchOf(panel);
  const words = panel.locator("[data-fact-words] button");
  const all = panel.getByRole("button", { name: said("showAll", { count: 22 }), exact: true });
  const sent = panel.getByRole("button", { name: said("showSent", { count: 20 }), exact: true });

  await sent.click();
  await search.fill("number 7 of");
  await expect(words).toHaveText(["Fact number 7 of a long list."]);

  // Only a fact the reply went without holds these: the pressed chip is what hides it, and says so.
  await search.fill("crypt");
  await expect(panel.locator("[data-fact]")).toHaveCount(0);
  await expect(sent).toHaveAttribute("aria-pressed", "true");
  await expect(panel.locator("[data-fact-search]").getByRole("status")).toBeEmpty();

  await all.click();
  await expect(panel.locator("[data-fact]")).toHaveCount(1);
  await expect(panel.getByRole("button", { name: crypt.content, exact: true })).toBeVisible();
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the field that finds a fact, and what it says when it finds none, fit a phone in ${locale}`, async ({ page, request }) => {
    const convo = await withFactsAmong(request, 20, ACCENTED);
    // A reply, so that the choice of what to show is drawn beside the field.
    expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "First question." })).ok()).toBe(true);
    await inLocale(page, locale);
    for (const [width, height, root] of [[390, 844, ""], [320, 640, "32px"]] as const) {
      await page.setViewportSize({ width, height });
      if (root) await page.addInitScript(rootAt, root);
      await page.goto(`/#/chat/${convo.id}`);
      // The second time the address is the same: only a reload runs the larger root.
      await page.reload();
      await expect(page.locator("textarea").first()).toBeVisible();
      const panel = await openPanel(page, locale);
      if (root) expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
      const search = searchOf(panel, locale);
      await expect(panel.locator("[data-fact-chips]")).toBeVisible();
      await search.fill("Unwahrscheinlichkeitsdrive");
      await expect(panel.getByRole("status").filter({ hasText: said("noMatch", { text: "Unwahrscheinlichkeitsdrive" }, locale) })).toBeVisible();
      expect(await factsMisfit(page), `at ${width}px in ${locale}`).toEqual([]);
      const box = (await search.boundingBox())!;
      expect(box.x + box.width, `the field at ${width}px in ${locale}`).toBeLessThanOrEqual(width);
    }
  });
}

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the facts, corrected, forgotten, marked and being edited, fit a small phone in ${locale}`, async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const { convo, facts } = await withFacts(request, { corrected: true });
    expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "Third question." })).ok()).toBe(true);
    const corrected = facts.find((f) => f.previous_content)!;
    const other = facts.find((f) => !f.previous_content)!;
    const panel = await opened(page, convo.id, locale);
    await expect(panel.getByText(said("description", undefined, locale), { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: said("showAll", { count: facts.length }, locale), exact: true })).toBeVisible();
    expect(await factsMisfit(page), `listed, at 320px in ${locale}`).toEqual([]);

    await panel.getByRole("button", { name: said("correctedBadge", { number: corrected.corrected_at! + 1 }, locale), exact: true }).click();
    await expect(panel.getByRole("button", { name: said("putBack", undefined, locale), exact: true })).toBeVisible();
    expect(await factsMisfit(page), `corrected, at 320px in ${locale}`).toEqual([]);

    await panel.getByRole("button", { name: other.content, exact: true }).click();
    await expect(panel.getByRole("textbox", { name: said("editLabel", undefined, locale), exact: true })).toBeVisible();
    expect(await factsMisfit(page), `editing, at 320px in ${locale}`).toEqual([]);
    await page.keyboard.press("Escape");

    await panel.getByRole("button", { name: said("forgetAriaLabel", undefined, locale) }).first().click();
    await expect(panel.getByRole("button", { name: said("undo", undefined, locale), exact: true })).toBeVisible();
    await panel.getByText(said("forgottenList", { count: 1 }, locale), { exact: true }).click();
    expect(await factsMisfit(page), `forgotten, at 320px in ${locale}`).toEqual([]);
  });
}

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the heading of the facts is one line on a small phone, its buttons under it when they do not fit beside it, in ${locale}`, async ({ page, request }) => {
    const { convo, facts } = await withFacts(request);
    await inLocale(page, locale);
    for (const [width, height, root] of [[320, 640, ""], [390, 844, ""], [320, 640, "32px"]] as const) {
      await page.setViewportSize({ width, height });
      if (root) await page.addInitScript(rootAt, root);
      await page.goto(`/#/chat/${convo.id}`);
      // The address may be the same as before: only a reload runs the larger root.
      await page.reload();
      await expect(page.locator("textarea").first()).toBeVisible();
      const panel = await openPanel(page, locale);
      if (root) expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
      const title = panel.locator("span.ui-label", { hasText: `${said("title", undefined, locale)} (${facts.length})` });
      await expect(title).toBeVisible();
      // Its lines, and whether its words alone, unbroken, have room in the row it heads.
      const { lines, fits } = await title.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0);
        const long = rects.reduce((sum, r) => sum + r.width, 0);
        return { lines: new Set(rects.map((r) => Math.round(r.top))).size, fits: long <= el.parentElement!.clientWidth };
      });
      if (fits) expect(lines, `the heading's lines at ${width}px${root && ` with a ${root} root`} in ${locale}`).toBe(1);
      const row = await title.evaluate((el) => {
        el.parentElement!.setAttribute("data-facts-heading-probe", "");
        return "[data-facts-heading-probe]";
      });
      expect(await misfits(page, row), `the heading's row at ${width}px in ${locale}`).toEqual([]);
    }
  });
}

for (const locale of ["en", "fr", "de", "es"]) {
  test(`what a corrected fact said before, and the button that puts it back, fit a small phone with very large text, in ${locale}`, async ({ page, request }) => {
    const { convo, facts } = await withFacts(request, { corrected: true });
    const corrected = facts.find((f) => f.previous_content)!;
    await inLocale(page, locale);
    // Once set, the larger root stays for every load after: it comes last.
    for (const [width, height, root] of [[390, 844, ""], [320, 640, "32px"]] as const) {
      await page.setViewportSize({ width, height });
      if (root) await page.addInitScript(rootAt, root);
      await page.goto(`/#/chat/${convo.id}`);
      // The address may be the same as before: only a reload runs the larger root.
      await page.reload();
      await expect(page.locator("textarea").first()).toBeVisible();
      const panel = await openPanel(page, locale);
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root || "16px");
      await panel.getByRole("button", { name: said("correctedBadge", { number: corrected.corrected_at! + 1 }, locale), exact: true }).click();
      const back = panel.getByRole("button", { name: said("putBack", undefined, locale), exact: true });
      await expect(back).toBeVisible();
      await back.scrollIntoViewIfNeeded();
      // The panel scrolls, taller than the screen: every text in it reads as hidden by that box.
      // What runs out of its button, or a word broken, is found before the search reaches it.
      const found = (await misfits(page, "[data-fact-before]", { words: true, syllables: true }))
        .filter((line) => !line.endsWith("are hidden by their box"));
      expect(found, `at ${width}px${root && ` with a ${root} root`} in ${locale}`).toEqual([]);
    }
  });
}

for (const locale of ["en", "fr", "de", "es"]) {
  // A placeholder cannot be scrolled: what its box has no room for is never read.
  test(`the box a fact is added in says what it is for whole, its button under it on a small phone with very large text, in ${locale}`, async ({ page, request }) => {
    const convo = await makeConversation(request);
    await inLocale(page, locale);
    const placeholder = said("addPlaceholder", undefined, locale);
    for (const [width, height, root] of [[390, 844, ""], [320, 640, "32px"]] as const) {
      await page.setViewportSize({ width, height });
      if (root) await page.addInitScript(rootAt, root);
      await page.goto(`/#/chat/${convo.id}`);
      // The second time the address is the same: only a reload runs the larger root.
      await page.reload();
      await expect(page.locator("textarea").first()).toBeVisible();
      const panel = await openPanel(page, locale);
      if (root) expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
      const box = panel.getByPlaceholder(placeholder, { exact: true });
      const add = panel.getByRole("button", { name: said("addAriaLabel", undefined, locale), exact: true });
      await box.scrollIntoViewIfNeeded();
      const cut = async () => (await misfits(page, "aside:has(textarea)", { words: true }))
        .filter((line) => line.startsWith(`the placeholder "${placeholder.slice(0, 40)}"`));
      await expect.poll(cut, `at ${width}px`).toEqual([]);
      const [field, button] = [(await box.boundingBox())!, (await add.boundingBox())!];
      expect(Math.min(button.width, button.height), `the button's target at ${width}px`).toBeGreaterThanOrEqual(44);
      if (root) {
        expect(button.y, "the button is not under the box").toBeGreaterThanOrEqual(field.y + field.height);
        const row = await box.evaluate((el) => el.parentElement!.getBoundingClientRect().width);
        expect(field.width, "the box does not take the whole row").toBeGreaterThanOrEqual(row - 1);
      } else {
        // Beside it, as they always were, the box as high as one line.
        expect(Math.abs(button.y + button.height / 2 - (field.y + field.height / 2)), "not on one row").toBeLessThan(1);
        expect(button.x, "the button is not beside the box").toBeGreaterThanOrEqual(field.x + field.width);
        expect(field.height, "the box is taller than a line").toBeLessThanOrEqual(button.height + 1);
        // Its line in its middle, as a box of one line draws it.
        const off = await box.evaluate((el) => {
          const style = getComputedStyle(el);
          const room = el.getBoundingClientRect().height - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth);
          return Math.abs(parseFloat(style.paddingTop) - (room - parseFloat(style.lineHeight)) / 2);
        });
        expect(off, "its line is not in its middle").toBeLessThan(1);
      }
    }
  });
}
