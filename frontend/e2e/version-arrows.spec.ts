import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, conversation, conversationWithReply, makeConversation, t } from "./fixtures";

/** The arrows of a reply's versions on a phone's slow network: each press moves one step from where
 *  the press before left them, answered or not, and the server ends on the last version asked for.
 *  The answers are held until the test lets them go, so that the presses come before them however
 *  loaded the machine is. */

/** A reply in three versions told apart by their first word, the last of them shown. */
async function threeVersions(request: APIRequestContext) {
  const convo = await conversationWithReply(request, { says: "alpha" });
  await chat(request, { conversation_id: convo.id, mode: "regenerate" });
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_SAYS_beta" } });
  await chat(request, { conversation_id: convo.id, mode: "regenerate" });
  const reply = (await conversation(request, convo.id)).messages.at(-1);
  const words = (reply.variants as string[]).map(firstWord);
  expect(words.slice(1)).toEqual(["alpha", "beta"]);
  expect(new Set(words).size, "three versions that cannot be told apart").toBe(3);
  return { id: convo.id as string, reply: reply as { id: string; variants: string[] } };
}

/** Its first word as drawn, without the asterisks of an action. */
const firstWord = (text: string) => text.match(/\p{L}+/u)?.[0] ?? "";

const lastReply = async (request: APIRequestContext, id: string) => (await conversation(request, id)).messages.at(-1);
const storedIndex = async (request: APIRequestContext, id: string): Promise<number> => (await lastReply(request, id)).active_index;

const isChange = (method: string, url: string) => method === "PATCH" && new URL(url).pathname.includes("/api/messages/");

/** How many changes of version the page has sent, how many have come back, answered or not, and
 *  how many replies it has asked for. */
function countRequests(page: Page) {
  const seen = { sent: 0, over: 0, replies: 0 };
  page.on("request", (r) => {
    if (isChange(r.method(), r.url())) seen.sent += 1;
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/chat") seen.replies += 1;
  });
  const ended = (r: { method(): string; url(): string }) => { if (isChange(r.method(), r.url())) seen.over += 1; };
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  return seen;
}

/** A gate the test opens itself: what waits on it goes on once `open` is called. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Every change of version is made at once, and its answer held until the test lets them go. */
async function answersHeld(page: Page) {
  const { opened, open } = gate();
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const response = await route.fetch();
    await opened;
    await route.fulfill({ response });
  });
  return open;
}

/** Each count and first word the reply shows, from now on, every time either changes. */
async function watchShown(page: Page, id: string) {
  await page.evaluate((id) => {
    const message = document.querySelector(`[data-message-id="${id}"]`)!;
    const seen: [string, string][] = [];
    (window as unknown as { shown: typeof seen }).shown = seen;
    const note = () => seen.push([
      message.querySelector(".msg-swipes span")?.textContent ?? "",
      message.querySelector("[data-message-text]")?.textContent?.match(/\p{L}+/u)?.[0] ?? "",
    ]);
    note();
    new MutationObserver(note).observe(message, { subtree: true, childList: true, characterData: true });
  }, id);
}

/** What the reply showed whose count was not the version drawn. */
async function countsNotDrawn(page: Page, variants: string[]) {
  const shown = await page.evaluate(() => (window as unknown as { shown: [string, string][] }).shown);
  expect(shown.length, "the reply was never seen to change").toBeGreaterThan(1);
  return shown.filter(([count, word]) => count !== `${variants.map(firstWord).indexOf(word) + 1}/${variants.length}`);
}

async function openOn(page: Page, id: string, reply: string, count: string) {
  const shown = page.locator(`[data-message-id="${reply}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText(count);
  return {
    shown,
    previous: shown.getByRole("button", { name: t("chat.message.prevVariantAriaLabel") }),
    next: shown.getByRole("button", { name: t("chat.message.nextVariantAriaLabel") }),
  };
}

test("two presses on an arrow before the first is answered move two versions, shown and stored", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const { shown, previous } = await openOn(page, id, reply.id, "3/3");

  const letGo = await answersHeld(page);
  await watchShown(page, reply.id);
  await previous.click();
  await previous.click();
  letGo();

  await expect(shown).toContainText("1/3");
  await expect(shown).toContainText(firstWord(reply.variants[0]));
  await expect.poll(() => storedIndex(request, id)).toBe(0);
  expect(await countsNotDrawn(page, reply.variants), "a count showed a version that was not the one drawn").toEqual([]);
});

test("the server ends on the last version asked for, even when the first change is the slower to reach it", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const { shown, previous } = await openOn(page, id, reply.id, "3/3");

  // The first change reaches the server once let go; any after it, at once.
  const { opened, open } = gate();
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await opened;
    await route.fallback();
  }, { times: 1 });
  const seen = countRequests(page);
  await previous.click();
  await previous.click();
  open();

  await expect.poll(() => seen.over, { message: "the changes sent" }).toBe(2);
  expect(seen.sent).toBe(2);
  expect(await storedIndex(request, id)).toBe(0);
  await expect(shown).toContainText("1/3");
  await expect(shown).toContainText(firstWord(reply.variants[0]));
});

test("a change refused puts the arrows back on the version the server holds, says so, and the next press steps from there", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const { shown, previous } = await openOn(page, id, reply.id, "3/3");

  // The first change is refused once let go; any after it is taken.
  const { opened, open } = gate();
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await opened;
    await route.fulfill({ status: 500, contentType: "text/html", body: "<h1>Bad gateway</h1>" });
  }, { times: 1 });
  const seen = countRequests(page);
  await previous.click();
  await previous.click();
  open();

  await expect(page.getByRole("alert").filter({ hasText: "HTTP 500" })).toBeVisible();
  await expect(shown).toContainText("3/3");
  await expect(shown).toContainText("beta");
  await previous.click();
  await expect(shown).toContainText("2/3");
  await expect(shown).toContainText("alpha");
  await expect.poll(() => seen.over).toBe(2);
  expect(seen.sent, "a press made before the refusal was sent after it").toBe(2);
  expect(await storedIndex(request, id)).toBe(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a reply asked for again while an arrow's answer is on its way is written, and shown at the end", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const { shown, previous } = await openOn(page, id, reply.id, "3/3");

  const letGo = await answersHeld(page);
  const seen = countRequests(page);
  await previous.click();
  await shown.getByTitle(t("chat.message.regenerateTitle")).click();
  letGo();

  await expect.poll(async () => (await lastReply(request, id)).variants.length, { timeout: 30_000 }).toBe(4);
  await expect.poll(() => storedIndex(request, id)).toBe(3);
  await expect(shown).toContainText("4/4");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(seen.sent).toBe(1);
});

test("a second press not yet sent when a reply is asked for again is dropped", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const { shown, previous } = await openOn(page, id, reply.id, "3/3");

  const letGo = await answersHeld(page);
  const seen = countRequests(page);
  await previous.click();
  await previous.click();
  await shown.getByTitle(t("chat.message.regenerateTitle")).click();
  letGo();

  await expect.poll(async () => (await lastReply(request, id)).variants.length, { timeout: 30_000 }).toBe(4);
  await expect(shown).toContainText("4/4");
  await expect.poll(() => seen.over).toBe(1);
  expect(seen.sent, "a version was asked for while the reply was being written").toBe(1);
  expect(await storedIndex(request, id)).toBe(3);
});

for (const presses of [2, 3]) {
  test(`${presses} presses on Next of the last reply before the first is answered stop on its last version and write no reply; once answered, the next press does`, async ({ page, request }) => {
    const { id, reply } = await threeVersions(request);
    await request.patch(`${API}/api/messages/${reply.id}`, { data: { active_index: 1 } });
    const { shown, next } = await openOn(page, id, reply.id, "2/3");

    const letGo = await answersHeld(page);
    const seen = countRequests(page);
    for (let i = 0; i < presses; i++) await next.click();
    letGo();

    await expect(shown).toContainText("3/3");
    await expect(shown).toContainText("beta");
    await expect.poll(() => seen.over).toBe(1);
    expect(await storedIndex(request, id)).toBe(2);
    expect(seen.replies, "a reply was asked for while the arrows were not yet answered").toBe(0);
    expect((await lastReply(request, id)).variants).toHaveLength(3);

    // Answered, the count on the last version: the next press asks for a reply, as it always has.
    await next.click();
    await expect.poll(async () => (await lastReply(request, id)).variants.length, { timeout: 30_000 }).toBe(4);
    expect(seen.replies).toBe(1);
    await expect(shown).toContainText("4/4");
  });
}

test("Previous then Next on the last version, before the first is answered, end on it again and write no reply", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const { shown, previous, next } = await openOn(page, id, reply.id, "3/3");

  const letGo = await answersHeld(page);
  const seen = countRequests(page);
  await previous.click();
  await next.click();
  letGo();

  await expect.poll(() => seen.over).toBe(2);
  await expect(shown).toContainText("3/3");
  await expect(shown).toContainText("beta");
  expect(await storedIndex(request, id)).toBe(2);
  expect(seen.replies, "a reply was written").toBe(0);
  expect((await lastReply(request, id)).variants).toHaveLength(3);
});

test("presses past the last opening, made before the arrows are answered, stop there and write no reply", async ({ page, request }) => {
  const convo = await makeConversation(request, { alternate_greetings: ["The lamp was still warm.", "Rain ran down the glass."] });
  const { shown, next } = await openOn(page, convo.id, convo.messages[0].id, "1/3");

  const letGo = await answersHeld(page);
  const seen = countRequests(page);
  await next.click();
  await next.click();
  await next.click();
  letGo();

  await expect(shown).toContainText("Rain ran down the glass.");
  await expect(shown).toContainText("3/3");
  await expect.poll(async () => (await conversation(request, convo.id)).messages[0].active_index).toBe(2);
  expect(seen.replies, "a greeting was written again").toBe(0);
  expect((await conversation(request, convo.id)).messages).toHaveLength(1);
});

test("presses past the last version of an older reply, made before the arrows are answered, stop there and write no reply", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  await chat(request, { conversation_id: id, mode: "send", content: "Go on." });
  await request.patch(`${API}/api/messages/${reply.id}`, { data: { active_index: 1 } });
  const length = (await conversation(request, id)).messages.length;
  const { shown, next } = await openOn(page, id, reply.id, "2/3");

  const letGo = await answersHeld(page);
  const seen = countRequests(page);
  await next.click();
  await next.click();
  letGo();

  await expect(shown).toContainText("3/3");
  await expect(shown).toContainText("beta");
  await expect.poll(() => seen.over).toBe(1);
  const stored = (await conversation(request, id)).messages.find((m: { id: string }) => m.id === reply.id);
  expect(stored.active_index).toBe(2);
  expect(seen.replies, "the last reply was written again").toBe(0);
  expect((await conversation(request, id)).messages).toHaveLength(length);
});

test("a version chosen on another device is the one the page shows once it comes back, and a press steps from it", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const { shown, next } = await openOn(page, id, reply.id, "3/3");

  await request.patch(`${API}/api/messages/${reply.id}`, { data: { active_index: 0 } });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(shown).toContainText("1/3");
  await next.click();
  await expect(shown).toContainText("2/3");
  await expect(shown).toContainText("alpha");
  await expect.poll(() => storedIndex(request, id)).toBe(1);
});
