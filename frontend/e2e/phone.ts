import { expect, type Page } from "@playwright/test";
import { t } from "./fixtures";

/**
 * What both editions are held to on a phone: the screens a person goes through, and what is measured
 * on each of them. The browser edition's suite walks the same screens, on a store of its own.
 */

/** What the walk is given to walk on: a card with a portrait, tags, other openings and a lorebook, and a
 *  conversation with it whose last reply has two versions, with a fact and a fact forgotten. `title` is
 *  found by the list's search, `name` by the home page's. */
export type Made = { card: string; name: string; convo: string; title: string };

/** Hands `look` each of the main screens in turn, by its name, with the selector of what is on top of it
 *  where that is not the page itself: under a window, a menu or the panel of a phone, the rest hears
 *  nothing. */
export async function eachScreen(
  page: Page, { card, name, convo, title }: Made, look: (screen: string, within?: string) => Promise<void>,
): Promise<void> {
  const main = page.locator("main");
  const dialog = page.getByRole("dialog");
  const press = (key: string, vars?: Record<string, string | number>) =>
    main.getByRole("button", { name: t(key, vars), exact: true });
  const shown = async (screen: string, within?: string) => {
    // Nothing on its way still, but what loops. Asked again and again: the end of an animation held on to
    // may never be told, once what it moved has gone.
    await page.waitForFunction(() => !document.getAnimations()
      .some((one) => one.playState === "running" && one.effect?.getComputedTiming().endTime !== Infinity));
    await look(screen, within);
  };
  /** Drawn anew: a page already open would keep what is open in it. */
  const go = async (route: string) => {
    await page.goto("about:blank");
    await page.goto(`/#${route}`);
    await expect(main).not.toBeEmpty();
    await expect(main.locator("[aria-busy=true]")).toHaveCount(0);
  };
  const close = async () => {
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  };

  await go("/");
  await page.getByPlaceholder(t("home.searchPlaceholder")).fill(name);
  await expect(main.locator(`a[href$="/characters/${card}"]`)).toBeVisible();
  await expect(main.locator("a.card-tile")).toHaveCount(1);
  await shown("the home page");
  await main.getByTitle(t("home.libraryTitle"), { exact: true }).click();
  await expect(dialog.getByRole("heading", { level: 3 }).first()).toBeVisible();
  await shown("the starter library", "dialog[open]");
  await close();
  await main.getByTitle(t("home.importTitle"), { exact: true }).click();
  await dialog.locator("input[type=file]").setInputFiles({
    name: "card.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({
      spec: "chara_card_v2", spec_version: "2.0",
      data: { name: `Imported ${Date.now()}`, description: "Keeps the ferry.", first_mes: "Climb in.", extensions: { of_another_tool: { on: true } } },
    })),
  });
  await expect(dialog.getByRole("button", { name: t("cards.report.save"), exact: true })).toBeVisible();
  await dialog.locator("details > summary").click();
  await shown("the report of an import", "dialog[open]");
  await close();

  await go("/chat");
  await page.getByRole("searchbox").fill(title);
  await expect(main.locator(`a[href*="/chat/${convo}"]`)).toBeVisible();
  await shown("the list of conversations");
  await press("chat.cardSummary.aboutAriaLabel", { name }).first().click();
  await expect(dialog).toBeVisible();
  await shown("a card in short", "dialog[open]");
  await close();
  await press("chatList.renameLabel").first().click();
  await shown("a conversation being renamed");
  await page.keyboard.press("Escape");
  await press("common.delete").first().click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await shown("the question before a deletion", "dialog[open]");
  await page.getByRole("alertdialog").getByRole("button", { name: t("common.cancel"), exact: true }).click();

  await go(`/chat/${convo}`);
  await expect(page.locator("[data-message-id]").last()).toBeVisible();
  await expect(page.locator("[data-way-chip]")).toBeVisible();
  await shown("a conversation");
  await page.locator("[data-message-id]").last().getByTitle(t("chat.message.editTitle"), { exact: true }).click();
  await shown("a message being changed");
  await page.keyboard.press("Escape");
  await page.getByTitle(t("chat.header.renameTitle"), { exact: true }).click();
  await expect(page.locator("header input")).toBeVisible();
  await shown("the title being changed", "header");
  await page.keyboard.press("Escape");
  await press("chat.browse").click();
  await shown("the story's menu", "header [id]:has(> button)");
  await press("chat.search.open").click();
  await page.getByRole("searchbox").fill("the");
  await shown("the search in a story", "[role=search]");
  await page.keyboard.press("Escape");
  await page.locator("[data-way-chip]").click();
  await dialog.getByText(t("ways.sheet.adjust")).click();
  await shown("the way of a conversation", "dialog[open]");
  await close();
  const display = page.locator("header").getByRole("button", { name: t("chat.header.displayAriaLabel"), exact: true });
  // Where the header is narrow, one of the menu's choices.
  if (!await display.isVisible()) await press("chat.browse").click();
  await display.or(page.locator("header").getByRole("button", { name: t("display.title"), exact: true })).filter({ visible: true }).click();
  await expect(dialog.getByRole("slider").first()).toBeVisible();
  await shown("the display of a conversation", "dialog[open]");
  await close();
  const opener = page.getByRole("button", { name: t("chat.header.memorySettingsAriaLabel"), exact: true });
  if (await opener.isVisible()) await opener.click();
  const panel = page.locator("aside:visible:has(textarea)");
  await expect(panel.locator("details").first()).toBeVisible();
  await panel.locator("details:not([open]) > summary").evaluateAll((all) => (all as HTMLElement[]).forEach((one) => one.click()));
  await shown("the panel of a conversation", "aside:has(textarea)");

  await go("/personas");
  await expect(main.getByRole("heading", { level: 1 })).toBeVisible();
  await shown("the personas");
  await press("personas.newPersona").click();
  await expect(dialog).toBeVisible();
  await shown("a new persona", "dialog[open]");
  await close();

  await go("/settings");
  await expect(main.getByRole("slider").first()).toBeVisible();
  await shown("the settings");
  await go("/settings/way/balanced");
  await main.getByText(t("ways.advanced"), { exact: true }).click();
  await shown("a way to play");
  await go("/spending");
  await expect(main.getByRole("heading", { level: 1 })).toBeVisible();
  await shown("the spending");

  await go(`/characters/${card}`);
  await expect(main.getByRole("heading", { level: 1 })).toBeVisible();
  await shown("a card");
  await go(`/characters/${card}?start=1`);
  await expect(dialog.getByRole("combobox").last()).toBeEnabled();
  await shown("the start of a conversation", "dialog[open]");
  await go(`/characters/${card}/edit`);
  await press("characters.form.advancedSettingsToggle").click();
  // The entry's own settings, where the card's rules have some.
  for (const settings of await main.getByRole("button", { name: /^Settings: / }).all()) await settings.click();
  await shown("a card being changed");
  await go("/characters/new");
  await expect(press("characters.form.createButton")).toBeVisible();
  await shown("a new card");
}

/** What a finger presses: every control, and what the page made one of. */
const CONTROLS = "a[href], button, input:not([type=hidden]), select, textarea, summary, "
  + "[role=button], [role=switch], [role=checkbox], [role=radio], [role=tab], [role=slider]";

/** The controls of what is on screen, or within what a selector names, that do not answer a finger across
 *  44 px each way, each said in a line with what does answer: asked of the page point by point, from the
 *  middle of the control outwards, so that an area added around a small drawing counts and one that
 *  something else covers does not. A label answers for its control.
 *
 *  Three things are let be, and nothing else:
 *  - a word of a sentence that is pressed (a link in a text): it is as high as its line, and one higher
 *    would cover the lines around it. WCAG 2.5.8 excepts it too;
 *  - what is drawn nowhere, for a screen reader or the keyboard alone;
 *  - the line typed in within a box drawn as a field: a touch on the box goes to it (TagInput), so that
 *    the box is what is measured. */
export function tooSmall(page: Page, within?: string): Promise<string[]> {
  return page.evaluate(([CONTROLS, within]) => {
    // A pixel short of 44: a box between two pixels answers on 43 of them and two halves.
    const LEAST = 43;
    const root = (within && [...document.querySelectorAll<HTMLElement>(within)].find((el) => el.checkVisibility())) || document.body;
    /** The control that a touch on this element presses. */
    const pressed = (hit: Element | null): Element | null => {
      for (let el = hit; el; el = el.parentElement) {
        if (el instanceof HTMLLabelElement && el.control) return el.control;
        if (el.matches(CONTROLS)) return el;
        if (el === hit && el.matches("div.field")) return el.querySelector("input");
      }
      return null;
    };
    const inSentence = (el: Element) => el.matches("a, button")
      && [...el.parentElement!.childNodes].some((beside) => beside.nodeType === Node.TEXT_NODE && beside.textContent!.trim().length > 1)
      && getComputedStyle(el).display.startsWith("inline") && !el.matches(".btn");
    const found: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>(CONTROLS)) {
      if (el.closest("[inert]") || inSentence(el)) continue;
      // A box to tick is as large as the label that holds it.
      const drawn = el.matches("input[type=checkbox], input[type=radio]") ? el.closest("label") ?? el : el;
      if (!drawn.checkVisibility({ visibilityProperty: true })) continue;
      const own = drawn.getBoundingClientRect();
      if (own.width <= 1.5 || own.height <= 1.5) continue;
      // To the middle of the screen: at its edge there may be a bar over it.
      drawn.scrollIntoView({ block: "center", inline: "center" });
      const box = drawn.getBoundingClientRect();
      const mine = (x: number, y: number) => pressed(document.elementFromPoint(x, y)) === el;
      /** How far it answers each way through a point of it, in all. */
      const through = (x: number, y: number) => {
        if (!mine(x, y)) return [0, 0];
        const reach = (dx: number, dy: number) => {
          let at = 0;
          while (at < 100 && mine(x + dx * (at + 1) * 0.5, y + dy * (at + 1) * 0.5)) at++;
          return at * 0.5;
        };
        return [reach(-1, 0) + reach(1, 0), reach(0, -1) + reach(0, 1)];
      };
      const across = through(box.left + box.width / 2, box.top + box.height / 2);
      if (Math.min(...across) >= LEAST) continue;
      // A row with other controls in it may have one in its middle, and answers beside it.
      const beside = own.width > 2 * LEAST && own.height > LEAST
        && [0.1, 0.3, 0.5, 0.7, 0.9].some((fx) => [0.1, 0.3, 0.7, 0.9].some((fy) =>
          Math.min(...through(box.left + box.width * fx, box.top + box.height * fy)) >= LEAST));
      if (beside) continue;
      const name = el.getAttribute("aria-label") || (el as HTMLInputElement).labels?.[0]?.textContent || el.textContent
        || el.title || el.getAttribute("placeholder") || el.className;
      found.push(`${el.tagName.toLowerCase()} "${name.trim().replace(/\s+/g, " ").slice(0, 50)}" answers across ${across.join(" x ")}`);
    }
    return [...new Set(found)];
  }, [CONTROLS, within] as const);
}

/** The labels whose words press a button, or stand for more than one control: a touch on them presses the
 *  first, which nothing says, and a screen reader hears its name under the wrong one. */
export function labelsThatPress(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll("label")]
    .filter((label) => label.control instanceof HTMLButtonElement
      || label.querySelectorAll("button, input:not([type=hidden]), select, textarea").length > 1)
    .map((label) => `"${label.textContent!.trim().slice(0, 40)}" presses ${label.control?.getAttribute("aria-label") ?? label.control?.tagName}`));
}

/** What a phone's edges take: the status bar and the notch, the rounded corners, the home indicator. */
export type Edges = { top: number; right: number; bottom: number; left: number };

/** What is drawn under the edges of the screen, on what is on it or within what a selector names: a control
 *  or words under the status bar or beside the notch, wherever the page is scrolled; or over the home
 *  indicator once it is scrolled to its end, as the line above may be on its way there. */
export function underTheEdges(page: Page, edges: Edges, within?: string): Promise<string[]> {
  return page.evaluate(async ([CONTROLS, edges, within]) => {
    const root = (within && [...document.querySelectorAll<HTMLElement>(within)].find((el) => el.checkVisibility())) || document.body;
    const [w, h] = [innerWidth, innerHeight];
    /** What each edge takes, as left, top, right and bottom. */
    const bands = {
      top: [0, 0, w, edges.top], left: [0, 0, edges.left, h], right: [w - edges.right, 0, w, h], bottom: [0, h - edges.bottom, w, h],
    };
    const found = new Set<string>();
    const look = (where: string, atEnd: boolean) => {
      const say = (el: Element, box: DOMRect, what: string) => {
        if (box.width <= 1.5 || box.height <= 1.5 || el.closest(".sr-only, [inert]")) return;
        for (const [side, [left, top, right, bottom]] of Object.entries(bands)) {
          if (side === "bottom" && !atEnd) continue;
          const part = [Math.max(box.left, left), Math.max(box.top, top), Math.min(box.right, right), Math.min(box.bottom, bottom)];
          // Two pixels at least: the browser answers for a point just past the edge of a box that cuts.
          if (part[2] - part[0] < 2 || part[3] - part[1] < 2) continue;
          // Only what is seen there: scrolled out of its box, or behind another, it is not.
          const hit = document.elementFromPoint((part[0] + part[2]) / 2, (part[1] + part[3]) / 2);
          if (hit && el.contains(hit)) found.add(`${what} under the ${side} edge, ${where}`);
        }
      };
      for (const el of root.querySelectorAll<HTMLElement>(CONTROLS)) {
        if (!el.checkVisibility({ visibilityProperty: true })) continue;
        say(el, el.getBoundingClientRect(), `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || el.title).trim().slice(0, 30)}"`);
      }
      const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        const around = node.parentElement!;
        if (!node.textContent!.trim() || around.closest("option, textarea, script, style") || !around.checkVisibility({ visibilityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const box of range.getClientRects()) say(around, box, `the words "${node.textContent!.trim().slice(0, 30)}"`);
      }
    };
    const boxes = [root, ...root.querySelectorAll<HTMLElement>("*")]
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
    const was = boxes.map((box) => box.scrollTop);
    const framed = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    look("as it opens", boxes.length === 0);
    for (const box of boxes) box.scrollTop = Math.min(box.scrollTop + 60, box.scrollHeight);
    await framed();
    look("scrolled a little", false);
    for (const box of boxes) box.scrollTop = box.scrollHeight;
    await framed();
    look("at its end", true);
    boxes.forEach((box, n) => (box.scrollTop = was[n]));
    return [...found];
  }, [CONTROLS, edges, within] as const);
}
