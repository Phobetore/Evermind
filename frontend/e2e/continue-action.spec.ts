import { expect, test, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { conversationWithReply, replyEnds } from "./fixtures";

/**
 * Continue on a reply that stopped inside an action (MOCK_GOES_ON_*, see scripts/mock_llm.py): the
 * model opens the action again, closes it where the reply stopped, or never closes it. It reads as
 * one action all the same, from the first word shown to the last, and no asterisk is ever left bare.
 */

test.use({ viewport: { width: 390, height: 844 } });

const STOPPED = "*She walks to the door and";
const ACTION = "She walks to the door and opens it slowly, one hand on the latch.";
const SPEECH = '"Come in. It is cold out there."';

type Seen = { text: string; actions: string[] };

/** Every state the last reply of the story is drawn in from now on, for `seenBy` to read. */
async function watch(page: Page): Promise<void> {
  await page.locator("[data-story]").evaluate((story) => {
    const seen: { text: string; actions: string[] }[] = [];
    (window as unknown as { seen: typeof seen }).seen = seen;
    const note = () => {
      const shown = [...story.querySelectorAll<HTMLElement>(".rp-prose")].at(-1);
      if (!shown || seen.at(-1)?.text === shown.innerText) return;
      seen.push({ text: shown.innerText, actions: [...shown.querySelectorAll("em")].map((em) => em.innerText) });
    };
    new MutationObserver(note).observe(story, { subtree: true, childList: true, characterData: true });
  });
}
const seenBy = (page: Page): Promise<Seen[]> => page.evaluate(() => (window as unknown as { seen: Seen[] }).seen);

for (const [how, what] of [["AGAIN", "opens it again"], ["CLOSED", "closes it there"], ["UNMARKED", "never closes it"]]) {
  test(`an action a reply stopped inside is one action once continued by a model that ${what}`, async ({ page, request }) => {
    const convo = await conversationWithReply(request);
    const reply = convo.messages.at(-1);
    await request.patch(`${API}/api/messages/${reply.id}`, { data: { content: STOPPED } });
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: `MOCK_GOES_ON_${how}` } });
    await page.goto(`/#/chat/${convo.id}`);
    const bubble = page.locator(`[data-message-id="${reply.id}"]`);
    await expect(bubble).toContainText("She walks to the door and");
    await page.waitForLoadState("networkidle");
    await watch(page);

    const ends = replyEnds(page, convo.id);
    await bubble.locator('button[title="Continue the reply"]').click({ force: true });
    await ends;
    await page.waitForLoadState("networkidle");

    const prose = bubble.locator(".rp-prose");
    await expect(prose).toHaveText(`${ACTION} ${SPEECH} She steps aside. "Sit by the fire."`);
    await expect(prose.locator("em")).toHaveText([ACTION, "She steps aside."]);
    const stored = await (await request.get(`${API}/api/conversations/${convo.id}`)).json();
    expect(stored.messages.at(-1).variants).toEqual([`*${ACTION}* ${SPEECH} *She steps aside.* "Sit by the fire."`]);

    // While it was written: each text the start of the last, no bare mark, and the speech never in the action.
    const seen = await seenBy(page);
    const last = await prose.innerText();
    expect(seen.length).toBeGreaterThan(3);
    for (const { text, actions } of seen.filter(({ text }) => text !== STOPPED)) {
      expect(last.startsWith(text.trimEnd()), text).toBe(true);
      expect(text).not.toContain("*");
      expect(ACTION.startsWith(actions[0] ?? ""), JSON.stringify(actions)).toBe(true);
    }
  });
}
