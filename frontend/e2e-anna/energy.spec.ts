import { expect, test, type Page } from "@playwright/test";
import { damageColour, misfits, t } from "../e2e/fixtures";
import { CATALOG } from "./keys";
import { answer, changeStore, conversationWith, entry, listing, makeConversation, open, openPanel, scriptModel, seed, send, slowLink, speaks, stored } from "./fixtures";

/** What each action takes of the person's Energy, said before it can be asked for. The stand-in of the platform lists
 *  our model at what it took on 27 December 2026, unless a test says otherwise. */

const line = (page: Page) => page.locator("[data-energy-line]");
const sendButton = (page: Page) => page.getByTitle("Send", { exact: true });
const pen = (page: Page) => page.getByTitle(t("chat.input.ghostwriteTitle"), { exact: true });
const reply = (page: Page) => page.locator("[data-message-id]").last();
/** An amount as the page says one ahead. */
const AMOUNT = String.raw`\d+(?:\.\d+)?`;

/** Seven exchanges after the greeting: the next reply is the eighth, which sets an update of the memory off. */
const SEVEN = Array.from({ length: 14 }, (_, n) => (n % 2 ? `Reply ${(n + 1) / 2}.` : `Message ${n / 2 + 1}.`));
const FACTS = { pieces: [JSON.stringify({ facts: [{ content: "She keeps the key.", turn: 2 }], summary: "So far." })], credits: 0.18 };

test("what a reply and the pen take is there before either can be asked for, and says it is being worked out until it is known", async ({ page }) => {
  const convo = await makeConversation(page);
  await slowLink(page, 1_500);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toHaveText("Estimated cost: working it out…", { timeout: 30_000 });
  await page.locator("textarea").first().fill("Is there bread?");
  await expect(sendButton(page)).toBeDisabled();
  await expect(pen(page)).toBeDisabled();
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill ${AMOUNT}\u00a0Energy$`), { timeout: 30_000 });
  await expect(sendButton(page)).toBeEnabled();
  await expect(pen(page)).toBeEnabled();
});

test("the line says what a reply takes, then with the update of the memory the eighth sets off, and each button that asks for one names it", async ({ page }) => {
  const convo = await conversationWith(page, SEVEN);
  await scriptModel(page, "run", [{ pieces: ["The eighth."] }]);
  await scriptModel(page, "complete", [FACTS]);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply and memory ${AMOUNT} · quill ${AMOUNT}\u00a0Energy$`));
  const said = (await line(page).innerText()).match(new RegExp(`memory (${AMOUNT})`))![1];
  for (const name of ["Regenerate", "Continue the reply"]) {
    await expect(reply(page).getByTitle(`${name} · ${said}\u00a0Energy`, { exact: true })).toBeVisible();
  }

  await send(page, "Message 8.", 17);
  await expect(reply(page)).toContainText("The eighth.");
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill`));
});

test("a long message is counted in the reply's cost as it is typed, and a short one moves nothing", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  const cost = async () => Number((await line(page).innerText()).match(new RegExp(`reply (${AMOUNT})`))![1]);
  await expect(line(page)).toContainText("reply");
  const before = await cost();
  await page.locator("textarea").first().fill("Is there bread?");
  expect(await cost()).toBe(before);
  await page.locator("textarea").first().fill("A long evening at the harbour. ".repeat(400));
  await expect.poll(cost).toBeGreaterThan(before);
});

test("a story cut back by hand says what its next reply takes from then on", async ({ page }) => {
  const convo = await conversationWith(page, SEVEN);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText("reply and memory");
  await page.locator(`[data-message-id="${convo.messages[9].id}"]`).getByTitle("Delete from here").click();
  await answer(page, true);
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill`));
});

test("the panel says what Remember and Condense take, and nothing once they would ask nothing", async ({ page }) => {
  const convo = await conversationWith(page, ["Where is the key?", "Under the mat."]);
  await scriptModel(page, "complete", [FACTS]);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  const cost = page.locator("aside:has(textarea) [data-cost]");
  await expect(cost).toHaveText(new RegExp(`^Estimated cost: Remember 0\\.\\d+ · Condense 0\u00a0Energy$`));
  await page.getByRole("button", { name: "Remember", exact: true }).click();
  await expect(page.getByRole("button", { name: "She keeps the key.", exact: true })).toBeVisible();
  // Everything is read: the button would ask nothing.
  await expect(cost).toHaveText("Estimated cost: Remember 0 · Condense 0\u00a0Energy");
});

test("a card says what it takes before Generate can be pressed, and a brief that grows moves it once the typing pauses", async ({ page }) => {
  await open(page, "/characters/new");
  const cost = page.locator("[data-cost]");
  const brief = page.getByPlaceholder(/^Describe the character you want/);
  await expect(cost).toHaveText(new RegExp(`^Estimated cost: ${AMOUNT}\u00a0Energy$`));
  const before = await cost.innerText();
  await brief.fill("A thief of the docks, wary of everyone. ".repeat(150));
  await expect(page.getByRole("button", { name: "Generate the card" })).toBeEnabled();
  // What it said stays until the typing pauses: it never goes back to working it out.
  await expect(cost).toHaveText(new RegExp(`^Estimated cost: ${AMOUNT}\u00a0Energy$`));
  await expect(cost).not.toHaveText(before);
});

test("the settings say what each update of the automatic memory takes, where it is switched on", async ({ page }) => {
  await open(page, "/settings");
  await expect(page.locator("label", { has: page.getByRole("checkbox") }))
    .toContainText(new RegExp(`about every 6 replies\\. Each update takes about ${AMOUNT}\u00a0Energy, announced under the message box`));
});

/** How many calls the host was sent, of every kind. */
const asked = (page: Page) => page.evaluate(() => {
  const { store } = window.evermindFake!;
  store.pull();
  return store.model.runs.length + store.model.completions.length + store.model.streams.length;
});
/** A list at which any action takes more than the 20 Energy the person is asked about first. */
const DEAR = { read: 60_000, written: 120_000, left: 983.42 };
const question = (page: Page) => page.getByRole("alertdialog", { name: /^Use about [\d,]+ Energy\?$/ });

test.describe("an action foreseen over 20 Energy", () => {
  const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });
  /** A message of the story as `fields` change it. */
  const withLast = (page: Page, id: string, fields: Record<string, unknown>) => seed(page, async ({ story }, { id, fields }) => {
    const message = { id: crypto.randomUUID().replace(/-/g, ""), role: "assistant", variants: ["Under the mat."], active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00", ...fields };
    await story.append(id, message as never, message.id);
  }, { id, fields });
  const talk = async (page: Page, last: Record<string, unknown> | null = {}) => {
    const convo = await conversationWith(page, ["Where is the key?"]);
    if (last) await withLast(page, convo.id, last);
    return convo.id;
  };
  const chat = async (page: Page, last?: Record<string, unknown> | null) => {
    await open(page, `/chat/${await talk(page, last)}`);
    await expect(line(page)).toContainText("reply");
  };

  // One gesture a line, each what a person does to ask a model for something.
  const gestures: [string, (page: Page) => Promise<void>, (page: Page) => Promise<void>][] = [
    ["a message sent", chat, async (page) => {
      await page.locator("textarea").first().fill("And the door?");
      await sendButton(page).click();
    }],
    ["a reply written again", chat, (page) => reply(page).getByTitle(/^Regenerate · /).click()],
    ["a reply gone on with", chat, (page) => reply(page).getByTitle(/^Continue the reply · /).click()],
    ["the arrow past the last version", (page) => chat(page, { variants: ["Under the mat.", "On the shelf."], active_index: 1 }),
      (page) => reply(page).getByRole("button", { name: /^Next variant or regenerate · / }).click()],
    ["a reply that failed asked for again", (page) => chat(page, { role: "user", variants: ["And now?"], meta: { unanswered: { kind: "model_error", message: "" } } }),
      (page) => button(page, "Retry").click()],
    ["a reply cut at its length asked for again", (page) => chat(page, { meta: { ceiling: { 0: 1024 }, cut: { 0: { mode: "auto", length: "medium", thought: true } } } }),
      (page) => page.locator("[data-cut-actions]").getByRole("button").last().click()],
    ["a reply redone under a message changed", chat, async (page) => {
      const message = page.locator("[data-message-id]").nth(1);
      await message.getByTitle("Edit").click();
      await message.locator("textarea").fill("Where is the other key?");
      await message.getByRole("button", { name: "Save" }).click();
      await button(page, "Redo the reply").click();
    }],
    ["the pen", chat, (page) => pen(page).click()],
    ["Remember", chat, async (page) => {
      await openPanel(page);
      await button(page, "Remember").click();
    }],
    ["Condense", async (page) => {
      const id = await talk(page);
      await seed(page, async ({ data, story }, id) => {
        const { store, change } = window.evermindFake!;
        for (const facts of [Array.from({ length: 9 }, (_, i) => ({ content: `Fact ${i}.` })), [], []]) {
          await change(() => store.model.queue("complete", { pieces: [JSON.stringify({ facts, summary: "So far." })] }));
          await data.memories.extract(id);
          for (const role of ["user", "assistant"]) {
            const message = { id: crypto.randomUUID().replace(/-/g, ""), role, variants: ["And then?"], active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00" };
            await story.append(id, message as never, message.id);
          }
        }
        await change(() => void store.model.completions.splice(0));
      }, id);
      await open(page, `/chat/${id}`);
    }, async (page) => {
      await openPanel(page);
      await button(page, "Condense").click();
    }],
    ["a card", (page) => open(page, "/characters/new"), async (page) => {
      await page.getByPlaceholder(/^Describe the character you want/).fill("A thief of the docks.");
      await button(page, "Generate the card").click();
    }],
  ];

  for (const [name, prepare, press] of gestures) {
    test(`is asked about first, and a no asks nothing of a model: ${name}`, async ({ page }) => {
      await listing(page, DEAR);
      await prepare(page);
      await press(page);
      await expect(question(page)).toContainText("You have 983\u00a0Energy left.");
      expect(await asked(page)).toBe(0);
      await answer(page, false);
      // Nothing of the page says that something was asked for, and everything can be again.
      await expect(page.getByTitle("Stop generation")).toHaveCount(0);
      await expect(page.locator(".animate-spin")).toHaveCount(0);
      if (name === "a message sent") {
        const box = page.locator("textarea").first();
        await expect(box).toHaveValue("And the door?");
        await expect(box).toBeEditable();
        await expect(sendButton(page)).toBeEnabled();
        await expect(page.locator("[data-message-id]")).toHaveCount(3);
      }
      expect(await asked(page)).toBe(0);

      if (name === "a reply redone under a message changed") return; // its offer went with the press
      // A panel asked from stays open, and a message typed stays in its box.
      await (name === "Remember" || name === "Condense" ? button(page, name).click() : name === "a message sent" ? sendButton(page).click() : press(page));
      await answer(page, true);
      await expect.poll(() => asked(page)).toBe(1);
    });
  }

  test("is asked about only where the page said so", async ({ page }) => {
    // The ordinary prices: nobody is asked anything.
    await chat(page);
    await page.locator("textarea").first().fill("And the door?");
    await sendButton(page).click();
    await expect.poll(() => asked(page)).toBe(1);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  });
});

test.describe("the automatic memory", () => {
  const note = (page: Page) => page.locator("[data-energy-note]");
  /** The eighth message sent, whose reply sets the update off. */
  const eighth = async (page: Page, pass: Record<string, unknown>) => {
    await scriptModel(page, "run", [{ pieces: ["The eighth."], credits: 0.1 }]);
    await scriptModel(page, "complete", [pass as never]);
    const convo = await conversationWith(page, SEVEN);
    await open(page, `/chat/${convo.id}`);
    return convo.id;
  };
  const mark = (page: Page) => page.getByRole("img", { name: "This conversation's memory could not be updated" });

  test("an update is said as it runs, then with what it took, while what the next reply takes stays in sight", async ({ page }, info) => {
    await eighth(page, { ...FACTS, firstAfter: 3_500, credits: 0.1761 });
    await expect(line(page)).toContainText("reply and memory");
    await send(page, "Message 8.", 17);
    await expect(note(page)).toHaveText(new RegExp(`^Updating the memory: about ${AMOUNT}\u00a0Energy…$`));
    await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill`));
    const heard = page.locator("main [role=status].sr-only");
    await expect(heard).toContainText("Updating the memory");
    await expect(sendButton(page)).toBeVisible();
    await expect(note(page)).toHaveText("Memory updated: 0.18\u00a0Energy", { timeout: 8_000 });
    await expect(heard).toContainText("Memory updated");
    await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill`));
    if (info.project.name === "desktop") {
      // The panel beside the story has what was learnt, and its total what the update took too.
      await expect(page.getByRole("button", { name: "She keeps the key.", exact: true })).toBeVisible();
      await expect(page.locator("[data-spent-line]")).toContainText("0.28");
    }
    await expect(note(page)).toHaveCount(0, { timeout: 8_000 });
    await expect(heard).not.toContainText("Memory");
  });

  test("an update is said in its own conversation alone", async ({ page }) => {
    const other = await makeConversation(page);
    const id = await eighth(page, { ...FACTS, firstAfter: 3_000 });
    await expect(line(page)).toContainText("reply and memory");
    await send(page, "Message 8.", 17);
    await expect(note(page)).toContainText("Updating the memory");
    await open(page, `/chat/${other.id}`);
    await expect(line(page)).toContainText("reply");
    await expect.poll(async () => (await stored<{ facts: unknown[] }>(page, `f/${id}`))?.facts.length, { timeout: 15_000 }).toBe(1);
    // It is told as its memory is let go, which comes a moment after; and would stay said for six seconds.
    await expect.poll(async () => (await stored<{ running: unknown }>(page, `f/${id}`))?.running).toBeNull();
    await page.waitForTimeout(1_000);
    // Looked at once: asked again and again, a note that should not be there would be waited out.
    expect(await note(page).count()).toBe(0);
  });

  /** Every note said from now on, each once. */
  const notes = (page: Page) => page.evaluateHandle(() => {
    const seen: string[] = [];
    new MutationObserver(() => {
      const now = document.querySelector("[data-energy-note]")?.textContent;
      if (now && now !== seen.at(-1)) seen.push(now);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    return seen;
  });
  const closePanel = async (page: Page) => {
    const closer = page.getByRole("button", { name: "Close panel" });
    if (await closer.isVisible()) await closer.click();
  };

  test("an update that failed is never said to be done but is told with what it took, and the header says so at once", async ({ page }) => {
    await eighth(page, { pieces: ["Not what was asked for."], firstAfter: 1_500, credits: 0.1 });
    await closePanel(page);
    await expect(line(page)).toContainText("reply and memory");
    const seen = await notes(page);
    await send(page, "Message 8.", 17);
    await expect(note(page)).toContainText("Updating the memory");
    await expect(mark(page)).toBeVisible({ timeout: 10_000 });
    await expect(note(page)).toHaveText("The memory update came to nothing, but took 0.10\u00a0Energy.");
    await expect(page.locator("main [role=status].sr-only")).toContainText("The memory update came to nothing");
    await expect(note(page)).toHaveCount(0, { timeout: 8_000 });
    expect((await seen.jsonValue()).filter((said) => !said.startsWith("Updating"))).toHaveLength(1);
  });

  test("an update thrown away for what the person changed meanwhile is told with what it took, and is no failure", async ({ page }) => {
    const id = await eighth(page, { ...FACTS, firstAfter: 4_000 });
    await closePanel(page);
    await expect(line(page)).toContainText("reply and memory");
    const seen = await notes(page);
    await send(page, "Message 8.", 17);
    await expect(note(page)).toContainText("Updating the memory");
    const first = page.locator("[data-message-id]").nth(1);
    await first.getByTitle("Edit").click();
    await first.locator("textarea").fill("Said otherwise.");
    await first.getByRole("button", { name: "Save" }).click();
    await expect(first).toContainText("Said otherwise.");
    await expect(note(page)).toHaveText("The memory update came to nothing, but took 0.18\u00a0Energy.", { timeout: 15_000 });
    expect((await seen.jsonValue()).filter((said) => said.startsWith("Memory updated"))).toEqual([]);
    expect((await stored<{ facts: unknown[] }>(page, `f/${id}`))!.facts).toEqual([]);
    await expect(mark(page)).toHaveCount(0);
  });

  test("an update refused for want of Energy took nothing: no amount is told of it, and the header says so at once", async ({ page }) => {
    await eighth(page, { pieces: [], firstAfter: 1_000, fail: { code: "quota_exceeded", after: -1 } });
    await closePanel(page);
    await expect(line(page)).toContainText("reply and memory");
    const seen = await notes(page);
    await send(page, "Message 8.", 17);
    await expect(mark(page)).toBeVisible({ timeout: 10_000 });
    await expect(note(page)).toHaveCount(0);
    expect((await seen.jsonValue()).filter((said) => !said.startsWith("Updating"))).toEqual([]);
  });

  test("the one that makes three failures in a row says that it stopped, and Try again starts it again", async ({ page }) => {
    const id = await eighth(page, { pieces: ["Not what was asked for."], credits: 0.1 });
    await changeStore(page, (entries) => {
      const root = entries.get(`f/${id}`)!;
      root.value = { ...(root.value as object), misses: 2 };
    });
    await page.reload();
    await expect(line(page)).toContainText("reply and memory");
    await send(page, "Message 8.", 17);
    await expect.poll(() => asked(page)).toBe(2);
    await openPanel(page);
    const panel = page.locator("aside:has(textarea)");
    await expect(panel).toContainText("The automatic memory stopped after three failures in a row, so as not to spend your Energy for nothing. Press Try again to start it again.");
    await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill`));
    await scriptModel(page, "complete", [FACTS]);
    await panel.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(panel.getByRole("button", { name: "She keeps the key.", exact: true })).toBeVisible();
    await expect(panel).not.toContainText("The automatic memory stopped");
  });

  test("an update foreseen over 20 Energy waits for the person, says so at once, and leaves once they agree", async ({ page }, info) => {
    await listing(page, DEAR);
    await eighth(page, FACTS);
    await expect(line(page)).toContainText("reply");
    await page.locator("textarea").first().fill("Message 8.");
    await sendButton(page).click();
    await answer(page, true);
    await expect(reply(page)).toContainText("The eighth.");
    await expect(page.getByTitle("Stop generation")).toHaveCount(0);
    const panel = page.locator("aside:has(textarea)");
    // Nothing is come back to, and nothing else is asked for: the page is told. By the header's mark, or in the panel that
    // stands beside the story.
    if (info.project.name === "phone") {
      await expect(mark(page)).toBeVisible();
      await openPanel(page);
    }
    await expect(panel).toContainText("This update of the memory would take more than 20\u00a0Energy: it waits for your agreement. Press Try again to run it.");
    expect(await asked(page)).toBe(1);
    await panel.getByRole("button", { name: "Try again", exact: true }).click();
    await answer(page, true);
    await expect(panel.getByRole("button", { name: "She keeps the key.", exact: true })).toBeVisible();
    expect(await asked(page)).toBe(2);
  });
});

/** A message of the person's left without its reply for this, at the end of this story: unless told, one the host refused
 *  for want of Energy. */
const unanswered = (page: Page, id: string, kind = "model_no_credit") => seed(page, async ({ story }, { id, kind }) => {
  const message = { id: crypto.randomUUID().replace(/-/g, ""), role: "user", variants: ["And now?"], active_index: 0, meta: { unanswered: { kind, message: "" } }, created_at: new Date().toISOString().slice(0, 19) + "+00:00" };
  await story.append(id, message as never, message.id);
}, { id, kind });

test("a reply whose model thought through all the room there is offers a lighter way in place of Retry, which would end the same", async ({ page }) => {
  const convo = await conversationWith(page, ["Is there bread?"]);
  await unanswered(page, convo.id, "model_thinks_too_long");
  await open(page, `/chat/${convo.id}`);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "A lighter way to play" }).click();
  const sheet = page.getByRole("dialog", { name: "Way to play" });
  await sheet.getByRole("list").getByRole("button", { name: /^Light/ }).click();
  // Nothing is lighter: nothing is offered.
  await expect(page.locator("[data-way-chip]")).toHaveText("Light");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.locator(".chat-banner").getByRole("button")).toHaveCount(0);
});

/** From then on, a pen whose model thinks through all the room a call may be given: what it was measured to take leaves no
 *  more to give. */
const penThinksTooLong = async (page: Page) => {
  await changeStore(page, (entries) => void entries.set("hm/qwen3.8-flash", entry({ reasons: 1, reply_tokens_avg: { thinking: { avg: 20_000, n: 5 } } })));
  await scriptModel(page, "stream", [{ pieces: [], stop: "maxTokens", reasons: true }, { pieces: ["Where else?"] }]);
};

test("a pen whose model thought through all the room there is says what to change for as long as it takes to read it", async ({ page }) => {
  await page.clock.install();
  const convo = await conversationWith(page, ["Is there bread?"]);
  await penThinksTooLong(page);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText("reply");
  await pen(page).click();
  const advice = page.locator("[data-input-hint]");
  await expect(advice).toHaveText(t("anna.thinksTooLong"));
  // What is only said in passing is gone long before that.
  await page.clock.runFor(60_000);
  await expect(advice).toHaveText(t("anna.thinksTooLong"));
  await expect(advice).toBeInViewport({ ratio: 1 });
  // It goes with the next try.
  await pen(page).click();
  await expect(page.locator("textarea").first()).toHaveValue("Where else?");
  await expect(advice).toHaveText("");
});

test.describe("what is left of the person's Energy", () => {
  const note = (page: Page) => page.locator("[data-energy-note]");
  const SHORT = new RegExp(`^You have 0\\.05\u00a0Energy left: too little for a reply \\(up to ${AMOUNT}\u00a0Energy\\)\\.$`);
  const refused = { pieces: [], fail: { code: "quota_exceeded", after: -1 } };
  const lighter = (page: Page) => page.getByRole("button", { name: "A lighter way to play" });
  /** What the host says is left from now on, to the page open now as to those opened after it. */
  const leaves = async (page: Page, left: number) => {
    await listing(page, { left });
    await page.evaluate((key) => window.evermindFake!.change(() => {
      window.evermindFake!.store.model.setCatalog(JSON.parse(localStorage.getItem(key)!));
    }), CATALOG);
  };

  test("a reply refused for want of it says what is left, what a reply takes and what to do, and still does after a reload", async ({ page }) => {
    await listing(page, { left: 0.05 });
    await scriptModel(page, "run", [refused]);
    const convo = await makeConversation(page);
    await open(page, `/chat/${convo.id}`);
    await page.locator("textarea").first().fill("Is there bread?");
    await sendButton(page).click();
    for (let round = 0; round < 2; round++) {
      await expect(page.getByRole("alert")).toHaveText(
        "You do not have enough Energy left for this. Nothing is lost: Anna renews your Energy regularly, and you can try again then.");
      await expect(note(page)).toHaveText(SHORT);
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
      await lighter(page).click();
      const sheet = page.getByRole("dialog", { name: "Way to play" });
      await expect(sheet.getByRole("listitem")).toHaveCount(4);
      await page.keyboard.press("Escape");
      await page.reload();
    }
  });

  test("a balance under a reply is said before one is asked for, and stops nothing", async ({ page }) => {
    await listing(page, { left: 0.05 });
    await scriptModel(page, "run", [{ pieces: ["There is."] }]);
    const convo = await makeConversation(page);
    await open(page, `/chat/${convo.id}`);
    await expect(note(page)).toHaveText(SHORT);
    await expect(note(page)).toHaveCSS("color", await damageColour(page));
    await send(page, "Is there bread?", 3);
    await expect(reply(page)).toContainText("There is.");
  });

  test("the lighter way is not offered to the lightest, and is once it was made heavier", async ({ page }) => {
    await listing(page, { left: 0.05 });
    const convo = await conversationWith(page, ["Is there bread?"]);
    const light = (overrides: object | null) => seed(page, async ({ data }, { id, overrides }) => {
      await data.conversations.update(id, { play_style: "light", play_overrides: overrides } as never);
    }, { id: convo.id, overrides });
    await unanswered(page, convo.id);
    await light(null);
    await open(page, `/chat/${convo.id}`);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.locator("[data-way-chip]")).toHaveText("Light");
    await expect(lighter(page)).toHaveCount(0);
    await light({ reply_length: "long" });
    await open(page, `/chat/${convo.id}`);
    await expect(lighter(page)).toBeVisible();
  });

  test("a balance the host does not say draws nothing", async ({ page }) => {
    await listing(page, { left: null });
    await scriptModel(page, "run", [refused]);
    const convo = await makeConversation(page);
    await open(page, `/chat/${convo.id}`);
    await expect(line(page)).toContainText("reply");
    await page.locator("textarea").first().fill("Is there bread?");
    await sendButton(page).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(note(page)).toHaveCount(0);
  });

  test("a balance renewed is seen without a reload, once the page is come back to", async ({ page }) => {
    await page.clock.install();
    await listing(page, { left: 0.05 });
    const convo = await makeConversation(page);
    await open(page, `/chat/${convo.id}`);
    await expect(note(page)).toHaveText(SHORT);
    await leaves(page, 250);
    await page.clock.fastForward(61_000);
    await expect(note(page)).toHaveText(SHORT);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(note(page)).toHaveCount(0);
  });

  test("a refusal the balance said nothing of is looked into, once the host may be asked again", async ({ page }) => {
    await page.clock.install();
    await listing(page, { left: 250 });
    await scriptModel(page, "run", [refused]);
    const convo = await makeConversation(page);
    await open(page, `/chat/${convo.id}`);
    await expect(line(page)).toContainText("reply");
    await leaves(page, 0.05);
    await page.locator("textarea").first().fill("Is there bread?");
    await sendButton(page).click();
    await expect(page.getByRole("alert")).toBeVisible();
    expect(await note(page).count()).toBe(0);
    await page.clock.fastForward(61_000);
    await expect(note(page)).toHaveText(SHORT);
  });

  test("it is read again at a turn's end while it pays for few replies, and not while it pays for many", async ({ page }) => {
    await page.clock.install();
    await listing(page, { left: 250 });
    const convo = await makeConversation(page);
    await open(page, `/chat/${convo.id}`);
    await expect(line(page)).toContainText("reply");
    await leaves(page, 0.05);
    await page.clock.fastForward(61_000);
    await send(page, "Is there bread?", 3);
    await expect(line(page)).toContainText("reply");
    expect(await note(page).count()).toBe(0);

    // Of an opening that reads one, which pays for a few replies still.
    await leaves(page, 1.2);
    await page.reload();
    await expect(line(page)).toContainText("reply");
    expect(await note(page).count()).toBe(0);
    await leaves(page, 0.05);
    await page.clock.fastForward(61_000);
    await send(page, "And water?", 5);
    await expect(note(page)).toHaveText(SHORT);
  });
});

/** Holds the next write of a key that starts so, in the page open now, until `letGo`; or refuses it then. */
async function held(page: Page, prefix: string): Promise<(how?: "refused") => Promise<void>> {
  await page.evaluate((prefix) => {
    const { host } = window.evermindFake!;
    let caught = false;
    host.beforeCall = (call, key) => {
      if (caught || call !== "set" || !key.startsWith(prefix)) return;
      caught = true;
      return new Promise<void>((resolve) => {
        (window as unknown as { letGo: (how?: string) => void }).letGo = (how) => {
          if (how) host.failNext("set", "quota_exceeded");
          resolve();
        };
      });
    };
  }, prefix);
  return async (how) => {
    await page.waitForFunction(() => "letGo" in window);
    await page.evaluate((how) => (window as unknown as { letGo: (how?: string) => void }).letGo(how), how);
  };
}

test.describe("a way of playing changed", () => {
  const COUNTING = "Estimated cost: working it out…";
  const note = (page: Page) => page.locator("[data-energy-note]");
  const rows = (page: Page) => page.getByRole("dialog").getByRole("list").getByRole("button");
  /** Holds whatever works out what each action takes, in the page open now, which alone asks what is known of a model; gives
   *  what lets it go. */
  const counted = async (page: Page) => {
    await page.evaluate(() => {
      const gate = new Promise<void>((open) => ((window as unknown as { letGo: () => void }).letGo = open));
      window.evermindFake!.host.beforeCall = (call, key) => (call === "list" && key.startsWith("hm/") ? gate : undefined);
    });
    return () => page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
  };
  const openWays = async (page: Page) => {
    await page.locator("[data-way-chip]").click();
    await expect(rows(page)).toHaveCount(4);
  };
  const figures = async (page: Page) => {
    await expect(line(page)).toContainText(/\d/);
    return line(page).innerText();
  };

  test("what each action takes is said to be worked out again, in the room the last figures took, and the buttons wait for it", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await speaks(page, "de");
    await listing(page, { left: 0.05 });
    const convo = await conversationWith(page, SEVEN);
    await open(page, `/chat/${convo.id}`);
    const before = await figures(page);
    await expect(note(page)).toContainText("zu wenig");
    await page.locator("textarea").first().fill("Und die Tür?");
    const send = page.getByTitle(t("chat.input.sendTitle", {}, "de"), { exact: true });
    const quill = page.getByTitle(t("chat.input.ghostwriteTitle", {}, "de"), { exact: true });
    const again = reply(page).getByTitle(new RegExp(`^${t("chat.message.regenerateTitle", {}, "de")}`));
    for (const button of [send, quill, again]) await expect(button).toBeEnabled();
    const places = () => page.locator("[data-chat-input], [data-chat-input] textarea, [data-way-chip], [data-energy-note], [data-energy-line]")
      .evaluateAll((all) => all.map((el) => { const { x, y, width, height } = el.getBoundingClientRect(); return [x, y, width, height].map(Math.round); }));
    const placed = await places();

    await openWays(page);
    const letGo = await counted(page);
    await rows(page).filter({ hasText: t("ways.names.maximum", {}, "de") }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(line(page)).toHaveText(t("anna.cost.counting", {}, "de"));
    // What a reply was said to take is in that note too.
    await expect(note(page)).toHaveText("");
    for (const button of [send, quill, again]) await expect(button).toBeDisabled();
    expect(await places()).toEqual(placed);
    // The room is kept by words nobody can read.
    for (const kept of [line(page), note(page)]) {
      expect(await kept.evaluate((el) => getComputedStyle(el, "::before").visibility)).toBe("hidden");
    }
    await letGo();
    expect(await figures(page)).not.toBe(before);
    await expect(note(page)).toContainText("zu wenig");
    for (const button of [send, quill, again]) await expect(button).toBeEnabled();
  });

  test("the buttons wait no longer than twelve seconds for it, each time", async ({ page }) => {
    await page.clock.install();
    const convo = await conversationWith(page, ["Where is the key?", "Under the mat."]);
    await open(page, `/chat/${convo.id}`);
    await figures(page);
    for (const way of [/^Light/, /^Maximum/]) {
      await openWays(page);
      const letGo = await counted(page);
      await rows(page).filter({ hasText: way }).click();
      await expect(line(page)).toHaveText(COUNTING);
      await page.clock.runFor(11_000);
      await expect(pen(page)).toBeDisabled();
      await page.clock.runFor(1_500);
      await expect(pen(page)).toBeEnabled();
      await expect(line(page)).toHaveText(COUNTING);
      await letGo();
      await figures(page);
    }
  });

  test("so it is for an adjustment made in the sheet, and the figures come by themselves when its own reading fails", async ({ page }) => {
    const convo = await conversationWith(page, ["Where is the key?", "Under the mat."]);
    await open(page, `/chat/${convo.id}`);
    const before = await figures(page);
    await openWays(page);
    await page.evaluate((id) => {
      const { host } = window.evermindFake!;
      let saved = false;
      let refused = false;
      host.beforeCall = (call, key) => {
        if (key !== `c/${id}`) return;
        saved ||= call === "set";
        if (!saved || refused || call !== "list") return;
        refused = true;
        throw Object.assign(new Error("Not now."), { code: "invalid_path" });
      };
    }, convo.id);
    await page.getByRole("dialog").getByText(t("ways.sheet.adjust")).click();
    await page.getByRole("dialog").getByRole("button", { name: t("ways.length.long"), exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect.poll(() => line(page).innerText()).toMatch(/\d/);
    expect(await line(page).innerText()).not.toBe(before);
    await expect(pen(page)).toBeEnabled();
  });

  test("so it is for one changed in another window, as the page finds it", async ({ page }) => {
    const convo = await conversationWith(page, ["Where is the key?", "Under the mat."]);
    await open(page, `/chat/${convo.id}`);
    const before = await figures(page);
    const other = await page.context().newPage();
    await seed(other, ({ data }, id) => data.conversations.update(id, { play_style: "maximum" } as never), convo.id);
    await other.close();
    const letGo = await counted(page);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(line(page)).toHaveText(COUNTING);
    await letGo();
    expect(await figures(page)).not.toBe(before);
  });
});

test.describe("a wait is seen", () => {
  const preparing = (page: Page) => page.locator(".animate-pulse-soft");
  const talk = async (page: Page) => {
    const convo = await conversationWith(page, ["Where is the key?"]);
    await seed(page, async ({ story }, id) => {
      const message = { id: crypto.randomUUID().replace(/-/g, ""), role: "assistant", variants: ["Under the mat.", "On the shelf."], active_index: 1, meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00" };
      await story.append(id, message as never, message.id);
    }, convo.id);
    await scriptModel(page, "run", [{ pieces: [" Or by the door."], firstAfter: 2_500 }]);
    await open(page, `/chat/${convo.id}`);
    await expect(line(page)).toContainText("reply");
  };

  for (const [name, press] of [
    ["written again", (page: Page) => reply(page).getByTitle(/^Regenerate/).click()],
    ["gone on with", (page: Page) => reply(page).getByTitle(/^Continue the reply/).click()],
    ["past the last version", (page: Page) => reply(page).getByRole("button", { name: /^Next variant or regenerate/ }).click()],
  ] as const) {
    test(`a reply ${name} says at once that it is being prepared, and counts from the press`, async ({ page }) => {
      await talk(page);
      const letGo = await held(page, "t/");
      await press(page);
      await expect(preparing(page)).toHaveText("Vane is preparing a reply…", { timeout: 1_500 });
      await expect(preparing(page)).toBeInViewport();
      await expect(page.locator("main [role=status].sr-only")).toContainText("Vane is preparing a reply…");
      // Nothing else is asked for meanwhile, and there is no turn to stop yet.
      await expect(page.getByTitle(/^Regenerate/)).toHaveCount(0);
      await expect(page.getByTitle("Stop generation")).toHaveCount(0);
      await page.locator("textarea").first().fill("And the door?");
      await expect(sendButton(page)).toBeDisabled();
      await expect(pen(page)).toBeDisabled();
      await expect(preparing(page)).toHaveText("Vane is preparing a reply… 3 s", { timeout: 5_000 });
      await letGo();
      await expect(page.getByTitle("Stop generation")).toBeVisible();
      // Its seconds go on from there, rather than from the turn's beginning: not even for a page come back to, which
      // asks how long the turn has been running.
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(800);
      expect(await preparing(page).innerText()).toMatch(/… [3-9] s$/);
      await expect(reply(page)).toContainText("Or by the door.");
      await expect(preparing(page)).toHaveCount(0);
    });
  }

  test("one refused goes back to the reply as it was, with why, and the focus to its button", async ({ page }) => {
    await talk(page);
    const letGo = await held(page, "t/");
    const again = reply(page).getByTitle(/^Regenerate/);
    await again.focus();
    await page.keyboard.press("Enter");
    await expect(preparing(page)).toBeVisible();
    await letGo("refused");
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(preparing(page)).toHaveCount(0);
    await expect(again).toBeFocused();
    expect(await asked(page)).toBe(0);
  });

  test("the pen says that it writes from the third second, and what each action takes stays", async ({ page }) => {
    await talk(page);
    await scriptModel(page, "stream", [{ pieces: ["Where else?"], firstAfter: 5_500 }]);
    await pen(page).click();
    const note = page.locator("[data-energy-note]");
    await expect(note).toHaveText("The model is writing your line… 3 s", { timeout: 6_000 });
    await expect(line(page)).toContainText("reply");
    await expect(page.locator("textarea").first()).toHaveValue("Where else?");
    await expect(note).toHaveCount(0);
  });

  test("the pen pressed from the folded row turns on the button that opens it", async ({ page }) => {
    await page.setViewportSize({ width: 280, height: 640 });
    await talk(page);
    await scriptModel(page, "stream", [{ pieces: ["Where else?"], firstAfter: 2_000 }]);
    const more = page.getByRole("button", { name: t("chat.input.more"), exact: true });
    await more.click();
    await page.getByRole("button", { name: t("chat.input.penLabel"), exact: true }).click();
    await expect(more.locator(".animate-spin")).toBeVisible();
    await expect(page.locator("textarea").first()).toHaveValue("Where else?");
    await expect(more.locator(".animate-spin")).toHaveCount(0);
  });

  test("a storage slow to answer is said after three seconds at the top, over no button and moving nothing, and no more once it has", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await talk(page);
    const slow = page.locator("[data-slow]");
    const boxes = () => page.locator("header button:visible, header a:visible").evaluateAll((all) => all.map((el) => JSON.stringify(el.getBoundingClientRect())));
    await page.getByTitle(t("chat.header.renameTitle"), { exact: true }).click();
    await page.locator("header input").fill("The key");
    const letGo = await held(page, "c/");
    await page.locator("header input").press("Enter");
    await expect(page.locator("header input")).toHaveCount(0);
    const before = await boxes();
    await page.waitForTimeout(2_000);
    await expect(slow).toHaveText("");
    await expect(slow).toHaveText("Anna is taking a while to answer…", { timeout: 2_500 });
    await expect(slow).toHaveRole("status");
    expect(await boxes()).toEqual(before);
    const covers = await page.evaluate(() => {
      const said = document.querySelector("[data-slow] > *")!.getBoundingClientRect();
      const over = (box: DOMRect) => box.left < said.right && box.right > said.left && box.top < said.bottom && box.bottom > said.top;
      return {
        inside: said.left >= 0 && said.right <= innerWidth,
        drawn: [...document.querySelectorAll("header button svg, header a svg, header h1")].filter((el) => over(el.getBoundingClientRect())).length,
        // A touch there still goes to what is under it.
        pressed: [...document.querySelectorAll<HTMLElement>("header button, header a")].filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && !el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + 2));
        }).length,
      };
    });
    expect(covers).toEqual({ inside: true, drawn: 0, pressed: 0 });
    await letGo();
    await expect(slow).toHaveText("");
    await expect(page.locator("header")).toContainText("The key");
  });
});

/** The area a finger is given around an icon, wider than the icon's own button, which is drawn whole. */
const FINGER = / wide in [12]\d$/;

// The ordinary text of a phone, then the largest it sets, which a page draws from a root twice as large.
for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`what each action takes is read whole on a phone, in ${locale}`, async ({ page, hasTouch }) => {
    test.skip(!hasTouch, "a phone's widths");
    test.slow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await speaks(page, locale);
    const say = (key: string, vars?: Record<string, string | number>) => t(key, vars, locale);
    const holds = async (screen: string, within: string) => {
      for (const [width, root] of [[390, "16px"], [320, "16px"], [390, "32px"], [320, "32px"]] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), root);
        await page.waitForFunction((size) => getComputedStyle(document.documentElement).fontSize === size, root);
        expect.soft((await misfits(page, within, { words: true })).filter((one) => !FINGER.test(one)), `${screen}, at ${width}px, a root of ${root}`).toEqual([]);
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ""));
    };
    /** The words of a sentence around its amounts. */
    const around = (key: string) => say(key).split(/\{\w+\}/);

    for (const [said, key] of [[2, "anna.cost.ahead"], [14, "anna.cost.aheadMemory"]] as const) {
      const convo = await conversationWith(page, SEVEN.slice(0, said));
      await open(page, `/chat/${convo.id}`);
      for (const words of around(key)) await expect(line(page)).toContainText(words);
      await holds(key, "[data-status-row]");
    }
    await page.getByRole("button", { name: say("chat.header.memorySettingsAriaLabel") }).click();
    for (const words of around("anna.cost.panel")) await expect(page.locator("aside:has(textarea) [data-cost]")).toContainText(words);
    await holds("the panel", "aside:has(textarea) div:has(> [data-cost])");
    await open(page, "/characters/new");
    await expect(page.locator("[data-cost]")).toContainText(around("anna.cost.one")[0]);
    await holds("a new card", "div:has(> [data-cost])");

    // An update of the memory as it runs, then once it is done or came to nothing, in the row; and the two ways it stops, in
    // the panel.
    let id = "";
    for (const [answers, key] of [[{ pieces: ["Not what was asked for."], credits: 0.25 }, "anna.memory.unkept"], [FACTS, "anna.memory.done"]] as const) {
      await scriptModel(page, "run", [{ pieces: ["The eighth."] }]);
      await scriptModel(page, "complete", [{ ...answers, pieces: [...answers.pieces], firstAfter: 4_000 }]);
      ({ id } = await conversationWith(page, SEVEN));
      await open(page, `/chat/${id}`);
      await expect(line(page)).toContainText(/\d/);
      await page.locator("textarea").first().fill("Message 8.");
      await page.getByTitle(say("chat.input.sendTitle"), { exact: true }).click();
      await expect(page.locator("[data-energy-note]")).toContainText(around("anna.memory.running")[0], { timeout: 15_000 });
      if (key === "anna.memory.done") await holds("anna.memory.running", "[data-status-row]");
      await expect(page.locator("[data-energy-note]")).toContainText(around(key)[0], { timeout: 15_000 });
      await holds(key, "[data-status-row]");
    }
    for (const kind of ["paused", "heavy"]) {
      await changeStore(page, (entries) => {
        const root = entries.get(`f/${id}`)!;
        root.value = { ...(root.value as object), failed: { pass: { error: "", kind: `memory_${kind}`, operation: "pass" }, last: "pass" } };
      });
      await page.reload();
      await page.getByRole("button", { name: say("chat.header.memorySettingsAriaLabel") }).click();
      await expect(page.locator("aside:has(textarea)")).toContainText(say(`anna.memory.${kind}`));
      await expect(page.locator("aside:has(textarea) [data-cost]")).toHaveCount(2);
      await holds(`a memory ${kind}`, "aside:has(textarea) div:has(> [data-cost])");
    }

    // The pen that writes for long, and a storage slow to answer.
    await scriptModel(page, "stream", [{ pieces: ["Where else?"], firstAfter: 6_000 }]);
    await open(page, `/chat/${(await conversationWith(page, ["Is there bread?", "There is."])).id}`);
    await page.getByTitle(say("chat.input.ghostwriteTitle"), { exact: true }).click();
    await expect(page.locator("[data-energy-note]")).toContainText(around("anna.penWriting")[0]);
    await holds("anna.penWriting", "[data-status-row]");
    await expect(page.locator("textarea").first()).toHaveValue("Where else?");
    await page.getByTitle(say("chat.header.renameTitle"), { exact: true }).click();
    await page.locator("header input").fill("The key");
    const letGo = await held(page, "c/");
    await page.locator("header input").press("Enter");
    await expect(page.locator("[data-slow]")).toHaveText(say("anna.slow"));
    await holds("anna.slow", "[data-slow]");
    await letGo();

    // A reply refused for want of Energy, and what is left.
    await listing(page, { left: 0.05 });
    const short = await conversationWith(page, ["Is there bread?"]);
    await unanswered(page, short.id);
    await open(page, `/chat/${short.id}`);
    await expect(page.locator("[data-energy-note]")).toContainText(around("anna.short")[1]);
    await holds("anna.short", "[data-status-row]");
    await expect(page.getByRole("button", { name: say("anna.lighter") })).toBeVisible();
    await holds("the banner of a reply refused", ".chat-banner");

    await listing(page, DEAR);
    await open(page, `/chat/${(await conversationWith(page, SEVEN)).id}`);
    await reply(page).getByTitle(new RegExp(`^${say("chat.message.regenerateTitle")} · `)).click();
    await expect(page.getByRole("alertdialog").getByRole("button", { name: say("anna.heavy.go"), exact: true })).toBeVisible();
    await holds("the question before a heavy action", "[role=alertdialog]");
    await page.keyboard.press("Escape");
    await open(page, "/settings");
    const [before] = around("settings.autoMemoryHint.after@anna");
    await expect(page.locator("label", { hasText: before })).not.toContainText("…");
    await holds("the settings", "section:has(input[type=checkbox])");

    // The advice of a pen that will not write, which stays.
    await listing(page);
    const thinks = await conversationWith(page, ["Is there bread?"]);
    await penThinksTooLong(page);
    await open(page, `/chat/${thinks.id}`);
    await page.getByTitle(say("chat.input.ghostwriteTitle"), { exact: true }).click();
    await expect(page.locator("[data-input-hint]")).toHaveText(say("anna.thinksTooLong"));
    await holds("the pen's advice", "[data-chat-input]");
  });
}

// A title in large letters: no word of it is cut, nor its question mark left alone on a line.
for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`the question before an action, dear or unknown, is read whole at the largest text, in ${locale}`, async ({ page, hasTouch }) => {
    test.skip(!hasTouch, "a phone's widths");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.clock.install();
    await speaks(page, locale);
    await listing(page, DEAR);
    const { id } = await conversationWith(page, ["Is there bread?", "There is."]);
    const asks = async (title: RegExp | string) => {
      await reply(page).getByTitle(new RegExp(`^${t("chat.message.regenerateTitle", {}, locale)}`)).click();
      const question = page.getByRole("alertdialog", { name: title, exact: true });
      await expect(question).toBeVisible();
      for (const [width, root] of [[390, "16px"], [320, "16px"], [390, "32px"], [320, "32px"]] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), root);
        for (const within of ["[role=alertdialog]", "[role=alertdialog] h2"]) {
          const wrong = await misfits(page, within, { words: true, syllables: within.endsWith("h2") });
          expect.soft(wrong.filter((one) => !FINGER.test(one)), `${title}, ${within} at ${width}px, a root of ${root}`).toEqual([]);
        }
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ""));
      await question.getByRole("button", { name: t("common.cancel", {}, locale), exact: true }).click();
    };
    await open(page, `/chat/${id}`);
    await expect(line(page)).toContainText(/\d/);
    const [before, after] = t("anna.heavy.question", {}, locale).split("{amount}").map((words) => words.replace(/\s/g, "\\s").replace("?", "\\?"));
    await asks(new RegExp(`^${before}[\\d.,\\s]+Energy${after}$`));

    await open(page, "/settings");
    await page.evaluate(() => {
      const never = new Promise<void>(() => {});
      window.evermindFake!.host.beforeCall = (call, key) => (call === "list" && key.startsWith("hm/") ? never : undefined);
    });
    await open(page, `/chat/${id}`);
    await expect(line(page)).toHaveText(t("anna.cost.counting", {}, locale));
    await page.clock.runFor(12_500);
    await asks(t("anna.heavy.unknown", {}, locale));
  });
}

/** Over the box, a line of the story's own text at least. */
const roomToRead = (page: Page, where: string) => expect.poll(() => page.evaluate(() => {
  const text = document.querySelector("[data-message-text]")!;
  return document.querySelector("[data-story]")!.clientHeight - parseFloat(getComputedStyle(text).lineHeight);
}), { message: where }).toBeGreaterThanOrEqual(0);

test("with a keyboard up and the largest text, the figures stay on the screen and the story over the box", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "a phone's keyboard");
  await speaks(page, "de");
  await listing(page, { left: 0.05 });
  const convo = await conversationWith(page, SEVEN);
  for (const [width, height, root] of [[423, 457, "16px"], [320, 400, "16px"], [423, 457, "32px"], [390, 457, "32px"], [320, 400, "32px"]] as const) {
    await page.setViewportSize({ width, height });
    await open(page, `/chat/${convo.id}`);
    await page.evaluate((size) => (document.documentElement.style.fontSize = size), root);
    const where = `${width}x${height}, a root of ${root}`;
    await expect(page.locator("[data-energy-note]"), where).toContainText("zu wenig");
    await expect(line(page), where).toBeInViewport({ ratio: 1 });
    await roomToRead(page, where);
  }

  // Lower still, there is no room for the story: what each action takes stays whole.
  await page.setViewportSize({ width: 320, height: 315 });
  await expect(line(page)).toBeInViewport({ ratio: 1 });
  await expect(page.locator("[data-energy-note]")).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 320, height: 400 });

  // The longest that is told there, on the last of those pages.
  await listing(page);
  await scriptModel(page, "run", [{ pieces: ["The eighth."] }]);
  await scriptModel(page, "complete", [{ pieces: ["Not what was asked for."], firstAfter: 500, credits: 0.25 }]);
  await open(page, `/chat/${convo.id}`);
  await page.evaluate(() => (document.documentElement.style.fontSize = "32px"));
  await expect(line(page)).toContainText(/\d/);
  await page.locator("textarea").first().fill("Nachricht 8.");
  await page.getByTitle(t("chat.input.sendTitle", {}, "de"), { exact: true }).click();
  await expect(page.locator("[data-energy-note]")).toContainText("ohne Ergebnis", { timeout: 15_000 });
  await expect(line(page)).toBeInViewport({ ratio: 1 });
  await roomToRead(page, "an update that came to nothing");
});
