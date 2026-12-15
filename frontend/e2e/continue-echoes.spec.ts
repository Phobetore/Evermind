import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { addModel, conversationWithReply, MOCK, replyEnds } from "./fixtures";

/**
 * Continue on a model that first says the end of its reply again, as DeepSeek does one time in
 * two (MOCK_ECHOES, see scripts/mock_llm.py): what it said again is left out, of the reply as it
 * is kept and as it is shown, from the first word shown to the last.
 */

test.use({ viewport: { width: 390, height: 844 } });

/** What a person reads of a reply: its words, without the marks that set its actions apart. */
const read = (text: string) => text.replace(/\*/g, "").replace(/\s+/g, " ").trim();

async function stored(request: APIRequestContext, id: string): Promise<string> {
  const convo = await (await request.get(`${API}/api/conversations/${id}`)).json();
  const last = convo.messages.at(-1);
  return last.variants[last.active_index];
}

/** Continues the last reply: what its bubble showed before, every text it showed meanwhile, and
 *  what it shows at the end. */
async function continueWatched(request: APIRequestContext, page: Page, id: string) {
  const convo = await (await request.get(`${API}/api/conversations/${id}`)).json();
  // Named by its id: while it is continued the page draws it apart, and the last message then is
  // the person's.
  const reply = page.locator(`[data-message-id="${convo.messages.at(-1).id}"]`);
  const prose = reply.locator(".rp-prose");
  await page.waitForLoadState("networkidle");
  const before = await prose.innerText();
  // The text last in the story, which is the reply's as it is written, then once it is kept.
  await page.locator("[data-story]").evaluate((story) => {
    const seen: string[] = [];
    (window as unknown as { seen: string[] }).seen = seen;
    const note = () => {
      const shown = [...story.querySelectorAll<HTMLElement>(".rp-prose")].at(-1);
      if (shown && seen.at(-1) !== shown.innerText) seen.push(shown.innerText);
    };
    new MutationObserver(note).observe(story, { subtree: true, childList: true, characterData: true });
  });
  const ends = replyEnds(page, id);
  await reply.locator('button[title="Continue the reply"]').click({ force: true });
  await ends;
  await page.waitForLoadState("networkidle");
  const kept = await stored(request, id);
  await expect.poll(async () => read(await prose.innerText())).toBe(read(kept));
  const after = await prose.innerText();
  const seen: string[] = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  return { before, seen, after };
}

/** Whether `added` begins by saying again the end of `before`: two of its last words or more. */
function echoes(before: string, added: string): boolean {
  const words = read(before).split(" ");
  const start = read(added).replace(/^["“« ]+/, "");
  return words.slice(0, -1).some((_, i) => start.startsWith(words.slice(i).join(" ")));
}

/** What a continue showed: never what the model said again, and each text on the way the start of
 *  the last, which is the reply as it is kept. */
async function shownWhole(request: APIRequestContext, id: string, shown: Awaited<ReturnType<typeof continueWatched>>) {
  expect(read(shown.after)).toBe(read(await stored(request, id)));
  expect(read(shown.after).startsWith(read(shown.before))).toBe(true);
  expect(echoes(shown.before, read(shown.after).slice(read(shown.before).length))).toBe(false);
  for (const text of shown.seen) expect(read(shown.after).startsWith(read(text))).toBe(true);
}

test("two continues that say the end of the reply again add only what comes after it", { tag: "@desktop" }, async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_ECHOES" } });
  await page.goto(`/#/chat/${convo.id}`);

  for (let round = 0; round < 2; round++) {
    const before = await stored(request, convo.id);
    const shown = await continueWatched(request, page, convo.id);
    const after = await stored(request, convo.id);
    expect(after.startsWith(before)).toBe(true);
    expect(echoes(before, after.slice(before.length))).toBe(false);
    await shownWhole(request, convo.id, shown);
  }
});

test("a reply cut at its ceiling, continued by a model that says its end again, reads as one", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  const own = await addModel(request, {
    base_url: MOCK, model: `continue-echoes-${Date.now()}`, changes: { reply_cap: { mode: "fixed", tokens: 1024 } },
  });
  await request.patch(`${API}/api/conversations/${convo.id}`, {
    data: { model_id: own.id, author_note: "MOCK_HITS_CEILING" },
  });
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("textarea").first().fill("What now?");
  const sent = replyEnds(page, convo.id);
  await page.locator('button[title="Send"]').click();
  await sent;
  const before = await stored(request, convo.id);

  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_ECHOES" } });
  const shown = await continueWatched(request, page, convo.id);
  const after = await stored(request, convo.id);
  expect(after.startsWith(before)).toBe(true);
  expect(echoes(before, after.slice(before.length))).toBe(false);
  await shownWhole(request, convo.id, shown);
});
