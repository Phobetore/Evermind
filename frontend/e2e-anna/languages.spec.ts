import { expect, test, type Page } from "@playwright/test";
import { misfits, t } from "../e2e/fixtures";
import { besides, NOT_HERE, OF_ENERGY, OF_MONEY } from "../src/i18n/edition.fixture";
import { conversationWith, makeCard, open, seed, speaks, spent } from "./fixtures";

/** The screens of this edition opened in each of its languages, on a phone of 390 px then of 320, where
 *  they are also drawn at the largest text: nothing runs past an edge, and nothing speaks of My AIs, of a
 *  server, of one AI among several or of a price, where the platform provides the one AI there is. Of
 *  Energy alone a price is said, by the sentences named for it. */

const WIDTHS = [390, 320];

/** The area a finger is given around an icon, wider than the icon's own button, which is drawn whole. */
const FINGER = / wide in [12]\d$/;

/** Everything the page says: its text, and what it says to whoever hears it or points at it. */
const words = (page: Page) => page.evaluate(() => [
  document.body.innerText,
  ...[...document.querySelectorAll("[aria-label], [title], [placeholder]")]
    .flatMap((el) => ["aria-label", "title", "placeholder"].map((name) => el.getAttribute(name) ?? "")),
].join("\n"));

for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`every screen fits a phone and speaks of this edition alone, in ${locale}`, async ({ page }, info) => {
    test.skip(info.project.name !== "phone", "a phone's widths");
    const say = (key: string, vars?: Record<string, string | number>) => t(key, vars, locale);
    const dialog = page.getByRole("dialog");
    /** The screen as it stands, at each width. `within`: what is drawn over the rest. */
    const holds = async (screen: string, within = "body") => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        expect.soft((await misfits(page, within)).filter((one) => !FINGER.test(one)), `${screen}, at ${width}px`).toEqual([]);
        const lines = (await words(page)).split("\n");
        const priced = OF_ENERGY.map((key) => say(key));
        expect.soft(lines.filter((one) => NOT_HERE[locale].test(besides(one, priced))), `${screen}, at ${width}px`).toEqual([]);
        expect.soft(lines.filter((one) => OF_MONEY[locale].test(one)), `money in ${screen}, at ${width}px`).toEqual([]);
      }
    };
    await page.emulateMedia({ reducedMotion: "reduce" });
    await speaks(page, locale);

    await open(page, "/");
    await expect(page.getByText(say("home.emptyState.title"))).toBeVisible();
    await holds("the home page, empty");
    await page.locator("main").getByTitle(say("home.libraryTitle"), { exact: true }).click();
    await expect(dialog.getByText(say("cards.libraryModal.description"))).toBeVisible();
    await holds("the library", "dialog[open]");

    const card = await makeCard(page, { name: "Juno", tags: ["sea", "night"], alternate_greetings: ["The lamp went out."] });
    await open(page, "/");
    await expect(page.getByRole("heading", { name: "Juno" })).toBeVisible();
    await holds("the home page");
    await open(page, `/characters/${card.id}`);
    await page.getByRole("button", { name: say("characters.detail.nextGreeting") }).click();
    await holds("a card's page");
    await page.getByRole("button", { name: say("characters.detail.startConversationButton") }).click();
    await expect(dialog.getByText(say("cards.startChatModal.openingShown", { index: 2, count: 2 }))).toBeVisible();
    await expect(dialog.getByRole("button", { name: say("cards.startChatModal.enterButton") })).toBeEnabled();
    await holds("the start of a conversation", "dialog[open]");

    // Longer than the AI rereads, so that the way says how much of it it rereads.
    const said = Array.from({ length: 40 }, (_, i) => `${i === 20 ? "A moonstone." : `Line ${i}.`} ${"The waves come and go. ".repeat(110)}`);
    const convo = await conversationWith(page, said, { name: "Wilhelmina" });
    await seed(page, async ({ data }, id) => {
      await data.conversations.update(id, { play_style: "maximum" });
      await data.memories.create(id, { content: "She keeps the key." });
    }, convo.id);
    await open(page, "/chat");
    const field = page.getByRole("searchbox", { name: say("chatList.searchPlaceholder") });
    await field.fill("moonstone");
    await expect(page.locator("main mark")).toBeVisible();
    await holds("the list, searched");
    await field.fill("xyzzy");
    await expect(page.getByText(say("chatList.noMatch"))).toBeVisible();
    await holds("the list, nothing found");
    await field.fill("");
    await page.getByRole("button", { name: say("common.delete") }).click();
    await expect(page.getByRole("alertdialog")).toContainText(say("chatList.factCount", { count: 1 }));
    await holds("the deletion of a conversation", "[role=alertdialog]");

    await open(page, `/chat/${convo.id}`);
    const chip = page.locator("[data-way-chip]");
    await expect(chip).toContainText("41");
    await page.getByRole("button", { name: say("chat.browse") }).click();
    await expect(page.getByRole("button", { name: say("chat.toStart") })).toBeVisible();
    await holds("a conversation, its menu open");
    await page.getByRole("button", { name: say("chat.search.open") }).click();
    await page.getByRole("searchbox").fill("moonstone");
    await expect(page.getByRole("search").getByRole("status")).toHaveText(say("chat.search.count", { index: 1, count: 1 }));
    await holds("the search in a story");
    await page.keyboard.press("Escape");
    await chip.click();
    await expect(dialog.getByRole("listitem")).toHaveCount(4);
    await dialog.getByText(say("ways.sheet.adjust")).click();
    await holds("the ways of a conversation", "dialog[open]");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: say("chat.header.memorySettingsAriaLabel") }).click();
    await expect(page.locator("[data-fact]")).toHaveCount(1);
    await holds("the panel", "aside:has(textarea)");

    // A way changed to reread it all, beside the one that always does.
    await seed(page, ({ data }) => data.ways.update("light", { history_limit: 0 }));
    await open(page, "/settings");
    await expect(page.getByText(say("ways.names.maximum"), { exact: true })).toBeVisible();
    await expect(page.getByText(say("ways.made.readingAll@anna"))).toBeVisible();
    await holds("the settings");
    await open(page, "/settings/way/maximum");
    await page.getByText(say("ways.advanced")).click();
    await holds("a way's page");
    await open(page, "/characters/new");
    await expect(page.getByText(say("characters.assist.heading"))).toBeVisible();
    await page.getByRole("button", { name: say("characters.form.advancedSettingsToggle") }).click();
    await holds("a new card");
  });

  test(`the screens of Spending fit a phone, at the largest text too, and speak of Energy, in ${locale}`, async ({ page }, info) => {
    test.skip(info.project.name !== "phone", "a phone's widths");
    test.slow();
    const say = (key: string, vars?: Record<string, string | number>) => t(key, vars, locale);
    const own = (key: string) => say(`${key}@anna`);
    const dialog = page.getByRole("dialog");
    const priced = OF_ENERGY.map((key) => say(key));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await speaks(page, locale);
    const title = "An evening at the lighthouse, the night the lamp went out";
    const convo = await conversationWith(page, ["Is there bread?", "There is."], { name: "Wilhelmina von Hohenstein" });
    await seed(page, ({ data }, { id, title }) => data.conversations.update(id, { title }), { id: convo.id, title });
    await spent(page, { id: convo.id, title, character: { id: convo.character_id, name: "Wilhelmina von Hohenstein" } }, 30,
      // Amounts of every width: of two figures most days, of 132.67 in all today, and of 130,000 the day before.
      [132.36, 129_999.69]);

    /** The screen as it stands: at each width, then with a root of 32px, as the largest text of a phone
     *  sets it. `holding`: what it must say, its words as this edition has them. */
    const holds = async (screen: string, holding: string[] = [], within = "body") => {
      for (const [width, root] of [[390, "16px"], [320, "16px"], [320, "32px"]] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), root);
        // With motion reduced each change is a transition of a hundredth of a millisecond: over a frame later.
        await page.waitForFunction((size) => getComputedStyle(document.documentElement).fontSize === size, root);
        const where = `${screen}, at ${width}px, a root of ${root}`;
        // Of Spending every word is looked at, its amounts above all: longer than one of money, and said large.
        const spending = page.url().includes("/spending");
        const found = await misfits(page, spending && within === "body" ? "main" : within, { words: spending || within.includes("data-spent-line") });
        expect.soft(found.filter((one) => !FINGER.test(one)), where).toEqual([]);
        const said = await words(page);
        for (const one of holding) expect.soft(said.toLowerCase(), where).toContain(one.toLowerCase());
        const lines = said.split("\n");
        expect.soft(lines.filter((one) => NOT_HERE[locale].test(besides(one, priced))), where).toEqual([]);
        expect.soft(lines.filter((one) => OF_MONEY[locale].test(one)), `money in ${where}`).toEqual([]);
        // Spending names the models: elsewhere, "the AI" is the one there is.
        if (spending) expect.soft(lines.filter((one) => /(?<!\p{L})(AIs?|IAs?|KIs?)(?!\p{L})/u.test(one)), `an AI in ${where}`).toEqual([]);
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ""));
      await page.setViewportSize({ width: 390, height: 800 });
    };
    /** Spending opened there anew: the page already open would keep the cut it was on. */
    const anew = async (route: string) => {
      await open(page, route);
      await page.reload();
      await expect(page.locator("[data-total]")).toContainText("Energy");
    };

    await open(page, "/spending?per=30");
    await expect(page.locator("[data-total]")).toContainText("Energy");
    await holds("a month by model", [own("ai.priceNone"), own("spending.cut.model"), own("spending.free.title"), own("spending.free.service"), own("spending.outside").split("{money}")[1]]);
    await page.getByRole("button", { name: say("spending.bars.before") }).click();
    await holds("the bar of the day before", ["130"]);
    await page.getByText(say("spending.how.title")).click();
    await holds("how it is counted", [own("spending.how.text"), own("spending.source.reported"), own("spending.source.computed_read")]);
    for (const per of ["7", "month", "last", "all"]) {
      await page.getByRole("button", { name: say(`spending.period.${per}`), exact: true }).click();
      await expect(page.locator("main [aria-busy=true]")).toHaveCount(0);
      await holds(`the period ${per}`);
    }
    for (const cut of ["card", "conversation", "use"]) {
      await page.getByRole("button", { name: say(`spending.cut.${cut}`), exact: true }).click();
      await holds(`the cut ${cut}`, [own("spending.filter.all")]);
    }

    for (const [cut, key, holding] of [
      ["model", "qwen3.8-flash", [own("spending.detail.read"), `Energy${say("money.measured").split(/\{\w+\}/)[1]}`]],
      ["model", "unlisted-model", [own("ai.priceNone")]],
      ["card", convo.character_id, [own("spending.detail.models"), own("ai.priceNone")]],
      ["conversation", convo.id, [own("spending.detail.models"), own("spending.detail.growthWhy"), ...own("spending.detail.growth").split(/\{\w+\}/)]],
      ["conversation", "0".repeat(32), [say("spending.forget"), own("ai.free").replace("\u00a0", " ")]],
      ["use", "reply", [own("spending.detail.models")]],
    ] as const) {
      await anew(`/spending?per=30&cut=${cut}&key=${key}`);
      await expect(page.locator("[data-line-detail] h3").first()).toBeVisible();
      await expect(dialog.getByRole("button", { name: say("spending.setPrice") })).toHaveCount(0);
      await holds(`a ${cut} opened`, [...holding], "[data-line-detail]");
    }

    await anew("/spending?per=30");
    await page.getByRole("button", { name: say("spending.clear.open") }).click();
    await dialog.getByRole("radio", { name: say("spending.clear.all") }).click();
    await expect(dialog.locator("[aria-live=polite]")).toContainText("120");
    await holds("the clear", [own("spending.clear.count").split("{last}")[1]], "dialog[open]");
    await page.keyboard.press("Escape");

    await open(page, "/settings");
    await expect(page.locator("[data-spent-line]")).toContainText("Energy");
    await holds("its section of the settings", [say("spending.title")], "section:has([data-spent-line])");
    await open(page, `/characters/${convo.character_id}`);
    await expect(page.locator("[data-spent-line]")).toContainText("Energy");
    await holds("a card's page");
    await holds("its line of Spending", [], "[data-spent-line]");
    await open(page, `/chat/${convo.id}`);
    await page.getByRole("button", { name: say("chat.header.memorySettingsAriaLabel") }).click();
    await expect(page.locator("[data-spent-line]")).toContainText("Energy");
    await holds("the panel", [], "aside:has(textarea)");
    await holds("its line of Spending", [], "[data-spent-line]");
    await open(page, "/chat");
    await page.getByRole("button", { name: say("common.delete") }).click();
    await expect(page.getByRole("alertdialog")).toContainText(say("spending.kept"));
    await holds("the deletion of a conversation", [say("spending.forgetTick")], "[role=alertdialog]");
  });
}

/** How many words each line of this text holds, as it is drawn. */
const lineWords = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => {
  const tops: number[] = [];
  const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    for (const word of node.textContent!.matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      tops.push(Math.round(range.getBoundingClientRect().top));
    }
  }
  const lines = new Map<number, number>();
  for (const top of tops) lines.set(top, (lines.get(top) ?? 0) + 1);
  return [...lines.values()];
});

for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`the sentence under the home page's title leaves no word alone on its last line, in ${locale}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the widths are set here");
    await speaks(page, locale);
    await open(page, "/");
    await expect(page.getByText(t("home.hero.subtitle@anna", undefined, locale))).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 360, 390, 430, 768, 1024, 1280, 1664]) {
      await page.setViewportSize({ width, height: 820 });
      const lines = await lineWords(page, "main header p");
      expect.soft(lines.at(-1), `${lines.join(" + ")} words, at ${width}px`).toBeGreaterThan(1);
    }
  });

  test(`what a fact says of its message keeps its number beside its word, in ${locale}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the widths are set here");
    await speaks(page, locale);
    const convo = await conversationWith(page, Array.from({ length: 12 }, (_, n) => `Line ${n}.`));
    // Facts one letter longer each, so that a line ends at every place of what follows one of them.
    const sentence = "At noon the tide comes in over the causeway and she waits for the ferry by the door";
    const facts = Array.from({ length: 48 }, (_, n) => ({ content: sentence.slice(0, 34 + n).trim() + ".", turn: 10 }));
    await seed(page, async ({ data }, { id, facts }) => {
      const { store, change } = window.evermindFake!;
      await change(() => store.model.queue("complete", { pieces: [JSON.stringify({ facts, summary: "So far." })] }));
      await data.memories.extract(id);
    }, { id: convo.id, facts });
    await open(page, `/chat/${convo.id}`);
    const badges = page.locator("[data-fact] [id$='-turn']");
    const opener = page.getByRole("button", { name: t("chat.header.memorySettingsAriaLabel", undefined, locale) });
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 820 });
      // Beside the story on a computer, over it on a phone.
      if (await opener.isVisible()) await opener.click();
      await expect(badges.first()).toBeVisible();
      const rows = await badges.evaluateAll((all) => all.map((badge) => ({ said: badge.parentElement!.textContent, lines: badge.getClientRects().length })));
      expect(rows.length, "facts with a badge").toBeGreaterThan(30);
      expect.soft(rows.filter((row) => row.lines !== 1), `at ${width}px`).toEqual([]);
    }
  });
}
