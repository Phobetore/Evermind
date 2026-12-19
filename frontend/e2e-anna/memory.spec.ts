import { expect, test, type Page } from "@playwright/test";
import { conversationWith, open, scriptModel, seed, stored } from "./fixtures";

/** The memory of a conversation kept by the edition itself: due every eight replies, asked for by
 *  hand, condensed by hand, and never in the way of a reply being written. What the panel does with
 *  each fact is held by facts.spec.ts. */

async function openPanel(page: Page) {
  const opener = page.getByRole("button", { name: "Conversation memory and settings" });
  const close = page.getByRole("button", { name: "Close panel" });
  await expect(opener.or(close).first()).toBeVisible();
  if (await opener.isVisible()) await opener.click();
  await expect(close).toBeVisible();
}

async function send(page: Page, text: string) {
  await page.locator("textarea").first().fill(text);
  await page.getByTitle("Send", { exact: true }).click();
}

const fact = (page: Page, content: string) => page.getByRole("button", { name: content, exact: true });
const messages = (page: Page) => page.locator("[data-message-id]");

/** Once the memory has written its pass, the person comes back to the window: a panel open beside
 *  the story reads the memory again then, as it does in the server's edition. */
async function passWritten(page: Page, conversationId: string) {
  await expect.poll(async () => {
    const memory = await stored<{ facts: unknown[]; running: unknown }>(page, `f/${conversationId}`);
    return !!memory && memory.running === null && memory.facts.length > 0;
  }, { timeout: 20_000 }).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

/** What a memory pass answers: these facts, read from turn 2, and this summary. */
const pass = (facts: string[], summary = "So far.", more: Record<string, unknown> = {}) => ({
  pieces: [JSON.stringify({ facts: facts.map((content) => ({ content, turn: 2 })), summary })], ...more,
});

/** Seven exchanges after the greeting: the next reply is the eighth. */
const sevenExchanges = Array.from({ length: 14 }, (_, n) => (n % 2 ? `Reply ${(n + 1) / 2}.` : `Message ${n / 2 + 1}.`));

test("after eight replies the memory panel shows facts", async ({ page }) => {
  const convo = await conversationWith(page, sevenExchanges);
  await scriptModel(page, "run", [{ pieces: ["The eighth reply."] }]);
  await scriptModel(page, "complete", [pass(["The lighthouse keeper owes her a debt."], "They met at the lighthouse.")]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Message 8.");
  await expect(messages(page).last()).toContainText("The eighth reply.");

  await passWritten(page, convo.id);
  await openPanel(page);
  await expect(fact(page, "The lighthouse keeper owes her a debt.")).toBeVisible();
  await page.reload();
  await openPanel(page);
  await expect(fact(page, "The lighthouse keeper owes her a debt.")).toBeVisible();
});

test("the memory pass that starts while a reply is written does not take its script", async ({ page }) => {
  const convo = await conversationWith(page, sevenExchanges);
  await scriptModel(page, "run", [
    { pieces: ["The eighth reply."] },
    { pieces: ["The ninth ", "reply, ", "written ", "slowly ", "to ", "its ", "end."], every: 1_000 },
  ]);
  // Four seconds to read the story: it is still reading when the ninth reply begins.
  await scriptModel(page, "complete", [pass(["The tide comes in at noon."], "The tide.", { firstAfter: 4_000 })]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Message 8.");
  await expect(messages(page).last()).toContainText("The eighth reply.");
  await send(page, "Message 9.");

  await expect(messages(page).last()).toContainText("The ninth reply, written slowly to its end.", { timeout: 20_000 });
  await passWritten(page, convo.id);
  await openPanel(page);
  await expect(fact(page, "The tide comes in at noon.")).toBeVisible();

  const { runs, passes } = await page.evaluate(() => {
    const { store } = window.evermindFake!;
    store.pull();
    return {
      runs: store.model.runs.map((run) => ({ at: run.at, until: run.until })),
      passes: store.model.completions.map((call) => ({ at: call.at, until: call.until })),
    };
  });
  expect(runs).toHaveLength(2);
  expect(passes).toHaveLength(1);
  // The pass was under way while the ninth reply was written.
  expect(passes[0].at).toBeLessThan(runs[1].until);
  expect(passes[0].until).toBeGreaterThan(runs[1].at);
});

test("Remember reads the newest turns, and Condense merges the older facts into fewer", async ({ page }) => {
  const nine = Array.from({ length: 9 }, (_, i) => `Fact ${i}.`);
  const convo = await conversationWith(page, ["Hello.", "Hi.", "The harbour?", "Closed."]);
  // Two passes already made, with a turn after each: Condense only merges the facts of the passes
  // before the two newest, and Remember makes the second of those.
  await seed(page, async ({ data, story }, { id, nine }) => {
    const answer = (facts: string[], summary: string) => ({
      pieces: [JSON.stringify({ facts: facts.map((content) => ({ content })), summary })],
    });
    const talk = async (words: string[]) => {
      for (const [n, content] of words.entries()) {
        const message = {
          id: crypto.randomUUID().replace(/-/g, ""), role: n % 2 ? "assistant" : "user", variants: [content],
          active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19),
        };
        await story.append(id, message as never, message.id);
      }
    };
    const queue = (script: unknown) => {
      const { store, change } = window.evermindFake!;
      return change(() => store.model.queue("complete", script as never));
    };
    await queue(answer(nine, "So far."));
    await data.memories.extract(id);
    await talk(["And then?", "Then the boat."]);
    await queue(answer([], "Then."));
    await data.memories.extract(id);
    await talk(["And after?", "The storm."]);
  }, { id: convo.id, nine });

  await scriptModel(page, "complete", [
    pass([], "And then the storm."),
    { pieces: [JSON.stringify({ groups: [{ group: 1, facts: ["Facts nought to eight."] }] })] },
  ]);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  for (const content of nine) await expect(fact(page, content)).toBeVisible();

  await page.getByRole("button", { name: "Remember", exact: true }).click();
  await expect(page.getByText("No new facts; the summary was updated.", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Story summary" })).toHaveValue(/And then the storm\./);

  await page.getByRole("button", { name: "Condense", exact: true }).click();
  await expect(fact(page, "Facts nought to eight.")).toBeVisible();
  for (const content of nine) await expect(fact(page, content)).toHaveCount(0);
  await page.reload();
  await openPanel(page);
  await expect(fact(page, "Facts nought to eight.")).toBeVisible();
  await expect(fact(page, "Fact 0.")).toHaveCount(0);
});
