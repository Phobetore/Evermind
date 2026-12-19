import { expect, test, type Page } from "@playwright/test";
import { misfits, t } from "../e2e/fixtures";
import { NOT_HERE } from "../src/i18n/edition.fixture";
import { conversationWith, makeCard, open, seed, speaks } from "./fixtures";

/** The screens of this edition opened in each of its languages, on a phone of 390 px then of 320:
 *  nothing runs past an edge, and nothing speaks of My AIs, of a server, of one AI among several or
 *  of a price, where the platform provides the one AI there is. */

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
        const line = (await words(page)).split("\n").filter((one) => NOT_HERE[locale].test(one));
        expect.soft(line, `${screen}, at ${width}px`).toEqual([]);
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
}
