import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, conversation, conversationWithReply, makeConversation, t } from "./fixtures";

/** The arrows of a reply's versions on a phone's slow network: each press moves one step from where
 *  the press before left them, answered or not, and the server ends on the last version asked for. */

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

const storedIndex = async (request: APIRequestContext, id: string): Promise<number> =>
  (await conversation(request, id)).messages.at(-1).active_index;

const isChange = (method: string, url: string) => method === "PATCH" && new URL(url).pathname.includes("/api/messages/");

/** How many changes of version the page has sent, and how many have come back, answered or not. */
function countChanges(page: Page) {
  const seen = { sent: 0, over: 0 };
  page.on("request", (r) => { if (isChange(r.method(), r.url())) seen.sent += 1; });
  const ended = (r: { method(): string; url(): string }) => { if (isChange(r.method(), r.url())) seen.over += 1; };
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  return seen;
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

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Each change of version is made at once and answered `ms` later; counts the replies asked for. */
async function answeredLate(page: Page, ms: number) {
  const replies = { asked: 0 };
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/chat") replies.asked += 1;
  });
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const response = await route.fetch();
    await delay(ms);
    await route.fulfill({ response });
  });
  return replies;
}

test("two presses on an arrow while the answers are slow move two versions, shown and stored", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const shown = page.locator(`[data-message-id="${reply.id}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText("3/3");

  await answeredLate(page, 300);
  await watchShown(page, reply.id);
  const previous = shown.getByRole("button", { name: t("chat.message.prevVariantAriaLabel") });
  await previous.click();
  await previous.click();

  await expect(shown).toContainText("1/3");
  await expect(shown).toContainText(firstWord(reply.variants[0]));
  await expect.poll(() => storedIndex(request, id)).toBe(0);
  expect(await countsNotDrawn(page, reply.variants), "a count showed a version that was not the one drawn").toEqual([]);
});

test("the server ends on the last version asked for, even when the first change is the slower to reach it", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const shown = page.locator(`[data-message-id="${reply.id}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText("3/3");

  // The first change reaches the server 600 ms late; any after it, at once.
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await delay(600);
    await route.fallback();
  }, { times: 1 });
  const changes = countChanges(page);
  const previous = shown.getByRole("button", { name: t("chat.message.prevVariantAriaLabel") });
  await previous.click();
  await previous.click();

  await expect.poll(() => changes.over, { message: "the changes sent" }).toBe(2);
  expect(changes.sent).toBe(2);
  expect(await storedIndex(request, id)).toBe(0);
  await expect(shown).toContainText("1/3");
  await expect(shown).toContainText(firstWord(reply.variants[0]));
});

test("a change refused puts the arrows back on the version the server holds, says so, and the next press steps from there", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const shown = page.locator(`[data-message-id="${reply.id}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText("3/3");

  // The first change is refused 300 ms after it is asked; any after it is taken.
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await delay(300);
    await route.fulfill({ status: 500, contentType: "text/html", body: "<h1>Bad gateway</h1>" });
  }, { times: 1 });
  const changes = countChanges(page);
  const previous = shown.getByRole("button", { name: t("chat.message.prevVariantAriaLabel") });
  await previous.click();
  await previous.click();

  await expect(page.getByRole("alert").filter({ hasText: "HTTP 500" })).toBeVisible();
  await expect(shown).toContainText("3/3");
  await expect(shown).toContainText("beta");
  await previous.click();
  await expect(shown).toContainText("2/3");
  await expect(shown).toContainText("alpha");
  await expect.poll(() => changes.over).toBe(2);
  expect(changes.sent, "a press made before the refusal was sent after it").toBe(2);
  expect(await storedIndex(request, id)).toBe(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a reply asked for again while an arrow's answer is on its way is written, and shown at the end", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const shown = page.locator(`[data-message-id="${reply.id}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText("3/3");

  await answeredLate(page, 300);
  const changes = countChanges(page);
  await shown.getByRole("button", { name: t("chat.message.prevVariantAriaLabel") }).click();
  await shown.getByTitle(t("chat.message.regenerateTitle")).click();

  await expect.poll(async () => (await conversation(request, id)).messages.at(-1).variants.length, { timeout: 30_000 }).toBe(4);
  await expect.poll(() => storedIndex(request, id)).toBe(3);
  await expect(shown).toContainText("4/4");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(changes.sent).toBe(1);
});

test("a second press not yet sent when a reply is asked for again is dropped", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const shown = page.locator(`[data-message-id="${reply.id}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText("3/3");

  await answeredLate(page, 300);
  const changes = countChanges(page);
  const previous = shown.getByRole("button", { name: t("chat.message.prevVariantAriaLabel") });
  await previous.click();
  await previous.click();
  await shown.getByTitle(t("chat.message.regenerateTitle")).click();

  await expect.poll(async () => (await conversation(request, id)).messages.at(-1).variants.length, { timeout: 30_000 }).toBe(4);
  await expect(shown).toContainText("4/4");
  await expect.poll(() => changes.over).toBe(1);
  expect(changes.sent, "a version was asked for while the reply was being written").toBe(1);
  expect(await storedIndex(request, id)).toBe(3);
});

test("presses past the last opening, made before the arrows are answered, stop there and write no reply", async ({ page, request }) => {
  const convo = await makeConversation(request, { alternate_greetings: ["The lamp was still warm.", "Rain ran down the glass."] });
  const opening = page.locator(`[data-message-id="${convo.messages[0].id}"]`);
  await page.goto(`/#/chat/${convo.id}`);
  await expect(opening).toContainText("1/3");

  const replies = await answeredLate(page, 300);
  const next = opening.getByRole("button", { name: t("chat.message.nextVariantAriaLabel") });
  await next.click();
  await next.click();
  await next.click();

  await expect(opening).toContainText("Rain ran down the glass.");
  await expect(opening).toContainText("3/3");
  await expect.poll(async () => (await conversation(request, convo.id)).messages[0].active_index).toBe(2);
  expect(replies.asked, "a greeting was written again").toBe(0);
  expect((await conversation(request, convo.id)).messages).toHaveLength(1);
});

test("presses past the last version of an older reply, made before the arrows are answered, stop there and write no reply", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  await chat(request, { conversation_id: id, mode: "send", content: "Go on." });
  await request.patch(`${API}/api/messages/${reply.id}`, { data: { active_index: 1 } });
  const length = (await conversation(request, id)).messages.length;
  const shown = page.locator(`[data-message-id="${reply.id}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText("2/3");

  const replies = await answeredLate(page, 300);
  const next = shown.getByRole("button", { name: t("chat.message.nextVariantAriaLabel") });
  await next.click();
  await next.click();

  await expect(shown).toContainText("3/3");
  await expect(shown).toContainText("beta");
  const stored = (await conversation(request, id)).messages.find((m: { id: string }) => m.id === reply.id);
  expect(stored.active_index).toBe(2);
  expect(replies.asked, "the last reply was written again").toBe(0);
  expect((await conversation(request, id)).messages).toHaveLength(length);
});

test("a version chosen on another device is the one the page shows once it comes back, and a press steps from it", async ({ page, request }) => {
  const { id, reply } = await threeVersions(request);
  const shown = page.locator(`[data-message-id="${reply.id}"]`);
  await page.goto(`/#/chat/${id}`);
  await expect(shown).toContainText("3/3");

  await request.patch(`${API}/api/messages/${reply.id}`, { data: { active_index: 0 } });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(shown).toContainText("1/3");
  await shown.getByRole("button", { name: t("chat.message.nextVariantAriaLabel") }).click();
  await expect(shown).toContainText("2/3");
  await expect(shown).toContainText("alpha");
  await expect.poll(() => storedIndex(request, id)).toBe(1);
});
