import { expect, test, type Page } from "@playwright/test";
import { t } from "../e2e/fixtures";
import { answer, conversationWith, listing, makeConversation, open, openPanel, scriptModel, seed, stored } from "./fixtures";

/** A press goes by what the page says of it, which is never older than what the press will send: what an action takes is
 *  worked out again after whatever changes it, and a press made before that waits for it. */

const line = (page: Page) => page.locator("[data-energy-line]");
const box = (page: Page) => page.locator("textarea").first();
const sendButton = (page: Page) => page.getByTitle("Send", { exact: true });
const pen = (page: Page) => page.getByTitle(t("chat.input.ghostwriteTitle"), { exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const question = (page: Page) => page.getByRole("alertdialog", { name: /^Use about [\d,.]+\s?Energy\?$/ });
const unknown = (page: Page) => page.getByRole("alertdialog", { name: t("anna.heavy.unknown"), exact: true });
const COUNTING = t("anna.cost.counting");
const STORY = ["Where is the key?", "Under the mat."];
/** A list at which a short reply takes about half of the 20 Energy a person is asked about first. */
const HALF = { read: 5_000, written: 10_000 };

/** What the line says an action takes, the update of the memory a reply sets off with it. */
const figure = async (page: Page, name: "reply" | "quill") => {
  const said = new RegExp(`${name}(?: and memory)? (\\d[\\d.,]*)`);
  await expect(line(page)).toContainText(said);
  return Number((await line(page).innerText()).match(said)![1].replace(",", ""));
};
/** How many calls the host was sent, of every kind. */
const asked = (page: Page) => page.evaluate(() => {
  const { store } = window.evermindFake!;
  store.pull();
  return store.model.runs.length + store.model.completions.length + store.model.streams.length;
});

type Held = { letGo: () => void; hold?: () => void };
/** Holds whatever works out what an action takes, which alone asks what is known of a model; gives what lets it go. `once`:
 *  the first of it alone, the others answered. */
async function counted(page: Page, { once = false } = {}): Promise<() => Promise<void>> {
  await page.evaluate((once) => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    let caught = false;
    (window as unknown as Held).letGo = () => {
      window.evermindFake!.host.beforeCall = null;
      open();
    };
    window.evermindFake!.host.beforeCall = (call, key) => {
      if (call !== "list" || !key.startsWith("hm/") || (once && caught)) return;
      caught = true;
      return gate;
    };
  }, once);
  return () => page.evaluate(() => (window as unknown as Held).letGo());
}

const chat = async (page: Page, said = STORY) => {
  const convo = await conversationWith(page, said);
  await open(page, `/chat/${convo.id}`);
  await figure(page, "reply");
  return convo.id;
};
/** The person's first message made so long that its reply takes over 20 Energy. */
const lengthen = async (page: Page) => {
  const message = page.locator("[data-message-id]").nth(1);
  await message.getByTitle("Edit").click();
  await message.locator("textarea").fill("Where is the other key? ".repeat(700));
  await message.getByRole("button", { name: "Save" }).click();
  await expect(message.locator("textarea")).toHaveCount(0);
};
const shutPanel = async (page: Page) => {
  const shut = button(page, "Close panel");
  if (await shut.isVisible()) await shut.click();
};

test.describe("after a message was changed", () => {
  for (const when of ["once it is worked out again", "before it is"] as const) {
    test(`a reply redone is asked about by what it takes now, ${when}`, async ({ page }) => {
      await listing(page, HALF);
      await chat(page);
      expect(await figure(page, "reply")).toBeLessThan(20);
      const letGo = when === "before it is" ? await counted(page) : null;
      await lengthen(page);
      if (!letGo) await expect.poll(() => figure(page, "reply")).toBeGreaterThan(20);
      await button(page, "Redo the reply").click();
      if (letGo) {
        // The press is heard: it waits, as the line says, and no other can be made.
        await expect(line(page)).toHaveText(COUNTING);
        await expect(pen(page)).toBeDisabled();
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
        expect(await asked(page)).toBe(0);
        await letGo();
      }
      await expect(question(page)).toBeVisible();
      expect(await asked(page)).toBe(0);
      await answer(page, true);
      await expect.poll(() => asked(page)).toBe(1);
    });
  }

  test("a message sent then waits in its box, and leaves once, as it was when it was sent", async ({ page }) => {
    await listing(page, HALF);
    await chat(page);
    const letGo = await counted(page);
    await lengthen(page);
    await box(page).fill("And the door?");
    await sendButton(page).click();
    await expect(sendButton(page).locator(".animate-spin")).toBeVisible();
    await expect(box(page)).not.toBeEditable();
    await expect(line(page)).toHaveText(COUNTING);
    expect(await asked(page)).toBe(0);
    await letGo();
    await expect(question(page)).toBeVisible();
    await answer(page, false);
    await expect(box(page)).toHaveValue("And the door?");
    await expect(box(page)).toBeEditable();
    await expect(page.locator(".animate-spin")).toHaveCount(0);
    await sendButton(page).click();
    await answer(page, true);
    await expect.poll(() => asked(page)).toBe(1);
  });

  test("a page left while it is worked out asks nothing of where the person went", async ({ page }) => {
    await page.clock.install();
    await listing(page, HALF);
    await chat(page);
    const letGo = await counted(page);
    await lengthen(page);
    await box(page).fill("And the door?");
    await sendButton(page).click();
    await expect(line(page)).toHaveText(COUNTING);
    await page.evaluate(() => (location.hash = "#/settings"));
    await expect(page.getByRole("checkbox").first()).toBeVisible();
    await letGo();
    // Nor once nobody could say any more.
    await page.clock.runFor(13_000);
    expect(await page.getByRole("alertdialog").count()).toBe(0);
    expect(await asked(page)).toBe(0);
  });
});

test.describe("what an action takes is worked out again", () => {
  test("once the pen is over, whatever came of it: one whose model only thought says what the next takes", async ({ page }) => {
    await listing(page);
    await chat(page);
    const before = [await figure(page, "reply"), await figure(page, "quill")];
    await scriptModel(page, "stream", [{ pieces: [], stop: "maxTokens", usage: { prompt: 200, completion: 500, reasoning: 500 }, credits: 0.1 }]);
    await pen(page).click();
    await expect(page.locator("[data-input-hint]")).toContainText("thinking");
    await expect.poll(async () => await figure(page, "reply") / before[0]).toBeGreaterThan(3);
    expect(await figure(page, "quill") / before[1]).toBeGreaterThan(3);
  });

  const cost = (page: Page) => page.locator("aside:has(textarea) [data-cost]").first();
  const says = async (page: Page, name: "Remember" | "Condense") => Number((await cost(page).innerText()).match(new RegExp(`${name} ([\\d.]+)`))?.[1]);

  test("after a Remember that failed: what the next takes may be far more", async ({ page }) => {
    await listing(page);
    await chat(page, [...STORY, "And the door?", "Locked."]);
    const cut = (completion: number) => ({ pieces: ["Not what was asked"], stop: "maxTokens" as const, usage: { prompt: 900, completion } });
    await scriptModel(page, "complete", [cut(2048), cut(8192)]);
    await openPanel(page);
    await expect.poll(() => says(page, "Remember")).toBeGreaterThan(0);
    const before = await says(page, "Remember");
    await button(page, "Remember").click();
    await expect.poll(() => asked(page)).toBe(2);
    await expect.poll(async () => await says(page, "Remember") / before).toBeGreaterThan(5);
  });

  test("after a Condense that failed", async ({ page }) => {
    await listing(page);
    const convo = await conversationWith(page, STORY);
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
    }, convo.id);
    await scriptModel(page, "complete", [1, 2].map(() => ({ pieces: [], stop: "maxTokens" as const, usage: { prompt: 900, completion: 2048, reasoning: 2048 } })));
    await open(page, `/chat/${convo.id}`);
    await openPanel(page);
    await expect.poll(() => says(page, "Condense")).toBeGreaterThan(0);
    const before = await says(page, "Condense");
    await button(page, "Condense").click();
    await expect.poll(() => asked(page)).toBeGreaterThan(3);
    await expect.poll(async () => await says(page, "Condense") / before).toBeGreaterThan(3);
  });

  test("again after a reading that failed, by itself", async ({ page }) => {
    await chat(page);
    const before = await line(page).innerText();
    await page.locator("[data-way-chip]").click();
    const rows = page.getByRole("dialog").getByRole("list").getByRole("button");
    await expect(rows).toHaveCount(4);
    await page.evaluate(() => {
      let refused = false;
      window.evermindFake!.host.beforeCall = (call, key) => {
        if (refused || call !== "list" || !key.startsWith("char/")) return;
        refused = true;
        throw Object.assign(new Error("Not now."), { code: "invalid_path" });
      };
    });
    await rows.filter({ hasText: /^Maximum/ }).click();
    await expect(line(page)).toHaveText(COUNTING);
    await expect(line(page)).toContainText(/reply \d/, { timeout: 8_000 });
    expect(await line(page).innerText()).not.toBe(before);
  });

  test("as the panel opens, whose facts another device may have changed", async ({ page }) => {
    const id = await chat(page);
    await shutPanel(page);
    const before = await figure(page, "reply");
    const other = await page.context().newPage();
    await seed(other, async ({ data }, id) => {
      for (let n = 0; n < 12; n++) await data.memories.create(id, { content: `Fact ${n}: ${"she keeps the lamp lit at night. ".repeat(12)}`, is_pinned: true });
    }, id);
    await other.close();
    expect(await figure(page, "reply")).toBe(before);
    await openPanel(page);
    await expect.poll(() => figure(page, "reply")).toBeGreaterThan(before);
  });

  test("once an update of the memory is over, which what it wrote goes with", async ({ page }) => {
    const said = Array.from({ length: 14 }, (_, n) => (n % 2 ? `Reply ${(n + 1) / 2}.` : `Message ${n / 2 + 1}.`));
    await scriptModel(page, "run", [{ pieces: ["The eighth."] }]);
    await scriptModel(page, "complete", [{ pieces: [JSON.stringify({ facts: [], summary: "She keeps the lamp lit at night. ".repeat(150) })], firstAfter: 2_500, credits: 0.18 }]);
    const id = await chat(page, said);
    await shutPanel(page);
    await box(page).fill("Message 8.");
    await sendButton(page).click();
    const note = page.locator("[data-energy-note]");
    await expect(note).toContainText("Updating the memory");
    await expect(line(page)).toContainText(/reply \d/);
    const before = await figure(page, "reply");
    await expect(note).toContainText("Memory updated");
    await expect.poll(() => figure(page, "reply")).toBeGreaterThan(before);
    expect((await stored<{ summary: string }>(page, `f/${id}`))?.summary ?? "").toContain("lamp");
  });

  test("once the summary or the directive is changed by hand", async ({ page }) => {
    await chat(page);
    await openPanel(page);
    const panel = page.locator("aside:has(textarea)");
    const long = "She keeps the lamp lit at night. ".repeat(150);
    const before = await says(page, "Remember");
    for (const [title, save] of [["chat.panel.summary.title", "chat.panel.summary.saveButton"], ["chat.panel.directive.title", null]] as const) {
      const reply = await figure(page, "reply");
      await panel.getByRole("textbox", { name: t(title) }).fill(long);
      // The directive is saved as it is left.
      await (save ? panel.getByRole("button", { name: t(save), exact: true }).click() : panel.getByRole("textbox", { name: t(title) }).blur());
      await expect.poll(() => figure(page, "reply"), { message: title }).toBeGreaterThan(reply);
    }
    expect(await says(page, "Remember")).toBeGreaterThan(before);
  });
});

test.describe("the question before a press", () => {
  test("counts what is typed for the reply", async ({ page }) => {
    await listing(page, HALF);
    await chat(page);
    await box(page).fill("A long evening at the harbour. ".repeat(600));
    await expect.poll(() => figure(page, "reply")).toBeGreaterThan(20);
    const said = (await line(page).innerText()).match(/reply ([\d.,]+)/)![1];
    await sendButton(page).click();
    await expect(page.getByRole("alertdialog", { name: new RegExp(`^Use about ${said}\\s?Energy\\?$`) })).toBeVisible();
  });

  test("of the pen gives what the pen takes, not a reply", async ({ page }) => {
    await listing(page, { read: 60_000, written: 120_000 });
    await chat(page);
    const [, reply, quill] = (await line(page).innerText()).match(/reply ([\d.,]+) · quill ([\d.,]+)/)!;
    expect(quill).not.toBe(reply);
    await pen(page).click();
    await expect(page.getByRole("alertdialog", { name: new RegExp(`^Use about ${quill}\\s?Energy\\?$`) })).toBeVisible();
  });
});

test.describe("while what an action takes is being worked out", () => {
  test("Enter sends nothing", async ({ page, hasTouch }) => {
    test.skip(hasTouch, "Enter is a new line there");
    await chat(page);
    await page.locator("[data-way-chip]").click();
    const rows = page.getByRole("dialog").getByRole("list").getByRole("button");
    await expect(rows).toHaveCount(4);
    const letGo = await counted(page);
    await rows.filter({ hasText: /^Maximum/ }).click();
    await expect(line(page)).toHaveText(COUNTING);
    await box(page).fill("And the door?");
    await box(page).press("Enter");
    await page.waitForTimeout(300);
    await expect(box(page)).toHaveValue("And the door?");
    expect(await asked(page)).toBe(0);
    await letGo();
    await figure(page, "reply");
    // Nor once it is known: that press was for nothing, as its button was not there to be pressed.
    await page.waitForTimeout(500);
    expect(await asked(page)).toBe(0);
    await box(page).press("Enter");
    await expect.poll(() => asked(page)).toBe(1);
  });

  // One gesture a line: each asks a model, and nobody could say what it takes.
  const gestures: [string, (page: Page) => Promise<unknown>, (page: Page) => Promise<unknown>][] = [
    ["a message sent", async (page) => box(page).fill("And the door?"), (page) => sendButton(page).click()],
    ["a reply written again", async () => {}, (page) => page.locator("[data-message-id]").last().getByTitle(/^Regenerate/).click()],
    ["the pen", async () => {}, (page) => pen(page).click()],
    ["Remember", openPanel, (page) => button(page, "Remember").click()],
  ];
  for (const [name, prepare, press] of gestures) {
    test(`its button is given back after twelve seconds, and then asks before anything leaves: ${name}`, async ({ page }) => {
      await page.clock.install();
      await listing(page);
      const { id } = await conversationWith(page, STORY);
      await open(page, "/settings");
      const letGo = await counted(page);
      await page.evaluate((id) => (location.hash = `#/chat/${id}`), id);
      await expect(line(page)).toHaveText(COUNTING);
      await page.clock.runFor(12_500);
      await prepare(page);
      await press(page);
      await expect(unknown(page)).toContainText("You have 1,000\u00a0Energy left.");
      expect(await asked(page)).toBe(0);
      await page.clock.resume();
      await answer(page, false);
      expect(await asked(page)).toBe(0);
      if (name === "a message sent") await expect(box(page)).toHaveValue("And the door?");
      await press(page);
      await answer(page, true);
      await letGo();
      await expect.poll(() => asked(page)).toBe(1);
    });
  }
});

test.describe("a card", () => {
  const cost = (page: Page) => page.locator("[data-cost]");
  const brief = (page: Page) => page.getByPlaceholder(/^Describe the character you want/);
  const generate = (page: Page) => button(page, "Generate the card");
  const LONG = "A thief of the docks, wary of everyone. ".repeat(1_200);

  test("asked for right after its brief grew is asked about by what it takes now, once that is worked out", async ({ page }) => {
    await listing(page, { read: 2_000, written: 6_000 });
    await open(page, "/characters/new");
    await expect(cost(page)).toContainText(/\d/);
    const letGo = await counted(page);
    await brief(page).fill(LONG);
    await generate(page).click();
    // It is heard, and waits: the card it would ask for stays as it was pressed.
    await expect(generate(page)).toBeDisabled();
    await expect(generate(page).locator(".animate-spin")).toBeVisible();
    await expect(cost(page)).toHaveText(COUNTING);
    await expect(brief(page)).not.toBeEditable();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await letGo();
    await expect(question(page)).toBeVisible();
    await answer(page, false);
    await expect(generate(page)).toBeEnabled();
    await expect(brief(page)).toBeEditable();
    await expect(cost(page)).toContainText(/\d/);
    expect(await asked(page)).toBe(0);
    await generate(page).click();
    await answer(page, true);
    await expect.poll(() => asked(page)).toBe(1);
  });

  test("left while that is worked out asks nothing of where the person went", async ({ page }) => {
    await listing(page, { read: 2_000, written: 6_000 });
    await open(page, "/characters/new");
    await expect(cost(page)).toContainText(/\d/);
    const letGo = await counted(page);
    await brief(page).fill(LONG);
    await generate(page).click();
    await expect(cost(page)).toHaveText(COUNTING);
    await page.evaluate(() => (location.hash = "#/settings"));
    await expect(page.getByRole("checkbox").first()).toBeVisible();
    await letGo();
    await page.waitForTimeout(500);
    expect(await page.getByRole("alertdialog").count()).toBe(0);
    expect(await asked(page)).toBe(0);
  });

  test("keeps what its brief of now takes, whatever is answered late of an older one", async ({ page }) => {
    await open(page, "/characters/new");
    await expect(cost(page)).toContainText(/\d/);
    const letGo = await counted(page, { once: true });
    await brief(page).fill(LONG);
    await page.waitForTimeout(700);
    await brief(page).fill("A thief.");
    await page.waitForTimeout(700);
    const now = await cost(page).innerText();
    await letGo();
    await page.waitForTimeout(500);
    expect(await cost(page).innerText()).toBe(now);
  });

  test("cannot be asked for before the page has said what it takes, and after twelve seconds asks first", async ({ page }) => {
    await page.clock.install();
    await open(page, "/settings");
    const letGo = await counted(page);
    await page.evaluate(() => (location.hash = "#/characters/new"));
    await brief(page).fill("A thief of the docks.");
    await expect(cost(page)).toHaveText(COUNTING);
    await expect(generate(page)).toBeDisabled();
    await page.clock.runFor(11_000);
    await expect(generate(page)).toBeDisabled();
    await page.clock.runFor(1_500);
    await generate(page).click();
    await page.clock.runFor(1_500);
    await expect(unknown(page)).toBeVisible();
    expect(await asked(page)).toBe(0);
    await page.clock.resume();
    await answer(page, true);
    await letGo();
    await expect.poll(() => asked(page)).toBe(1);
  });
});

test("each button that asks a model says what it takes to who cannot see the line", async ({ page }) => {
  await conversationWith(page, STORY).then(({ id }) => open(page, `/chat/${id}`));
  await figure(page, "reply");
  const said = await line(page).innerText();
  await box(page).fill("And the door?");
  for (const pressed of [sendButton(page), pen(page)]) await expect(pressed).toHaveAccessibleDescription(said);
  // While it is worked out again, that, and none of the figures whose room is kept.
  await page.locator("[data-way-chip]").click();
  const rows = page.getByRole("dialog").getByRole("list").getByRole("button");
  await expect(rows).toHaveCount(4);
  const letGo = await counted(page);
  await rows.filter({ hasText: /^Maximum/ }).click();
  await expect(line(page)).toHaveText(COUNTING);
  const described = await page.evaluate(() => document.querySelector("[title='Send']")!.getAttribute("aria-describedby"));
  expect(await page.locator(`[id="${described}"]`).textContent()).toBe(COUNTING);
  await letGo();
  await figure(page, "reply");

  await openPanel(page);
  const cost = page.locator("aside:has(textarea) [data-cost]");
  for (const [name, does] of [["Remember", "chat.panel.facts.extractTitle"], ["Condense", "chat.panel.facts.consolidateTitle"]] as const) {
    await expect(button(page, name)).toHaveAccessibleDescription(`${t(does)} ${await cost.innerText()}`);
  }
  await open(page, "/characters/new");
  await expect(page.locator("[data-cost]")).toContainText(/\d/);
  await expect(button(page, "Generate the card")).toHaveAccessibleDescription(await page.locator("[data-cost]").innerText());
});

test("a message saved in five seconds, by two calls of the storage, is said to be on its way", async ({ page }) => {
  const convo = await makeConversation(page);
  await seed(page, async ({ story }, id) => {
    const message = { id: crypto.randomUUID().replace(/-/g, ""), role: "user", variants: ["Where is the key?"], active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00" };
    await story.append(id, message as never, message.id);
  }, convo.id);
  await open(page, `/chat/${convo.id}`);
  await figure(page, "reply");
  await page.waitForTimeout(1_000);
  await page.evaluate(() => void (window.evermindFake!.host.link = { base: 2_400, rate: 0 }));
  const message = page.locator("[data-message-id]").nth(1);
  await message.getByTitle("Edit").click();
  await message.locator("textarea").fill("Where is the other key?");
  await message.getByRole("button", { name: "Save" }).click();
  await expect(page.locator("[data-slow]")).toHaveText(t("anna.slow"), { timeout: 4_000 });
  await expect(message.locator("textarea")).toHaveCount(1);
  await page.evaluate(() => void (window.evermindFake!.host.link = null));
  await expect(message.locator("textarea")).toHaveCount(0, { timeout: 8_000 });
});
