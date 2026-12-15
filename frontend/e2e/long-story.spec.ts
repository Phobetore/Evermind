import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { conversationWithReply, inLocale, misfits, replyEnds, rootAt, stopTurn, t } from "./fixtures";

/** A long story, gone through: opened at its end, at a message (?at=), at its start, searched. */

type Seeded = {
  id: string; role: string; position: number; content: string; variants: string[]; active_index: number;
  meta: Record<string, unknown>;
};

/** A conversation of the server's, whose reads the page is given with 201 messages in place of its
 *  own, or `length`: the greeting and 200 more, as a story played for weeks. Its words are `said(i)`. */
async function longStory(page: Page, request: APIRequestContext, said = (i: number) => `Message ${i}.`, length = 201) {
  const convo = await conversationWithReply(request);
  const many = Array.from({ length }, (_, i) => ({
    ...convo.messages[0], id: `m${i}`, role: i % 2 ? "user" : "assistant", position: i,
    meta: i === 0 ? { greeting: true } : {}, variants: [said(i)], content: said(i), active_index: 0,
  }));
  await page.route(`**/api/conversations/${convo.id}`, (route) => route.fulfill({ json: { ...convo, messages: many } }));
  return { id: convo.id as string, many: many as Seeded[] };
}

/** Words over several lines on a phone, with an action in italics: the story is the first page to ask
 *  for that face, so the fonts come in after it is drawn, and every message changes height then. */
const lengthy = (i: number) =>
  `*She turns the page slowly and reads every line of it twice, frowning at the margins.* Message ${i} goes on a while, so that it takes several lines on a phone.`;

/** A greeting of several lines on any screen. */
const WELCOME =
  "The inn at the edge of the marsh lights its lamps early. Every traveller who comes in out of the rain is asked their name twice, once at the door and once at the fire, and nobody says why.";

/** A character's name that leaves a message's four buttons no room beside it on a phone 390 pixels
 *  wide, and room for three: its buttons go under it, and come back beside it while a reply is being
 *  written, which hides Branch. */
const ROOMY_NAME = "Captain Isolde Marr";

/** A conversation of the server's, `slowly` answered unless said otherwise, whose reads come with 200
 *  earlier messages before its own: what is sent and written in it is the server's, at the end of a
 *  long story. Their words are `said(i)`; the character is called `name`, if one is given. */
async function behindALongStory(
  page: Page,
  request: APIRequestContext,
  { said = (i: number) => `Earlier ${i}.`, name, slowly = true }: { said?: (i: number) => string; name?: string; slowly?: boolean } = {},
) {
  const convo = await conversationWithReply(request, { slowly });
  const earlier = Array.from({ length: 200 }, (_, i) => ({
    ...convo.messages[0], id: `e${i}`, role: i % 2 ? "user" : "assistant", position: i - 200,
    meta: {}, variants: [said(i)], content: said(i), active_index: 0,
  }));
  await page.route(`**/api/conversations/${convo.id}`, async (route) => {
    const response = await route.fetch();
    const real = await response.json();
    const character = name ? { ...real.character, name } : real.character;
    await route.fulfill({ response, json: { ...real, character, messages: [...earlier, ...real.messages] } });
  });
  return { id: convo.id as string };
}

// A read of the conversation still on its way as a test ends is let go, not failed on.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const message = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);
const browse = (page: Page, locale = "en") => page.getByRole("button", { name: t("chat.browse", undefined, locale), exact: true });
const toStart = (page: Page, locale = "en") => page.getByRole("button", { name: t("chat.toStart", undefined, locale), exact: true });
const toEnd = (page: Page, locale = "en") => page.getByRole("button", { name: t("chat.toEnd", undefined, locale), exact: true });
const searchOpener = (page: Page, locale = "en") =>
  page.getByRole("button", { name: t("chat.search.open", undefined, locale), exact: true });
const searchBar = (page: Page) => page.getByRole("search");
const field = (page: Page) => searchBar(page).getByRole("searchbox");
const said = (page: Page) => searchBar(page).getByRole("status");
const earlier = (page: Page) => page.getByRole("button", { name: t("chat.showEarlier"), exact: true });
const later = (page: Page, locale = "en") => page.getByRole("button", { name: t("chat.showLater", undefined, locale), exact: true });

/** How many lines a control's words take. */
const linesOf = (control: Locator) => control.evaluate((el) => {
  const words = document.createRange();
  words.selectNodeContents(el);
  return new Set([...words.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
});

/** Where a message stands on the screen, to the pixel. */
const topOf = async (page: Page, id: string) => Math.round((await message(page, id).boundingBox())!.y);

/** The buttons drawn over the part of the lit message the story shows, outside the message: what
 *  hides the find from the person looking for it. */
const overTheFind = (page: Page) => page.evaluate(() => {
  const lit = document.querySelector<HTMLElement>("[data-found]");
  if (!lit) return ["no message is lit"];
  const story = document.querySelector("[data-story]")!.getBoundingClientRect();
  const box = lit.getBoundingClientRect();
  const top = Math.max(box.top, story.top);
  const bottom = Math.min(box.bottom, story.bottom);
  return [...document.querySelectorAll<HTMLElement>("button")]
    .filter((button) => {
      if (lit.contains(button)) return false;
      const over = button.getBoundingClientRect();
      return over.width > 0 && over.bottom > top && over.top < bottom && over.right > box.left && over.left < box.right;
    })
    .map((button) => button.textContent?.trim() || button.getAttribute("aria-label") || "a button");
});

/** How many names the story draws outside its messages: the reply being written, which has no message yet. */
const beingWritten = (page: Page) =>
  page.locator("[data-story] .chat-name").evaluateAll((names) => names.filter((name) => !name.closest("[data-message-id]")).length);

/** Two frames drawn: what the page does once a change is laid out has been done. */
const drawn = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

/** How far under the story's top a message's top stands, once the page's fonts are in and drawn. */
async function belowTheTop(page: Page, id: string) {
  await page.evaluate(() => document.fonts.ready);
  await drawn(page);
  return Math.round((await message(page, id).boundingBox())!.y - (await page.locator("[data-story]").boundingBox())!.y);
}

/** Scrolls the story so that a message's top is at its top, as someone reading it would, the fonts in. */
async function readAtTop(page: Page, id: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.locator("[data-story]").evaluate((story, id) => {
    const read = story.querySelector(`[data-message-id="${id}"]`)!;
    story.scrollTop += read.getBoundingClientRect().top - story.getBoundingClientRect().top;
  }, id);
  await drawn(page);
}

test("a long story opens at its end, and its first message is one choice of the header's menu away", async ({ page, request }) => {
  // A greeting longer than the messages after it, as most are: the start, drawn, is taller than the
  // end was, and the story's text changes height under the view the page has just put there.
  const { id } = await longStory(page, request, (i) => (i ? `Message ${i}.` : WELCOME));
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "m200")).toBeInViewport();
  await expect(message(page, "m0")).toHaveCount(0);
  await expect(toEnd(page)).toHaveCount(0);

  await browse(page).click();
  await expect(browse(page)).toHaveAttribute("aria-expanded", "true");
  // A touch anywhere else closes it.
  await page.locator("[data-story]").click({ position: { x: 8, y: 8 } });
  await expect(browse(page)).toHaveAttribute("aria-expanded", "false");
  await expect(toStart(page)).toHaveCount(0);

  await browse(page).click();
  await toStart(page).click();
  // The choice gone with the menu, the focus is back on its button rather than nowhere.
  await expect(browse(page)).toBeFocused();

  await expect(message(page, "m0")).toBeInViewport();
  await expect(earlier(page)).toHaveCount(0);
  // The window has an end short of the story's: what follows it is one touch away, and so is the end.
  await expect(message(page, "m200")).toHaveCount(0);
  await expect(toEnd(page)).toBeVisible();
  // Once the story's text has changed height under the view, the start is still whole: its top padding in sight.
  await page.evaluate(() => document.fonts.ready);
  await drawn(page);
  expect(await page.locator("[data-story]").evaluate((story) => story.scrollTop), "the start went up past the story's top").toBe(0);
  await later(page).scrollIntoViewIfNeeded();
  const place = await topOf(page, "m99");
  await later(page).click();
  await expect(message(page, "m150")).toHaveCount(1);
  expect(Math.abs((await topOf(page, "m99")) - place), "the place being read moved").toBeLessThan(2);

  await toEnd(page).click();
  await expect(message(page, "m200")).toBeInViewport();
  await expect(toEnd(page)).toHaveCount(0);
  await expect(later(page)).toHaveCount(0);
});

test("the following messages that bring in the end come under the place being read, and nothing drawn above it goes", async ({
  page, request,
}) => {
  const { id } = await longStory(page, request, undefined, 150);
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "m149")).toBeInViewport();
  await browse(page).click();
  await toStart(page).click();
  await expect(message(page, "m0")).toBeInViewport();
  // At the window's foot, reading: the fifty messages that end the story come below.
  await later(page).scrollIntoViewIfNeeded();
  const place = await topOf(page, "m99");
  await later(page).click();
  await expect(later(page)).toHaveCount(0);
  await expect(message(page, "m149")).toHaveCount(1);
  await drawn(page);
  await expect(message(page, "m0"), "the start went from above the place being read").toHaveCount(1);
  expect(Math.abs((await topOf(page, "m99")) - place), "the place being read moved").toBeLessThan(2);
});

test("from the keyboard the header's menu opens on its first choice, and Escape, or Tab past it, closes it", async ({ page, request }) => {
  const { id } = await longStory(page, request);
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "m200")).toBeInViewport();
  await browse(page).focus();
  await page.keyboard.press("Enter");
  await expect(toStart(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(toStart(page)).toHaveCount(0);
  await expect(browse(page)).toBeFocused();

  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(searchOpener(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(searchOpener(page)).toHaveCount(0);
  await expect(browse(page)).toHaveAttribute("aria-expanded", "false");
});

test("an address with ?at= opens the story at that message, lit a moment; one the story does not have opens it at its end", async ({
  page, request,
}) => {
  const { id } = await longStory(page, request);
  await page.goto(`/#/chat/${id}?at=3`);
  const third = message(page, "m3");
  await expect(third).toBeInViewport();
  await expect(third).toHaveAttribute("data-found");
  await expect(third, "it stays lit").not.toHaveAttribute("data-found", { timeout: 6_000 });
  await expect(toEnd(page)).toBeVisible();
  // Back at the end, the address no longer names the message: a reload opens the story there.
  await toEnd(page).click();
  await expect(message(page, "m200")).toBeInViewport();
  await expect(page).not.toHaveURL(/[?&]at=/);

  // Asked again in the same page, as a link to another of its messages would.
  await page.goto(`/#/chat/${id}?at=999`);
  await expect(message(page, "m200")).toBeInViewport();
  await expect(toEnd(page)).toHaveCount(0);
});

// A phone reloads a tab it dropped: once the page went to the start or to a find, the address no
// longer names the message it opened at, nor the words the search of the list found in it.
test("an address with ?at= is let go once the page goes to the start or to a find, with its words", async ({ page, request }) => {
  const { id } = await longStory(page, request);
  const atThird = `/#/chat/${id}?${new URLSearchParams({ at: "3", q: "message 3" })}`;
  await page.goto(atThird);
  await expect(message(page, "m3")).toHaveAttribute("data-found");
  await browse(page).click();
  await toStart(page).click();
  await expect(message(page, "m0")).toBeInViewport();
  await expect(page, "the start kept the address").not.toHaveURL(/[?&](at|q)=/);

  await page.goto(atThird);
  await expect(message(page, "m3")).toBeInViewport();
  await browse(page).click();
  await searchOpener(page).click();
  await field(page).fill("message 150.");
  await expect(message(page, "m150")).toBeInViewport();
  await expect(page, "a find kept the address").not.toHaveURL(/[?&](at|q)=/);
});

// The first time a tab draws a story, its fonts come in after the view is placed: the fifty messages
// above lose hundreds of pixels between them, which must not carry the message off the screen.
for (const way of ["from the list", "loaded afresh"]) {
  test(`an address with ?at= ${way} keeps its message at the top of the story once the fonts are in`, async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { id } = await longStory(page, request, lengthy);
    if (way === "from the list") {
      await page.goto("/#/chat");
      await expect(page.locator(`a[href="#/chat/${id}"]`)).toBeVisible();
      await page.evaluate((to) => {
        location.hash = to;
      }, `/chat/${id}?at=120`);
    } else await page.goto(`/#/chat/${id}?at=120`);
    await expect(message(page, "m120")).toHaveAttribute("data-found");
    // The page puts it 16 pixels under the story's top, and there it stays.
    const below = await belowTheTop(page, "m120");
    expect(below, "the message went up to the story's top").toBeGreaterThanOrEqual(8);
    expect(below, "the message went down the story").toBeLessThanOrEqual(24);
  });
}

test("a search finds in the story whatever its accents, in the version shown, counts, goes from one to the next, and Escape closes it", async ({
  page, request,
}) => {
  const words = (i: number) => (i === 10 ? "Éloïse lit the lamp." : i === 120 ? "*Eloise* waits." : i === 190 ? "ÉLOÏSE!" : `Message ${i}.`);
  const { id, many } = await longStory(page, request, words);
  // Another version of a message holds the name; the one shown does not.
  many[50].variants = ["Éloïse again.", "Nothing here."];
  many[50].active_index = 1;
  many[50].content = "Nothing here.";
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "m200")).toBeInViewport();

  await browse(page).click();
  await searchOpener(page).click();
  await expect(field(page)).toBeFocused();
  await field(page).fill("eloise");
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 1, count: 3 }));
  await expect(message(page, "m10")).toBeInViewport();
  await expect(message(page, "m10")).toHaveAttribute("data-found");

  const next = searchBar(page).getByRole("button", { name: t("chat.search.next"), exact: true });
  const previous = searchBar(page).getByRole("button", { name: t("chat.search.previous"), exact: true });
  await next.click();
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 2, count: 3 }));
  await expect(message(page, "m120")).toBeInViewport();
  // Shift+Enter goes back, Enter on.
  await field(page).press("Shift+Enter");
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 1, count: 3 }));
  await expect(message(page, "m10")).toBeInViewport();
  await field(page).press("Enter");
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 2, count: 3 }));
  await field(page).press("Enter");
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 3, count: 3 }));
  await expect(message(page, "m190")).toBeInViewport();
  await next.click();
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 1, count: 3 }));
  await previous.click();
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 3, count: 3 }));

  await field(page).fill("nobody at all");
  await expect(said(page)).toHaveText(t("chat.search.none"));
  await expect(next).toBeDisabled();

  await field(page).press("Escape");
  await expect(searchBar(page)).toHaveCount(0);
  await expect(browse(page)).toBeFocused();
});

test("a find among the messages drawn moves the view to it, not the window", async ({ page, request }) => {
  const { id } = await longStory(page, request);
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "m200")).toBeInViewport();
  const first = page.locator("[data-message-id]").first();
  await expect(first).toHaveAttribute("data-message-id", "m101");

  await browse(page).click();
  await searchOpener(page).click();
  await field(page).fill("message 150.");
  await expect(said(page)).toHaveText(t("chat.search.count", { index: 1, count: 1 }));
  await expect(message(page, "m150")).toBeInViewport();
  await expect(message(page, "m150")).toHaveAttribute("data-found");
  await expect(first, "the window moved").toHaveAttribute("data-message-id", "m101");
});

test("what is said under the story's last message, a reply failed elsewhere or a branch's end, is drawn only with the end", async ({
  page, request,
}) => {
  for (const { unanswered, said } of [
    // The reply did not come.
    { unanswered: true, said: page.getByRole("alert").filter({ hasText: t("chat.errors.noReply") }) },
    // The model could not be reached.
    { unanswered: { kind: "unreachable", message: "" }, said: page.getByRole("alert").filter({ hasText: t("chat.modelSilent.title") }) },
    // A branch that ends on the person's message, its reply waiting.
    { unanswered: { kind: "branch_end", message: "" }, said: page.locator("[data-branch-end]") },
  ]) {
    const { id, many } = await longStory(page, request);
    many[200].role = "user";
    many[200].meta = { unanswered };
    await page.goto(`/#/chat/${id}`);
    await expect(message(page, "m200")).toBeInViewport();
    await expect(said, `${JSON.stringify(unanswered)} at the end`).toBeVisible();

    await browse(page).click();
    await toStart(page).click();
    await expect(message(page, "m0")).toBeInViewport();
    await expect(said, `${JSON.stringify(unanswered)} under message 99`).toHaveCount(0);
  }
});

test("a message sent from the start of a long story brings the page back to its end", async ({ page, request }) => {
  const { id } = await behindALongStory(page, request);
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "e150")).toHaveCount(1);
  await browse(page).click();
  await toStart(page).click();
  await expect(message(page, "e0")).toBeInViewport();

  await page.locator("textarea").last().fill("Sent from the start.");
  await page.locator('button[title="Send"]').click();
  const sent = page.locator("[data-message-id]", { hasText: "Sent from the start." });
  await expect(sent).toBeInViewport();
  await expect(toEnd(page)).toHaveCount(0);
  await stopTurn(request, id);
});

test("played at its end, a long story keeps to its last hundred messages drawn as turns come", async ({ page, request }) => {
  const { id } = await behindALongStory(page, request, { slowly: false });
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "e150")).toHaveCount(1);
  const drawnMessages = page.locator("[data-message-id]");
  await expect(drawnMessages).toHaveCount(100);
  for (const words of ["One more.", "Two more.", "Three more."]) {
    const ends = replyEnds(page, id);
    await page.locator("textarea").last().fill(words);
    await page.locator('button[title="Send"]').click();
    await ends;
  }
  await expect(page.locator("[data-message-id]", { hasText: "Three more." })).toBeInViewport();
  await expect(drawnMessages).toHaveCount(100);
});

// A phone reloads a tab it dropped in the background: the story opens where it is played, not at the
// message an address once named.
test("an address with ?at= is let go once the person plays on, so that a reload opens the story at its end", async ({ page, request }) => {
  const { id } = await behindALongStory(page, request);
  await page.goto(`/#/chat/${id}?at=0`);
  await expect(page.locator("[data-found]")).toHaveCount(1);

  await page.locator("textarea").last().fill("Played on.");
  await page.locator('button[title="Send"]').click();
  await expect(page.locator("[data-message-id]", { hasText: "Played on." })).toBeInViewport();
  await expect(page).not.toHaveURL(/[?&]at=/);
  await stopTurn(request, id);

  await page.reload();
  await expect(page.locator("[data-message-id]").last()).toBeInViewport();
  // Counted at once: a message lit by the address goes dark again in a moment.
  expect(await page.locator("[data-found]").count(), "the message the address named was shown again").toBe(0);
  await expect(toEnd(page)).toHaveCount(0);
});

/** A turn asked for as another device would, without waiting for its end; the page hears of it as it
 *  does when it is looked at again. */
async function fromAnotherDevice(page: Page, request: APIRequestContext, id: string) {
  const asked = await request.post(`${API}/api/chat`, {
    data: { conversation_id: id, mode: "send", content: "Sent from the other device.", message_mode: "say" },
  });
  expect(asked.ok(), "the other device's turn was not taken").toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

// On a phone 390 pixels wide a message's buttons take a line of their own while nothing is being
// written, and not once one of them goes for the turn: every message above the one read shortens.
test("a reply another device asks for moves nobody reading the start, and the pill says it is being written", async ({
  page, request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { id } = await behindALongStory(page, request, { said: lengthy, name: ROOMY_NAME });
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "e150")).toHaveCount(1);
  await browse(page).click();
  await toStart(page).click();
  await expect(message(page, "e0")).toBeInViewport();
  await readAtTop(page, "e50");
  const place = await topOf(page, "e50");

  await fromAnotherDevice(page, request, id);
  await expect(toEnd(page).locator(".animate-spin")).toBeVisible();
  await drawn(page);
  expect(await topOf(page, "e50"), "the story moved").toBe(place);
  await expect(page.locator("[data-message-id]", { hasText: "Sent from the other device." })).toHaveCount(0);
  // The reply being written belongs to the story's end, not under the window's last message.
  expect(await beingWritten(page), "a reply is drawn being written under the window").toBe(0);

  await toEnd(page).click();
  await expect(page.locator("[data-message-id]", { hasText: "Sent from the other device." })).toBeInViewport();
  await expect.poll(() => beingWritten(page), { message: "the reply being written is not drawn at the end" }).toBe(1);
  await stopTurn(request, id);
});

test("a reply another device asks for moves nobody reading higher up in the last messages", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { id } = await behindALongStory(page, request, { said: lengthy, name: ROOMY_NAME });
  await page.goto(`/#/chat/${id}`);
  await expect(message(page, "e150")).toHaveCount(1);
  // A message well into those drawn, read at the top of the story, many of them above it.
  const first = page.locator("[data-message-id]").first();
  const top = (await first.getAttribute("data-message-id"))!;
  const read = (await page.locator("[data-message-id]").nth(30).getAttribute("data-message-id"))!;
  await readAtTop(page, read);
  await expect(message(page, read)).toBeInViewport();
  const place = await topOf(page, read);

  const heard = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(`/api/conversations/${id}`));
  await fromAnotherDevice(page, request, id);
  await heard;
  await expect(page.locator("[data-message-id]", { hasText: "Sent from the other device." })).toHaveCount(1);
  await expect(toEnd(page).locator(".animate-spin")).toBeVisible();
  await drawn(page);
  await expect(first, "a message went from the top").toHaveAttribute("data-message-id", top);
  expect(await topOf(page, read), "the story moved").toBe(place);
  await stopTurn(request, id);
});

test.describe("the header's menu and the search fit a phone in four languages", () => {
  for (const screen of [
    { name: "390 wide", width: 390, height: 844, root: 16 },
    { name: "320 by 640 with a root of 32 pixels", width: 320, height: 640, root: 32 },
  ]) {
    test(screen.name, async ({ page, request }) => {
      await page.setViewportSize({ width: screen.width, height: screen.height });
      if (screen.root !== 16) await page.addInitScript(rootAt, `${screen.root}px`);
      const { id } = await longStory(page, request);
      for (const locale of ["en", "fr", "de", "es"]) {
        await inLocale(page, locale);
        await page.goto(`/#/chat/${id}`);
        await page.reload();
        await expect(message(page, "m200")).toBeInViewport();
        await browse(page, locale).click();
        await expect(toStart(page, locale)).toBeVisible();
        expect(await misfits(page, "header"), `${locale}: the menu`).toEqual([]);
        await searchOpener(page, locale).click();
        await field(page).fill("message");
        await expect(said(page)).toHaveText(t("chat.search.count", { index: 1, count: 201 }, locale));
        expect(await misfits(page, "[role=search]"), `${locale}: the search`).toEqual([]);
        expect(await misfits(page, "header"), `${locale}: the header`).toEqual([]);
        // The little of the story the search leaves shows the find.
        expect(await overTheFind(page), `${locale}: what covers the find`).toEqual([]);
        await field(page).press("Escape");
        // Its words on one line, not folded into a tall drop over the little the story shows here.
        expect(await linesOf(toEnd(page, locale)), `${locale}: the pill's lines`).toBe(1);
        await toEnd(page, locale).click();
        expect(await misfits(page, "main"), `${locale}: the page`).toEqual([]);
        // A window from the start, at its foot: what follows it is offered in words that fit.
        await browse(page, locale).click();
        await toStart(page, locale).click();
        await later(page, locale).scrollIntoViewIfNeeded();
        expect(await misfits(page, "main"), `${locale}: the window's foot`).toEqual([]);
      }
    });
  }
});
