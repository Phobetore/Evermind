import { expect, test, type Page } from "@playwright/test";
import { misfits, t } from "../e2e/fixtures";
import { answer, changeStore, conversationWith, listing, makeConversation, open, openPanel, scriptModel, seed, send, slowLink, speaks, stored } from "./fixtures";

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

  test("an update that failed is never said to be done, and the header says so at once", async ({ page }) => {
    await eighth(page, { pieces: ["Not what was asked for."], firstAfter: 1_500, credits: 0.1 });
    const closer = page.getByRole("button", { name: "Close panel" });
    if (await closer.isVisible()) await closer.click();
    await expect(line(page)).toContainText("reply and memory");
    const notes = await page.evaluateHandle(() => {
      const seen: string[] = [];
      new MutationObserver(() => {
        const now = document.querySelector("[data-energy-note]")?.textContent;
        if (now && now !== seen.at(-1)) seen.push(now);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
      return seen;
    });
    await send(page, "Message 8.", 17);
    await expect(note(page)).toContainText("Updating the memory");
    await expect(mark(page)).toBeVisible({ timeout: 10_000 });
    await expect(note(page)).toHaveCount(0);
    expect((await notes.jsonValue()).filter((said) => !said.startsWith("Updating"))).toEqual([]);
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

  test("an update foreseen over 20 Energy waits for the person, and leaves once they agree", async ({ page }) => {
    await listing(page, DEAR);
    await eighth(page, FACTS);
    await expect(line(page)).toContainText("reply");
    await page.locator("textarea").first().fill("Message 8.");
    await sendButton(page).click();
    await answer(page, true);
    await expect(reply(page)).toContainText("The eighth.");
    await expect(page.getByTitle("Stop generation")).toHaveCount(0);
    await openPanel(page);
    const panel = page.locator("aside:has(textarea)");
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(panel).toContainText("This update of the memory would take more than 20\u00a0Energy: it waits for your agreement. Press Try again to run it.", { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    expect(await asked(page)).toBe(1);
    await panel.getByRole("button", { name: "Try again", exact: true }).click();
    await answer(page, true);
    await expect(panel.getByRole("button", { name: "She keeps the key.", exact: true })).toBeVisible();
    expect(await asked(page)).toBe(2);
  });
});

/** The area a finger is given around an icon, wider than the icon's own button, which is drawn whole. */
const FINGER = / wide in [12]\d$/;

// The ordinary text of a phone, then the largest it sets, which a page draws from a root twice as large.
for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`what each action takes is read whole on a phone, in ${locale}`, async ({ page, hasTouch }) => {
    test.skip(!hasTouch, "a phone's widths");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await speaks(page, locale);
    const say = (key: string, vars?: Record<string, string | number>) => t(key, vars, locale);
    const holds = async (screen: string, within: string) => {
      for (const [width, root] of [[390, "16px"], [320, "16px"], [320, "32px"]] as const) {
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

    // An update of the memory as it runs, then once it is done, in the row; and the two ways it stops, in the panel.
    await scriptModel(page, "run", [{ pieces: ["The eighth."] }]);
    await scriptModel(page, "complete", [{ ...FACTS, firstAfter: 5_000 }]);
    const { id } = await conversationWith(page, SEVEN);
    await open(page, `/chat/${id}`);
    await expect(line(page)).toContainText(/\d/);
    await page.locator("textarea").first().fill("Message 8.");
    await page.getByTitle(say("chat.input.sendTitle"), { exact: true }).click();
    for (const key of ["anna.memory.running", "anna.memory.done"]) {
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
  });
}
