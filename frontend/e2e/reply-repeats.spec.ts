import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { addModel, chat, conversationWithReply, inLocale, misfits, MOCK, replyEnds, rootAt, t } from "./fixtures";

/**
 * A reply that starts repeating itself is stopped, as a person on a phone reads it (see
 * scripts/mock_llm.py, MOCK_LOOPS: some forty healthy words, then the same two sentences up to the
 * ceiling): the bubble keeps what came before the repeat, never the loop; a line under it says why
 * and offers to write it again; nothing offers to continue it, which would go on with the loop.
 */

test.use({ viewport: { width: 390, height: 844 } });

/** The two sentences the fake model says again and again. */
const SAID = ["Elle nous a appelés.", "Elle nous a aidés."];

/**
 * A conversation with one exchange in it, on an AI of its own whose ceiling leaves the loop room
 * to be seen (some 570 words), its model now told to loop.
 */
async function looping(request: APIRequestContext) {
  const convo = await conversationWithReply(request);
  const own = await addModel(request, {
    base_url: MOCK, model: `reply-repeats-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    changes: { reply_cap: { mode: "fixed", tokens: 1024 } },
  });
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: own.id, author_note: "MOCK_LOOPS" } });
  return convo;
}

async function lastReply(request: APIRequestContext, id: string) {
  return (await (await request.get(`${API}/api/conversations/${id}`)).json()).messages.at(-1);
}

test("a reply that starts repeating itself is stopped, says why, and is written again", async ({ page, request }) => {
  const fr = (key: string) => t(key, undefined, "fr");
  const convo = await looping(request);
  await inLocale(page, "fr");
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Et ensuite ?");
  const ends = replyEnds(page, convo.id);
  await page.locator(`button[title="${fr("chat.input.sendTitle")}"]`).click();
  await ends;

  // What is kept: the healthy start, and the first time of the repeat as the engine places it.
  const stored = await lastReply(request, convo.id);
  expect(stored.meta.repeated["0"].sent.length).toBeGreaterThan(0);
  expect(stored.content.startsWith(stored.meta.repeated["0"].sent)).toBe(true);
  expect(stored.content.split(SAID[0]).length - 1).toBe(1);
  expect(stored.content).not.toContain(SAID[1]);

  // The bubble shows it, never the loop.
  const reply = page.locator(`[data-message-id="${stored.id}"]`);
  const body = reply.locator(".rp-prose");
  await expect(body).toContainText(SAID[0]);
  expect((await body.innerText()).split(SAID[0]).length - 1).toBe(1);
  await expect(body).not.toContainText(SAID[1]);

  // Why, under it, said once to a screen reader, with the button that writes it again.
  await expect(reply.locator("[data-ceiling]")).toHaveText(fr("chat.message.cutRepeat"));
  const heard = page.getByRole("status");
  await expect(heard).toContainText(fr("chat.message.cutRepeat"));
  expect((await heard.innerText()).split(fr("chat.message.cutRepeat")).length - 1).toBe(1);
  await expect(reply.locator("[data-cut-actions] button")).toHaveText([fr("chat.message.retry")]);
  // Nothing offers to continue it.
  await expect(reply.locator(`button[title="${fr("chat.message.continueTitle")}"]`)).toHaveCount(0);
  await expect(reply.getByRole("button", { name: fr("chat.message.extend"), exact: true })).toHaveCount(0);
  expect(await misfits(page, "[data-story]")).toEqual([]);

  // The model no longer loops: the button writes the reply again, the stopped version kept beside it.
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "" } });
  await page.waitForLoadState("networkidle");
  const again = replyEnds(page, convo.id);
  await reply.locator("[data-cut-actions] button").click();
  await again;
  await expect(reply).toContainText("2/2");
  await expect(reply.locator("[data-ceiling]")).toHaveCount(0);
  await expect(reply.locator(`button[title="${fr("chat.message.continueTitle")}"]`)).toHaveCount(1);
  const after = await lastReply(request, convo.id);
  expect(after.variants).toHaveLength(2);
  expect(after.variants[0]).toBe(stored.content);
  expect(Object.keys(after.meta.repeated)).toEqual(["0"]);

  // Back to the stopped version: its line and its button again, still no Continue.
  await reply.getByRole("button", { name: fr("chat.message.prevVariantAriaLabel") }).click();
  await expect(reply).toContainText("1/2");
  await expect(reply.locator("[data-ceiling]")).toHaveText(fr("chat.message.cutRepeat"));
  await expect(reply.locator(`button[title="${fr("chat.message.continueTitle")}"]`)).toHaveCount(0);
});

/** A conversation on an AI of its own that `cap` sets the ceiling of, whose last message tells the
 *  fake model to loop: the pen reads the story, not the author's note. */
async function loopingPen(request: APIRequestContext, cap: Record<string, unknown>) {
  const convo = await conversationWithReply(request);
  const own = await addModel(request, {
    base_url: MOCK, model: `pen-repeats-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    changes: { reply_cap: cap },
  });
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: own.id } });
  await chat(request, { conversation_id: convo.id, mode: "send", content: "MOCK_LOOPS" });
  return convo;
}

async function ghostwrite(page: Page, id: string) {
  await inLocale(page, "fr");
  await page.goto(`/#/chat/${id}`);
  const written = page.waitForResponse((r) => r.url().endsWith("/impersonate"));
  await page.locator(`button[title="${t("chat.input.ghostwriteTitle", undefined, "fr")}"]`).click();
  expect((await written).status()).toBe(200);
  const box = page.locator("textarea").first();
  await expect(box).not.toHaveValue("");
  return box.inputValue();
}

test("a pen sent no ceiling that starts repeating itself is stopped and fills the box with what came before", async ({
  page, request,
}) => {
  const convo = await loopingPen(request, { mode: "unsent" });
  const text = await ghostwrite(page, convo.id);

  // The healthy start, and the first time of the repeat: never the loop.
  expect(text.split(SAID[0]).length - 1).toBe(1);
  expect(text).not.toContain(SAID[1]);
  expect(await misfits(page, "[data-story]")).toEqual([]);
});

test("a pen of an AI that allows 1024 tokens is stopped inside its room, and the box holds no loop", async ({
  page, request,
}) => {
  const convo = await loopingPen(request, { mode: "fixed", tokens: 1024 });
  const text = await ghostwrite(page, convo.id);

  // The room it is given (500 tokens) is more than the stop needs to see the loop: the box holds
  // the healthy start and the first sentence, not the second one, which would be the loop.
  expect(text.split(SAID[0]).length - 1).toBe(1);
  expect(text).not.toContain(SAID[1]);
  expect(await misfits(page, "[data-story]")).toEqual([]);
});

/** Each reply of `older` and the last one, as the server would hold them once stopped for repeating
 *  themselves: what the page draws is the same whatever the model was. */
function stoppedAt(page: Page, id: string, older: number[]) {
  return page.route(`**/api/conversations/${id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    for (const at of [...older, -1]) {
      const message = body.messages.at(at);
      message.meta.repeated = { [String(message.active_index)]: { model_id: "e2e", sent: "x" } };
    }
    await route.fulfill({ response, json: body });
  });
}

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the line of a reply stopped for repeating itself, and the mark of an older one, fit a phone, in ${locale}`, async ({
    page, request,
  }) => {
    const convo = await conversationWithReply(request);
    await chat(request, { conversation_id: convo.id, mode: "send", content: "And then?" });
    await stoppedAt(page, convo.id, [-3]);
    await inLocale(page, locale);
    for (const root of ["16px", "32px"]) {
      // From the second root on: the page's own, as Safari and Firefox set it for very large text.
      if (root === "32px") await page.addInitScript(rootAt, root);
      for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
        await page.setViewportSize(size);
        await page.goto("about:blank");
        await page.goto(`/#/chat/${convo.id}`);
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
        const reply = page.locator("[data-message-id]").last();
        await expect(reply.locator("[data-ceiling]")).toHaveText(t("chat.message.cutRepeat", undefined, locale));
        await expect(reply.locator("[data-cut-actions] button")).toHaveText([t("chat.message.retry", undefined, locale)]);
        const mark = page.locator("[data-repeat-mark]");
        await expect(mark).toHaveCount(1);
        await expect(mark).toHaveText(t("chat.message.cutRepeatShort", undefined, locale));
        await mark.scrollIntoViewIfNeeded();
        await reply.locator("[data-ceiling]").scrollIntoViewIfNeeded();
        // At 16px the header's title is narrower than its words on a phone, apart from what is held here.
        const where = `${locale} at ${size.width}, root ${root}`;
        for (const within of root === "32px" ? ["body"] : ["[data-story]"]) {
          expect(await misfits(page, within), `${where} in ${within}`).toEqual([]);
        }
      }
    }
  });
}
