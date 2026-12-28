import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, heldJob, inLocale, makeCharacter, makeConversation, misfits, openPanel, rootAt, settled, t, withPortrait, wordPieces } from "./fixtures";

/**
 * The pages that did not fit a small phone at a very large text size: 320 by 640, with a root of
 * 32 px, as Safari and Firefox set it for the largest system text. Each is measured whole, in the
 * languages whose words are the longest.
 */

const LOCALES = ["en", "fr", "de"] as const;

async function large(page: Page, locale: string) {
  await inLocale(page, locale);
  await page.addInitScript(rootAt, "32px");
  await page.setViewportSize({ width: 320, height: 640 });
}

async function at32(page: Page) {
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
}

/** What `misfits` says of a small control whose reach a touch screen widens to 44 px around it
 *  (`.touch-target`), when that reach is all that is wider than its box: nothing of it is drawn.
 *  Each line as `misfits` words it, for that control alone. */
async function reachesOnly(page: Page, within: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const lines: string[] = [];
    // Through the sheet's own rules: the page's policy refuses a style element added to it.
    const style = new CSSStyleSheet();
    style.replaceSync("[data-reach-probe]::after { display: none !important }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, style];
    for (const el of document.querySelector(selector)!.querySelectorAll<HTMLElement>("button.touch-target")) {
      const wide = el.scrollWidth;
      if (wide <= el.clientWidth + 1) continue;
      el.setAttribute("data-reach-probe", "");
      const drawn = el.scrollWidth;
      el.removeAttribute("data-reach-probe");
      const name = (el.textContent?.trim() || el.getAttribute("aria-label") || el.tagName).slice(0, 40);
      if (drawn <= el.clientWidth + 1) lines.push(`"${name}" ${wide} wide in ${el.clientWidth}`);
    }
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== style);
    return lines;
  }, within);
}

/** A character with a conversation that has a reply, so that her page lists it. */
async function characterWithConversation(request: Parameters<typeof makeCharacter>[0]) {
  const card = await makeCharacter(request, { name: "Wilhelmina" });
  const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: card.id } })).json();
  await chat(request, { conversation_id: convo.id, mode: "send", content: "Tell me." });
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title: "An evening at the lighthouse" } });
  return { card, convo };
}

for (const locale of LOCALES) {
  test(`a character's page fits, in ${locale}`, async ({ page, request }) => {
    const { card } = await characterWithConversation(request);
    await large(page, locale);
    await page.goto(`/#/characters/${card.id}`);
    await at32(page);
    await expect(page.locator("main button", { hasText: "An evening at the lighthouse" })).toBeVisible();
    expect(await misfits(page)).toEqual([]);
  });
}

for (const locale of [...LOCALES, "es"] as const) {
  // Every part opened: the folds read whole (their button then says "Show less", longer in German
  // and Spanish), the export's formats, what the model reads and its two ways of showing it.
  test(`a character's page with every part opened fits a phone at either text size, in ${locale}`, async ({ context, request }) => {
    const long = "She keeps the lamp lit through every storm, and counts the ships that never come back.\n\n".repeat(20);
    const card = await makeCharacter(request, {
      name: "Ilse",
      tagline: "Keeper of the north light",
      tags: ["Mystery", "Drama", "Romance"],
      creator: "Mara Quill",
      creator_notes: long,
      creator_notes_multilingual: { fr: "Bonjour" },
      greeting: long,
      alternate_greetings: ["The second."],
      description: "{{char}} counts the ships.",
    });
    await withPortrait(request, card.id);
    const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: card.id } })).json();
    await chat(request, { conversation_id: convo.id, mode: "send", content: "Tell me." });
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title: "An evening" } });
    // The text size set before the page loads, as a phone's system setting is: a page of its own
    // for each size, opened afresh.
    for (const root of ["16px", "32px"]) {
      for (const size of [{ width: 320, height: 640 }, { width: 390, height: 844 }]) {
        const page = await context.newPage();
        await inLocale(page, locale);
        await page.addInitScript(rootAt, root);
        await page.setViewportSize(size);
        await page.goto(`/#/characters/${card.id}`);
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
        const main = page.locator("main");
        await expect(main.getByRole("button", { name: "An evening" })).toBeVisible();

        await main.getByRole("button", { name: t("characters.detail.export", undefined, locale), exact: true }).click();
        // The opening folds in every language; the presentation only where its main text is shown,
        // as French has a text of its own here.
        const more = main.getByRole("button", { name: t("ui.folded.more", undefined, locale), exact: true });
        const folds = locale === "fr" ? 1 : 2;
        await expect(more).toHaveCount(folds);
        for (let left = folds; left > 0; left--) await more.first().click();
        await expect(main.getByRole("button", { name: t("ui.folded.less", undefined, locale), exact: true })).toHaveCount(folds);
        await main.locator("summary").click();
        await expect(main.getByRole("button", { name: t("characters.detail.modelReadsAsWritten", undefined, locale), exact: true })).toBeVisible();

        // The name's heading clips on purpose what marks stacked on a letter would paint past it,
        // and so reads as a box that hides: the name itself is drawn whole.
        const found = (await misfits(page, "main", { words: true, syllables: true })).filter(
          (line) => line !== 'the words "Ilse" are hidden by their box',
        );
        expect.soft(found, `at ${size.width}px, root ${root}`).toEqual([]);
        await page.close();
      }
    }
  });

  test(`the list of conversations behind its window of deletion fits, in ${locale}`, async ({ page, request }) => {
    const { convo } = await characterWithConversation(request);
    await large(page, locale);
    await page.goto("/#/chat");
    await at32(page);
    const row = page.locator(`main a[href="#/chat/${convo.id}"]`);
    await row.scrollIntoViewIfNeeded();
    await row.getByRole("button", { name: t("common.delete", undefined, locale), exact: true }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    expect(await misfits(page)).toEqual([]);
  });

  test(`a character's form behind its window of deletion fits, in ${locale}`, async ({ page, request }) => {
    const card = await makeCharacter(request, { name: "Wilhelmina" });
    await large(page, locale);
    await page.goto(`/#/characters/${card.id}/edit`);
    await at32(page);
    await page.locator("main").getByRole("button", { name: t("common.delete", undefined, locale), exact: true }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    expect(await misfits(page)).toEqual([]);
  });
}

/** Each size of phone at each text size, on a page of its own opened afresh, as a phone's system
 *  text setting is set before the page loads. */
async function onEachPhone(context: BrowserContext, locale: string, look: (page: Page, at: string) => Promise<void>) {
  for (const root of ["16px", "32px"]) {
    for (const size of [{ width: 320, height: 640 }, { width: 390, height: 844 }]) {
      const page = await context.newPage();
      await inLocale(page, locale);
      await page.addInitScript(rootAt, root);
      await page.setViewportSize(size);
      await look(page, `at ${size.width}px, root ${root}`);
      await page.close();
    }
  }
}

// A name is whatever its owner typed: forty emoji, or forty letters without a space.
const LONG_NAMES = ["\u{1F600}".repeat(40), "Abcdefghij".repeat(4)];

for (const locale of [...LOCALES, "es"] as const) {
  test(`the personas page fits a phone at either text size with names of one long word, in ${locale}`, async ({ context, request }) => {
    const before: { id: string; is_default: boolean }[] = await (await request.get(`${API}/api/personas`)).json();
    const made: string[] = [];
    // The first is the default one, so that its mark is drawn too.
    for (const [i, name] of LONG_NAMES.entries()) {
      const persona = await request.post(`${API}/api/personas`, { data: { name, description: "Made by a test of large text.", is_default: i === 0 } });
      made.push((await persona.json()).id);
    }
    try {
      await onEachPhone(context, locale, async (page, at) => {
        await page.goto("/#/personas");
        const main = page.locator("main");
        for (const name of LONG_NAMES) await expect(main.getByRole("heading", { name, exact: true })).toBeVisible();
        await expect(main.getByText(t("personas.defaultTag", undefined, locale), { exact: true })).toBeVisible();
        // At the usual size a name and its description stand beside the portrait, as they always have.
        if (at.endsWith("root 16px")) {
          for (const name of LONG_NAMES) {
            const card = main.getByRole("button").filter({ has: page.getByRole("heading", { name, exact: true }) });
            const [portrait, words] = await card.evaluate((el) => [el.children[0].getBoundingClientRect(), el.children[1].getBoundingClientRect()]
              .map((box, i) => (i ? box.left : box.right)));
            expect.soft(words, `the name ${name.slice(0, 4)}… beside its portrait ${at}`).toBeGreaterThan(portrait);
          }
        }
        await settled(page);
        expect.soft(await misfits(page, "main", { words: true, syllables: true }), at).toEqual([]);
      });
    } finally {
      // Gone, and the default as other tests left it.
      for (const id of made) await request.delete(`${API}/api/personas/${id}`);
      const usual = before.find((persona) => persona.is_default);
      if (usual) await request.put(`${API}/api/personas/${usual.id}`, { data: { is_default: true } });
    }
  });
}

// Names as people type them: one long word, a long word of German, an ordinary one, and emoji.
const BOX_NAMES = ["Abcdefghij".repeat(4), "Donaudampfschifffahrtsgesellschaftskapitän", "Morrigan", "\u{1F409}\u{1F319}\u{2728}"];

/** What does not fit in the window open on the page: the window wider than its box, then what
 *  `misfits` finds in it. The window's title is left out: it is the name, which it breaks anywhere,
 *  on purpose, where its language has no syllable to cut it at. */
async function boxMisfits(page: Page): Promise<string[]> {
  const panel = page.locator("dialog[open] .panel");
  const title = (await page.locator("dialog[open] h2").textContent()) ?? "";
  const [needed, room] = await panel.evaluate((el) => [el.scrollWidth, el.clientWidth]);
  const found = needed > room ? [`the window is ${needed}px wide in ${room}`] : [];
  for (const line of await misfits(page, "dialog[open]", { words: true, syllables: true })) {
    if (!title.split(" ").some((word) => line.startsWith(`"${word}" broken`))) found.push(line);
  }
  return found;
}

/** Whether `what` stands beside the portrait at the start of its row, rather than under it: past the
 *  window's left edge. */
async function besidePortrait(page: Page, what: Locator): Promise<boolean> {
  const edge = await page.locator("dialog[open] .panel").evaluate((el) =>
    el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft));
  return (await what.boundingBox())!.x > edge + 40;
}

for (const locale of [...LOCALES, "es"] as const) {
  test(`the box that edits a persona fits a phone at either text size, whatever the name, in ${locale}`, async ({ context, request }) => {
    const before: { id: string; is_default: boolean }[] = await (await request.get(`${API}/api/personas`)).json();
    const made: string[] = [];
    for (const name of BOX_NAMES) {
      made.push((await (await request.post(`${API}/api/personas`, { data: { name, description: "Made by a test of large text." } })).json()).id);
    }
    const say = (key: string) => t(key, undefined, locale);
    try {
      await onEachPhone(context, locale, async (page, at) => {
        await page.goto("/#/personas");
        const main = page.locator("main");
        // A new one first, then each of them, its delete button beside its save. An ordinary name
        // may be another test's persona's too: either box is the same.
        const boxes = [{ name: "", open: () => main.getByRole("button", { name: say("personas.newPersona"), exact: true }).click() },
          ...BOX_NAMES.map((name) => ({ name, open: () => main.getByRole("button").filter({ has: page.getByRole("heading", { name, exact: true }) }).first().click() }))];
        for (const { name, open } of boxes) {
          await open();
          const box = page.locator("dialog[open]");
          await expect(box.getByRole("button", { name: say("common.save"), exact: true })).toBeVisible();
          if (name) await expect(box.getByRole("button", { name: say("common.delete"), exact: true })).toBeVisible();
          await settled(page);
          // Saving stays on the right, under deleting as beside it, and never touches it.
          const [save, edge, apart] = await box.getByRole("button", { name: say("common.save"), exact: true }).evaluate((el) => {
            const own = el.getBoundingClientRect();
            const other = el.previousElementSibling!.getBoundingClientRect();
            return [own.right, el.parentElement!.getBoundingClientRect().right, Math.max(own.left - other.right, own.top - other.bottom)];
          });
          expect.soft(save, `the save button ${at}`).toBeCloseTo(edge, 0);
          if (name) expect.soft(apart, `the save button against the delete button ${at}`).toBeGreaterThanOrEqual(4);
          const field = box.getByLabel(say("personas.nameLabel"), { exact: true });
          // At the usual size the name is typed beside the portrait, as it always was.
          if (at.endsWith("root 16px")) {
            expect.soft(await besidePortrait(page, field), `the name's field beside the portrait ${at}`).toBe(true);
          }
          // An ordinary name is read whole in its field.
          if (name === "Morrigan") {
            const [needed, room] = await field.evaluate((input) => [input.scrollWidth, input.clientWidth]);
            expect.soft(needed, `"${name}" in its field ${at}`).toBeLessThanOrEqual(room);
          }
          expect.soft(await boxMisfits(page), `${name.slice(0, 4) || "a new persona"} ${at}`).toEqual([]);
          await page.keyboard.press("Escape");
          await expect(box).toHaveCount(0);
        }
      });
    } finally {
      for (const id of made) await request.delete(`${API}/api/personas/${id}`);
      const usual = before.find((persona) => persona.is_default);
      if (usual) await request.put(`${API}/api/personas/${usual.id}`, { data: { is_default: true } });
    }
  });

  test(`the summary of a card fits a phone at either text size, whatever the name, in ${locale}`, async ({ context, request }) => {
    const convos: { name: string; id: string }[] = [];
    for (const name of BOX_NAMES) {
      const convo = await makeConversation(request, {
        name, tagline: "Keeper of the north light", tags: ["Mystery", "Drama"], description: "{{char}} counts the ships that never come back.",
      });
      convos.push({ name, id: convo.id });
    }
    await onEachPhone(context, locale, async (page, at) => {
      for (const { name, id } of convos) {
        await page.goto(`/#/chat/${id}`);
        await page.getByRole("button", { name: t("chat.cardSummary.aboutAriaLabel", { name }, locale), exact: true }).first().click();
        const box = page.locator("dialog[open]");
        await expect(box.getByRole("link", { name: t("chat.cardSummary.openButton", undefined, locale) })).toBeVisible();
        await settled(page);
        // At the usual size what the card is stands beside its portrait, as it always did.
        if (at.endsWith("root 16px")) {
          const kind = box.getByText(t("chat.panel.kindCharacter", undefined, locale), { exact: true });
          expect.soft(await besidePortrait(page, kind), `the kind beside the portrait ${at}`).toBe(true);
        }
        expect.soft(await boxMisfits(page), `${name.slice(0, 4)} ${at}`).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(box).toHaveCount(0);
      }
    });
  });
}

/** The start page's title: none of its words is cut, and nothing of it runs past its column. */
async function titleWhole(page: Page, locale: string, at: string) {
  await page.goto("/#/");
  const title = page.locator("main h1");
  await expect(title).toBeVisible();
  await settled(page);
  for (const word of t("home.hero.title", undefined, locale).split(" ")) {
    const drawn = await wordPieces(page, title, word);
    expect.soft(drawn, `"${word}" drawn as ${drawn.join(" / ")} ${at}`).toEqual([word]);
  }
  expect.soft(await misfits(page, "main header", { words: true, syllables: true }), at).toEqual([]);
}

for (const locale of [...LOCALES, "es"] as const) {
  test(`the start page's title never cuts a word, on a small phone at either text size and on usual phones, in ${locale}`, async ({ context }) => {
    await onEachPhone(context, locale, (page, at) => titleWhole(page, locale, at));
    // The widths of common phones, at the usual size.
    for (const width of [360, 375, 412]) {
      const page = await context.newPage();
      await inLocale(page, locale);
      await page.setViewportSize({ width, height: 800 });
      await titleWhole(page, locale, `at ${width}px, root 16px`);
      await page.close();
    }
  });
}

for (const locale of [...LOCALES, "es"] as const) {
  // A placeholder cannot be scrolled: what its box has no room for is never read.
  test(`what the boxes of a conversation's panel say they are for is read whole, in ${locale}`, async ({ page, request }) => {
    const convo = await makeConversation(request);
    await large(page, locale);
    await page.goto(`/#/chat/${convo.id}`);
    // The panel's button comes with the conversation.
    await expect(page.locator("textarea").first()).toBeVisible();
    const panel = await openPanel(page, locale);
    await at32(page);
    const boxes = ["directive", "summary"].map((box) => t(`chat.panel.${box}.placeholder`, undefined, locale));
    for (const said of boxes) await expect(panel.getByPlaceholder(said, { exact: true })).toBeVisible();
    const cut = async () => (await misfits(page, "aside:has(textarea)", { words: true }))
      .filter((line) => boxes.some((said) => line.startsWith(`the placeholder "${said.slice(0, 40)}"`)));
    await expect.poll(cut).toEqual([]);
  });

  // Every part it draws there: a portrait, the facts sent with the last reply, one the memory
  // corrected with what it said before, the forgotten opened, a summary and a directive being typed, and the
  // card's scene.
  test(`a conversation's panel with every part shown fits a phone at either text size, in ${locale}`, async ({ context, request }) => {
    const card = await makeCharacter(request, { scenario: "{{user}} meets {{char}} at the lighthouse." });
    await withPortrait(request, card.id);
    const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: card.id } })).json();
    const remember = async () => expect((await request.post(
      `${API}/api/conversations/${convo.id}/memories/extract`, { timeout: 60_000 })).ok()).toBe(true);
    await chat(request, { conversation_id: convo.id, mode: "send", content: "First question." });
    await remember();
    await chat(request, { conversation_id: convo.id, mode: "send", content: "MOCK_CORRECTS" });
    await remember();
    const facts: { id: string; previous_content: string | null; corrected_at: number | null }[] =
      await (await request.get(`${API}/api/conversations/${convo.id}/memories`)).json();
    const corrected = facts.find((fact) => fact.previous_content)!;
    await request.delete(`${API}/api/memories/${facts.find((fact) => fact !== corrected)!.id}`);
    for (const root of ["16px", "32px"]) {
      for (const size of [{ width: 320, height: 640 }, { width: 390, height: 844 }]) {
        const page = await context.newPage();
        await inLocale(page, locale);
        await page.addInitScript(rootAt, root);
        await page.setViewportSize(size);
        await page.goto(`/#/chat/${convo.id}`);
        await expect(page.locator("textarea").first()).toBeVisible();
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
        const panel = await openPanel(page, locale);
        const badge = t("chat.panel.facts.correctedBadge", { number: corrected.corrected_at! + 1 }, locale);
        await panel.getByRole("button", { name: badge, exact: true }).click();
        await expect(panel.locator("[data-fact-before]")).toBeVisible();
        await panel.locator("details summary").click();
        await expect(panel.locator("details li")).toHaveCount(1);
        await expect(panel.locator("[data-fact-chips]")).toBeVisible();
        await expect(panel.getByText("at the lighthouse", { exact: false })).toBeVisible();
        // A summary and a directive being typed, for their buttons: the directive last, as it is
        // saved once its box loses the focus.
        await panel.getByRole("textbox", { name: t("chat.panel.summary.title", undefined, locale), exact: true }).fill("Vane waits.");
        await panel.getByRole("textbox", { name: t("chat.panel.directive.title", undefined, locale), exact: true }).fill(`Keep it short, at ${size.width}px with ${root}.`);
        for (const button of ["summary.saveButton", "directive.applyButton"]) {
          await expect(panel.getByRole("button", { name: t(`chat.panel.${button}`, undefined, locale), exact: true })).toBeVisible();
        }
        // Measured where it has come to rest, not while it rises.
        await settled(page);
        // The close button and each fact's pin and ✕ are small to look at and reached by a thumb
        // over 44 px around them, on purpose: that reach, drawn nowhere, is no word or icon cut.
        const reaches = await reachesOnly(page, "aside:has(textarea)");
        const found = (await misfits(page, "aside:has(textarea)", { words: true, syllables: true }))
          .filter((line) => !reaches.includes(line));
        expect.soft(found, `at ${size.width}px, root ${root}`).toEqual([]);
        await page.close();
      }
    }
  });

  test(`the folded buttons beside the box name the first two modes whole, in ${locale}`, async ({ page, request }) => {
    const convo = await makeConversation(request);
    await large(page, locale);
    await page.goto(`/#/chat/${convo.id}`);
    await at32(page);
    await page.getByRole("button", { name: t("chat.input.more", undefined, locale), exact: true }).click();
    for (const mode of ["say", "narrate"]) {
      const button = page.getByRole("button", { name: t(`chat.input.modes.${mode}.short`, undefined, locale), exact: true });
      const [needed, room] = await button.locator("span").evaluate((name) => [name.scrollWidth, name.clientWidth]);
      expect.soft(needed, `${mode}: ${needed}px in ${room}`).toBeLessThanOrEqual(room);
      await button.click();
    }
  });

  test(`the folded row names the mode and the pen whole, a line each at most two, where the page is tall enough, in ${locale}`, async ({ page, request }) => {
    const convo = await makeConversation(request);
    await large(page, locale);
    await page.goto(`/#/chat/${convo.id}`);
    await at32(page);
    await page.getByRole("button", { name: t("chat.input.more", undefined, locale), exact: true }).click();
    const names = [t("chat.input.modes.say.short", undefined, locale), t("chat.input.penLabel", undefined, locale)];
    /** How wide each name is, the room its button gives it, and on how many lines it is drawn. */
    const measured = () => Promise.all(names.map((name) =>
      page.getByRole("button", { name, exact: true }).locator("span").evaluate((words) => {
        const range = document.createRange();
        range.selectNodeContents(words);
        const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
        return { name: words.textContent, needed: words.scrollWidth, room: words.clientWidth, lines };
      })));
    for (const each of await measured()) {
      expect.soft(each.needed, `"${each.name}" is cut`).toBeLessThanOrEqual(each.room);
      expect.soft(each.lines, `"${each.name}" on too many lines`).toBeLessThanOrEqual(2);
    }
    // Lower than 500px, a second line would take the story's: the names are cut there, on purpose.
    await page.setViewportSize({ width: 320, height: 480 });
    await expect.poll(async () => (await measured()).map((each) => each.lines)).toEqual([1, 1]);
  });
}

/** Puts in the card form all it can draw: two tags and several openings, an entry saved with its
 *  settings opened, an entry half written that a press of Add refused, and the advanced settings. */
async function fillCardForm(page: Page, locale: string) {
  const say = (key: string) => t(key, undefined, locale);
  const typed = async (box: Locator, ...words: string[]) => {
    for (const word of words) {
      await box.fill(word);
      await box.press("Enter");
    }
  };
  const main = page.locator("main");
  // A box of tags by what is around it: its placeholder goes with the first tag.
  await typed(main.locator("label", { hasText: say("characters.form.tagsLabel") }).locator("input"), "Dunkelelfenkönigin", "enemies to lovers");
  for (const opening of ["The gate was shut.", "The lamp had gone out."]) {
    await main.getByRole("button", { name: say("characters.form.addGreetingButton"), exact: true }).click();
    await page.keyboard.type(opening);
  }
  const keys = main.locator("[data-lore-draft] input");
  const content = main.getByPlaceholder(say("lorebook.contentPlaceholder"));
  await typed(keys, "Leuchtturmwärterin", "the old lighthouse");
  await content.fill("The old lighthouse is lit by Wilhelmina alone.");
  await main.getByRole("button", { name: say("lorebook.addEntryButton"), exact: true }).click();
  const settings = t("lorebook.settingsFor", { name: "Leuchtturmwärterin" }, locale);
  await main.getByRole("button", { name: settings, exact: true }).click();
  await typed(main.getByLabel(say("lorebook.secondaryKeysLabel"), { exact: true }), "Schiffbrüchige");
  // In the entry's own settings: a box's sentence may hold the word "place" too.
  await main.getByRole("group", { name: settings, exact: true }).getByLabel(say("lorebook.placeLabel")).selectOption("4");
  await typed(keys, "Hafenmeisterei");
  await main.getByRole("button", { name: say("lorebook.addEntryButton"), exact: true }).click();
  await expect(main.getByText(say("lorebook.entryRequiredError"))).toBeVisible();
  await main.getByRole("button", { name: say("characters.form.advancedSettingsToggle") }).click();
}

/** A card that has all the form can draw of a card saved. */
const FULL = {
  name: "Wilhelmina", card_rules: 2, tags: ["slow burn"],
  creator_notes_multilingual: { de: "Für lange Abende." },
  lore_entries: [{ keys: ["Sturmflut", "the night of the flood"], content: "The flood took the lower town." }],
};

for (const locale of [...LOCALES, "es"] as const) {
  test(`the card form, all of it opened, fits and is read whole, in ${locale}`, async ({ page, request }) => {
    const card = await makeCharacter(request, FULL);
    await large(page, locale);
    for (const address of ["/#/characters/new", `/#/characters/${card.id}/edit`]) {
      await page.goto(address);
      await at32(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.getByPlaceholder(t("lorebook.keysPlaceholder", undefined, locale))).toBeVisible();
      expect.soft(await misfits(page, "main", { words: true }), `${address}, as it opens`).toEqual([]);
      await fillCardForm(page, locale);
      expect.soft(await misfits(page, "main", { words: true }), `${address}, all of it opened`).toEqual([]);

      // Stopped by the entry half written, the save shows the button that clears it.
      const editing = address.endsWith("edit");
      await page.getByLabel(t("personas.nameLabel", undefined, locale), { exact: true }).fill("Wilhelmina");
      await page.getByRole("button", { name: t(editing ? "common.save" : "characters.form.createButton", undefined, locale), exact: true }).click();
      await expect(page.getByRole("button", { name: t("lorebook.clearDraftButton", undefined, locale) })).toBeVisible();
      // And the card is asked for, the button saying that it is being written.
      const job = await heldJob(page, "never-ends", {
        written: 900, fields: ["name", "tagline", "description", "alternate_greetings", "example_dialogues"], lore: 2, writing: "lore_entries",
      });
      await page.getByPlaceholder(t("characters.assist.briefPlaceholderCharacter", undefined, locale)).fill("A seller of maps");
      await page.getByRole("button", { name: t("characters.assist.generateButton", undefined, locale), exact: true }).click();
      await expect(page.getByRole("list", { name: t("characters.assist.progressLabel", undefined, locale) }).getByText(/ 2$/)).toBeVisible();
      expect.soft(await misfits(page, "main", { words: true }), `${address}, its save stopped and its card being written`).toEqual([]);
      // Then the AI answers in words, some of them long, with no card.
      const words = "I would rather not write this one as it stands.\n\nWhat about the Hafenmeisterei, or a Leuchtturmwärterin?";
      job.ends({ missing: ["name", "lore_entries"], error: { error: "In words.", kind: "model_no_card", said: words } });
      await expect(page.locator("blockquote")).toHaveText(words);
      expect.soft(await misfits(page, "main", { words: true }), `${address}, its AI having answered in words`).toEqual([]);
      await page.evaluate(() => localStorage.removeItem("evermind:assist:new"));
      await page.unrouteAll();
    }
  });

  test(`the card form fits where the browser cuts no word between its syllables, in ${locale}`, async ({ page, request }) => {
    const card = await makeCharacter(request, FULL);
    await large(page, locale);
    await page.goto(`/#/characters/${card.id}/edit`);
    await at32(page);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    // As a browser does that has no dictionary of the language, or has not fetched it yet.
    await page.evaluate(() => {
      const none = new CSSStyleSheet();
      none.replaceSync("* { -webkit-hyphens: manual !important; hyphens: manual !important }");
      document.adoptedStyleSheets = [none];
    });
    await fillCardForm(page, locale);
    expect(await misfits(page, "main", { words: true })).toEqual([]);
  });

  test(`what the card form's boxes say they are for is still read whole once the text grows, in ${locale}`, async ({ page, request }) => {
    const card = await makeCharacter(request, FULL);
    await inLocale(page, locale);
    await page.setViewportSize({ width: 320, height: 640 });
    const cut = async () => (await misfits(page, "main", { words: true })).filter((line) => line.startsWith("the placeholder"));
    for (const address of ["/#/characters/new", `/#/characters/${card.id}/edit`]) {
      await page.goto(address);
      const example = page.getByPlaceholder(t("lorebook.contentPlaceholder", undefined, locale));
      await expect(example).toBeVisible();
      // The same page drawn all along, its boxes measured again a moment after its text has changed.
      let usual = 0;
      for (const size of ["16px", "32px", "20px", "16px"]) {
        await page.evaluate(rootAt, size);
        await expect.poll(cut, { message: `${address}, at ${size}` }).toEqual([]);
        usual ||= (await example.boundingBox())!.height;
      }
      // Back at the usual size, the box is no taller than it was.
      await expect.poll(async () => (await example.boundingBox())!.height, address).toBe(usual);
    }
  });

  // The names are longer than what is left of the title's line, and each of their words shorter than one.
  test(`at the usual size the card form cuts no word that a line holds, in ${locale}`, async ({ page, request }) => {
    await inLocale(page, locale);
    for (const name of ["The Lighthouse Keeper", "Evangeline Montgomery"]) {
      const card = await makeCharacter(request, { ...FULL, name });
      await page.goto(`/#/characters/${card.id}/edit`);
      await expect(page.getByRole("heading", { level: 1, name: t("characters.form.editCardTitle", { name }, locale), exact: true })).toBeVisible();
      await fillCardForm(page, locale);
      for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
        await page.setViewportSize(size);
        const cut = (await misfits(page, "main", { words: true })).filter((line) => line.includes("broken in the middle"));
        expect.soft(cut, `${name}, at ${size.width}px`).toEqual([]);
      }
    }
  });
}

test("under very large text the boxes of the card form leave their words the room they have at the usual size", async ({ page, request }) => {
  const card = await makeCharacter(request, FULL);
  await inLocale(page, "en");
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`/#/characters/${card.id}/edit`);
  await fillCardForm(page, "en");
  const main = page.locator("main");
  // But the openings', each beside the button that removes it.
  const fields = main.locator(".field").filter({ hasNotText: /^The (gate was shut|lamp had gone out)\.$/ });
  const widths = () => fields.evaluateAll((all) => all.map((field) => field.getBoundingClientRect().width));
  // A chip is as wide as its words: what it keeps at its sides is looked at itself.
  const chips = ["enemies to lovers", "the old lighthouse", "Hafenmeisterei", "Schiffbrüchige"].map((text) => main.getByText(text, { exact: true }));
  const sides = () => Promise.all(chips.map((text) => text.evaluate((el) => {
    const style = getComputedStyle(el.parentElement!);
    return parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  })));
  const usual = { widths: await widths(), sides: await sides() };
  expect(usual.widths.length).toBeGreaterThan(25);
  await page.evaluate(rootAt, "32px");
  const grown = { widths: await widths(), sides: await sides() };
  expect(grown.sides).toEqual(usual.sides);
  expect(grown.widths.map((width, i) => Math.min(width, usual.widths[i]))).toEqual(usual.widths);
});

// The syllables of the form's longest German words, by where each may be cut.
const SYLLABLES: Record<string, number[]> = { bearbeiten: [2, 4, 7], Ausgangssituation: [3, 8, 10, 12, 13] };

test("a german word of the card form longer than its line is cut between its syllables", async ({ page, request }) => {
  const card = await makeCharacter(request, { card_rules: 2, lore_entries: [{ keys: ["Flut"], content: "The flood." }] });
  await large(page, "de");
  await page.goto(`/#/characters/${card.id}/edit`);
  await at32(page);
  // Hyphenation reads the page's language.
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.getByRole("button", { name: t("lorebook.settingsFor", { name: "Flut" }, "de"), exact: true }).click();
  for (const [word, syllables] of Object.entries(SYLLABLES)) {
    const pieces = await wordPieces(page, "main", word);
    expect(pieces.length, `"${word}" fits its line: nothing is looked at`).toBeGreaterThan(1);
    const cuts = pieces.slice(0, -1).map((_, i) => pieces.slice(0, i + 1).join("").length);
    for (const at of cuts) expect(syllables, `"${word}" drawn as ${pieces.join(" / ")}`).toContain(at);
  }
});

/** Where a word of the labels for the second keywords, in the plural, may be cut: between its syllables,
 *  never so that a piece reads as a word it is not ("Zweitstich", a second stab). One not here is whole. */
const KEYWORD_CUTS: Record<string, number[]> = { Stichwörter: [5, 8] };

test("the german words for second keywords are cut only where no piece reads as another word, in the singular as in the plural", async ({ page, request }) => {
  // The entry's settings are the card rules' second level.
  const card = await makeCharacter(request, { card_rules: 2, lore_entries: [{ keys: ["Flut"], content: "The flood." }] });
  await inLocale(page, "de");
  await page.addInitScript(rootAt, "32px");
  for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
    await page.setViewportSize(size);
    // A new page each time: the settings opened stay open on the same one.
    await page.goto("about:blank");
    await page.goto(`/#/characters/${card.id}/edit`);
    await at32(page);
    await page.getByRole("button", { name: t("lorebook.settingsFor", { name: "Flut" }, "de"), exact: true }).click();
    const label = page.locator("main label").filter({ hasText: /Zweit\u00ad?stichwort verlangen/ });
    await expect(label).toBeVisible();
    // The letters by line, a soft hyphen left out: the word as it is drawn.
    const pieces = await label.evaluate((el) => {
      const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        const found = /Zweit\u00ad?stichwort/.exec(node.textContent ?? "");
        if (!found) continue;
        const drawn: string[] = [];
        let top: number | null = null;
        for (let i = found.index; i < found.index + found[0].length; i++) {
          if (node.textContent![i] === "\u00ad") continue;
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const boxes = range.getClientRects();
          const line = Math.round(boxes[boxes.length - 1].top);
          if (line !== top) drawn.push("");
          top = line;
          drawn[drawn.length - 1] += node.textContent![i];
        }
        return drawn;
      }
      return [];
    });
    expect([["Zweitstichwort"], ["Zweit", "stichwort"]], `drawn as ${pieces.join(" / ")} at ${size.width}px`).toContainEqual(pieces);

    // The two labels in the plural, of the same entry's settings.
    for (const key of ["lorebook.secondaryKeysLabel", "lorebook.logicLabel"]) {
      const text = t(key, undefined, "de");
      const scope = page.locator("main .ui-label").filter({ hasText: new RegExp(`^${text}$`) });
      await expect(scope).toHaveCount(1);
      for (const word of text.split(" ")) {
        const drawn = await wordPieces(page, scope, word);
        const cuts = drawn.slice(0, -1).map((_, i) => drawn.slice(0, i + 1).join("").length);
        for (const at of cuts) {
          expect.soft(KEYWORD_CUTS[word] ?? [], `"${word}" of "${text}" drawn as ${drawn.join(" / ")} at ${size.width}px`).toContain(at);
        }
      }
    }
  }
});

for (const locale of [...LOCALES, "es"] as const) {
  test(`a window's title takes all the room beside its close button and breaks only where its language allows, in ${locale}`, async ({ page, request }) => {
    const convo = await makeConversation(request, { name: "Éloïse" });
    await large(page, locale);
    const say = (key: string, vars?: Record<string, string>) => t(key, vars, locale);
    // A long title, a long word, and a name as short as a title gets.
    const windows = [
      { title: say("cards.startChatModal.title", { name: "Éloïse" }), open: async () => {
        await page.goto(`/#/characters/${convo.character_id}`);
        await page.getByRole("button", { name: say("characters.detail.startConversationButton") }).click();
      } },
      { title: say("home.libraryTitle"), open: async () => {
        await page.goto("/#/");
        await page.getByTitle(say("home.libraryTitle"), { exact: true }).click();
      } },
      { title: "Éloïse", open: async () => {
        await page.goto("/#/chat");
        await page.getByRole("button", { name: say("chat.cardSummary.aboutAriaLabel", { name: "Éloïse" }) }).first().click();
      } },
    ];
    for (const { title, open } of windows) {
      await open();
      await at32(page);
      const heading = page.locator("dialog[open] h2").first();
      await expect(heading).toHaveText(title);
      const room = await heading.evaluate((h2) => {
        const row = h2.parentElement!;
        const close = row.querySelector("button")!;
        const around = getComputedStyle(h2.closest("dialog")!);
        return {
          title: h2.getBoundingClientRect().width,
          left: row.getBoundingClientRect().width - close.getBoundingClientRect().width - parseFloat(getComputedStyle(row).columnGap),
          // The close button and the window's margin to the screen's edges, which the text's size has no
          // reason to grow: what they would take more is the title's.
          close: close.getBoundingClientRect().width,
          margin: parseFloat(around.paddingLeft) + parseFloat(around.paddingRight),
        };
      });
      expect(room.title, `"${title}" leaves room unused`).toBeGreaterThanOrEqual(room.left - 1);
      expect.soft(room.close, `the close button beside "${title}" grew with the text past a finger's reach`).toBeLessThanOrEqual(44.5);
      expect.soft(room.margin, `the window's margin beside "${title}" grew with the text`).toBeLessThanOrEqual(24);
      expect(await misfits(page, "dialog[open] h2", { words: true, syllables: true }), `"${title}"`).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(page.locator("dialog[open]")).toHaveCount(0);
    }
  });
}
