import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { addModel, chat, conversationWithReply, makeCharacter, makeConversation, MOCK, openPanel, panelOpener, settled, t, withPortrait } from "./fixtures";
import { eachScreen, labelsThatPress, tooSmall, underTheEdges, type Made } from "./phone";

/**
 * Small controls on a touch screen, which has no hover to show them, and a thumb that misses a
 * control 14px across.
 * "Reachable" is what the page says is under a finger at the edge of the 44px square around a
 * control, not the size of its picture; and that area must not end up over a neighbour's.
 */

const FACTS = ["Mira keeps the key.", "The ferry runs on Tuesdays only.", "She does not take sugar."];

async function withFacts(request: APIRequestContext) {
  const convo = await conversationWithReply(request);
  for (const content of FACTS) {
    await request.post(`${API}/api/conversations/${convo.id}/memories`, { data: { content } });
  }
  return convo as { id: string; character_id: string };
}

/** A conversation as most of them are named: after the first message, cut at 60
 *  characters, which on a phone is more than the title has room for. */
async function withALongTitle(request: APIRequestContext) {
  const convo = await makeConversation(request);
  await chat(request, {
    conversation_id: convo.id, mode: "send",
    content: "I came as soon as I could, and I brought everything you asked me for, so tell me what you owe me.",
  });
  const { title } = await (await request.get(`${API}/api/conversations/${convo.id}`)).json();
  expect(title.length, "the title is not long enough to test with").toBeGreaterThan(40);
  return convo as { id: string; character_id: string };
}

/** What each of the main screens draws at its fullest: a card with a portrait, and a conversation with it. */
async function played(request: APIRequestContext): Promise<Made> {
  const name = `Wilhelmina ${Date.now()}`;
  const title = `An evening at the lighthouse, ${name}`;
  const convo = await makeConversation(request, {
    name, card_rules: 2, tags: ["sea", "night", "slow", "mystery"], creator: "Somebody", creator_notes: "Play her slowly.",
    alternate_greetings: ["The lamp was still warm.", "Rain ran down the glass."],
    lore_entries: [{ keys: ["lamp", "lighthouse"], content: "It has been out for ten years." }],
  });
  await withPortrait(request, convo.character_id);
  await chat(request, { conversation_id: convo.id, mode: "send", content: "Is there bread?" });
  await chat(request, { conversation_id: convo.id, mode: "regenerate" });
  for (const content of FACTS) await request.post(`${API}/api/conversations/${convo.id}/memories`, { data: { content } });
  const [first] = await (await request.get(`${API}/api/conversations/${convo.id}/memories`)).json();
  await request.delete(`${API}/api/memories/${first.id}`);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title } });
  return { card: convo.character_id, name, convo: convo.id, title };
}

/** What the page says is under a point, for the middle of the control and for
 *  the edge of a 44px square around it, on each side. The points are one pixel
 *  inside that square, and the diagonals further in so that a rounded corner
 *  does not count against it. Anything that is not the control, or in it, is
 *  something that would take the touch. */
async function whatTakesTheTouch(control: Locator): Promise<string[]> {
  return control.evaluate((el) => {
    // To the middle of the screen: at the edge there may be a bar over it.
    el.scrollIntoView({ block: "center", inline: "center" });
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const stolen: string[] = [];
    for (const [dx, dy] of [[0, 0], [-21, 0], [21, 0], [0, -21], [0, 21], [-18, -18], [18, -18], [-18, 18], [18, 18]]) {
      const hit = document.elementFromPoint(x + dx, y + dy);
      // A label is answered by the control it labels, and the other way round.
      const labelled = hit?.closest("label")?.control === el;
      if (!hit || !(el.contains(hit) || labelled)) {
        stolen.push(`(${dx},${dy}) goes to ${hit ? hit.tagName.toLowerCase() + "." + String(hit.className).split(" ")[0] : "nothing"}`);
      }
    }
    return stolen;
  });
}

async function expectReachable(control: Locator, what: string) {
  expect(await whatTakesTheTouch(control), `${what} is not reachable across 44x44`).toEqual([]);
}

/** Every visible one of them, up to `max`: the shared database this suite runs
 *  against holds a great many cards and conversations from other tests. None
 *  visible at all is a failure, not a pass: there would be nothing looked at. */
async function expectAllReachable(controls: Locator, what: string, max = 12) {
  const visible = controls.filter({ visible: true });
  const count = Math.min(await visible.count(), max);
  expect(count, `no visible ${what} to look at`).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const one = visible.nth(i);
    const label = (await one.getAttribute("aria-label")) ?? (await one.getAttribute("title")) ?? (await one.textContent()) ?? `#${i}`;
    await expectReachable(one, `${what} "${label?.trim()}"`);
  }
}

/** How much of a control can be seen: its own opacity and that of everything
 *  around it. Animations on the way in make it a moving number, hence the poll. */
function seen(control: Locator) {
  return control.evaluate((el) => {
    let opacity = 1;
    for (let n: Element | null = el; n; n = n.parentElement) opacity *= parseFloat(getComputedStyle(n).opacity);
    return opacity;
  });
}

/** No touch area stuck out of what it belongs to is not something a picture
 *  shows: a box wider than its parent paints over what is beside it. This is
 *  about the elements that carry an added area, and where they are. */
async function expectInsideTheirParents(scope: Locator, what: string) {
  const { found, outside } = await scope.evaluate((root) => {
    const shown = [...root.querySelectorAll<HTMLElement>(".touch-target")]
      .filter((el) => el.getBoundingClientRect().width > 0);
    return {
      found: shown.length,
      outside: shown
        .filter((el) => {
          const own = el.getBoundingClientRect();
          const around = el.parentElement!.getBoundingClientRect();
          return own.left < around.left - 0.5 || own.right > around.right + 0.5
            || own.top < around.top - 0.5 || own.bottom > around.bottom + 0.5;
        })
        .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent ?? "").trim().slice(0, 24)}"`),
    };
  });
  // Nothing found would be nothing looked at.
  expect(found, `${what}: no box with a touch area to look at`).toBeGreaterThan(0);
  expect(outside, `${what}: a box with a touch area is larger than the box it is in`).toEqual([]);
}

async function panelOf(page: Page, id: string) {
  await page.goto(`/#/chat/${id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  const panel = await openPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByText(FACTS[0])).toBeVisible();
  await settled(page, true);
  return panel;
}

async function messagesIn(page: Page, id: string) {
  await page.goto(`/#/chat/${id}`);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  await settled(page, true);
}

test.describe("on a touch screen", () => {
  test.skip(({ isMobile }) => !isMobile, "a phone is where thumbs are");

  // The narrowest phone, one with its keyboard open, and a tablet held upright, whose layout is the computer's.
  for (const [width, height] of [[320, 568], [423, 457], [768, 1024]]) {
    test(`every control of every screen answers across 44 px on ${width} by ${height}`, async ({ page, request }) => {
      test.slow();
      await page.emulateMedia({ reducedMotion: "reduce" });
      const made = await played(request);
      await page.setViewportSize({ width, height });
      const found: string[] = [];
      await eachScreen(page, made, async (screen, within) => {
        const wrong = [...await tooSmall(page, within), ...await labelsThatPress(page)];
        found.push(...wrong.map((one) => `${screen}: ${one}`));
      });
      expect(found).toEqual([]);
    });
  }

  // What this edition alone has: the AIs a person adds, and which of them answers.
  for (const width of [320, 768]) {
    test(`every control of My AIs answers across 44 px at ${width}px`, async ({ page, request }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const convo = await conversationWithReply(request);
      const ai = await addModel(request, { base_url: MOCK, model: "e2e-touched", name: "Touched" });
      await page.setViewportSize({ width, height: 700 });
      const dialog = page.getByRole("dialog");
      const found: string[] = [];
      const look = async (screen: string, within?: string) => {
        await settled(page, true);
        found.push(...(await tooSmall(page, within)).map((one) => `${screen}: ${one}`));
      };
      await page.goto(`/#/settings/ai/${ai.id}`);
      await page.locator("main details > summary").click();
      await look("an AI");
      await page.getByRole("button", { name: t("ai.page.edit"), exact: true }).click();
      await expect(dialog.getByPlaceholder(t("ai.service.keyKeep"))).toBeVisible();
      await look("its service", "dialog[open]");
      await page.goto("about:blank");
      await page.goto(`/#/chat/${convo.id}`);
      await page.locator("[data-ai-chip]").click();
      await expect(dialog.getByRole("button", { name: /Touched/ })).toBeVisible();
      await look("the AIs of a conversation", "dialog[open]");
      expect(found).toEqual([]);
    });
  }

  // Added to a home screen, the page has the whole of it, and the browser says what its edges take.
  test("nothing is drawn under the edges of a phone", async ({ page, request }) => {
    test.slow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const made = await played(request);
    await page.setViewportSize({ width: 390, height: 844 });
    const edges = { top: 47, right: 0, bottom: 34, left: 0 };
    const browser = await page.context().newCDPSession(page);
    await browser.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, topMax: 47, bottom: 34, bottomMax: 34 } });
    const found: string[] = [];
    await eachScreen(page, made, async (screen, within) => {
      found.push(...(await underTheEdges(page, edges, within)).map((one) => `${screen}: ${one}`));
    });
    expect(found).toEqual([]);
  });

  test("the side panel's small controls can be seen and hit", async ({ page, request }) => {
    const convo = await withFacts(request);
    const panel = await panelOf(page, convo.id);

    const rows = panel.locator("div.group\\/fact");
    await expect(rows).toHaveCount(FACTS.length);
    const forget = panel.getByRole("button", { name: "Forget this fact" });
    const pin = panel.getByRole("button", { name: /^Pin/ });
    const close = panel.getByRole("button", { name: "Close panel" });

    // There is no hover to reveal it, and it is there to be used.
    await expect.poll(() => seen(forget.first()), "Forget is not visible without hover").toBeGreaterThan(0.5);

    // Same drawing as before: the reachable area is added to it, not made of it.
    for (const small of [pin.first(), forget.first()]) {
      const box = (await small.boundingBox())!;
      expect(Math.max(box.width, box.height), "a small control has grown").toBeLessThanOrEqual(16);
    }
    expect((await close.boundingBox())!.width, "Close has grown").toBeLessThanOrEqual(30);

    // Reachable across 44x44, every one of them, and not by taking over a
    // neighbour's: a point that belongs to the next row is a touch that goes
    // to the wrong fact.
    await expectReachable(close, "Close");
    await expectAllReachable(pin, "Pin");
    await expectAllReachable(forget, "Forget");
    for (let i = 0; i < FACTS.length; i++) {
      expect((await rows.nth(i).boundingBox())!.height, "a fact row is shorter than a thumb").toBeGreaterThanOrEqual(43.5);
    }

    // Every button in the panel, and the "+" beside the text box for a new fact as wide as a thumb.
    await expectAllReachable(panel.getByRole("button"), "a button in the panel", 60);
    expect((await panel.getByRole("button", { name: "Add fact" }).boundingBox())!.width, "the button for a new fact is narrower than a thumb").toBeGreaterThanOrEqual(43.5);
    await expectInsideTheirParents(panel, "in the panel");

    // And a touch that is not on the picture, but within its square: 18px
    // to the side of the cross.
    const cross = (await forget.first().boundingBox())!;
    await page.touchscreen.tap(cross.x + cross.width / 2 - 18, cross.y + cross.height / 2);
    await expect(rows).toHaveCount(FACTS.length - 1);
    const mark = (await pin.first().boundingBox())!;
    await expect(panel.getByRole("button", { name: "Unpin" })).toHaveCount(0);
    await page.touchscreen.tap(mark.x + mark.width / 2 + 18, mark.y + mark.height / 2);
    await expect(panel.getByRole("button", { name: "Unpin" })).toHaveCount(1);
  });

  test("the actions of a message can be hit, and stay on the screen", async ({ page, request }) => {
    const convo = await withFacts(request);
    // A second variant of the reply, so that the arrows between them are there.
    await chat(request, { conversation_id: convo.id, mode: "regenerate" });
    for (const width of [412, 360, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await messagesIn(page, convo.id);

      const actions = page.locator("[data-message-id] button");
      await expectAllReachable(actions, `a message's action at ${width}px`);

      // Wider than the screen is as bad as too small for it.
      const gone = await page.evaluate((w) =>
        [...document.querySelectorAll<HTMLElement>("[data-message-id] button")]
          .filter((b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().right > w + 0.5)
          .map((b) => b.getAttribute("title") ?? b.getAttribute("aria-label")), width);
      expect(gone, `actions past the right edge at ${width}px`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `the page scrolls sideways at ${width}px`).toBeLessThanOrEqual(width);

      // Where the six of the last reply do not fit on one line they are on two,
      // not five and one on its own.
      const last = page.locator("[data-message-id]").last().locator("button[title]");
      const lines = await last.evaluateAll((buttons) => {
        const perLine = new Map<number, number>();
        for (const b of buttons) {
          const top = Math.round(b.getBoundingClientRect().top);
          perLine.set(top, (perLine.get(top) ?? 0) + 1);
        }
        return [...perLine.values()];
      });
      expect(lines.reduce((a, b) => a + b, 0), "the last reply is missing actions").toBe(6);
      expect(lines.filter((n) => n === 1), `an action on a line by itself at ${width}px: ${lines}`).toEqual([]);
    }
  });

  test("what empties a search answers a finger, and the next words are typed in the same field", async ({ page, request }) => {
    const convo = await conversationWithReply(request);
    const empty = page.getByRole("button", { name: t("common.clearSearch"), exact: true });
    const field = page.getByRole("searchbox");
    const emptied = async (where: string) => {
      await expect(empty, `${where}: nothing to empty yet`).toHaveCount(0);
      await field.fill("the lamp");
      await expectReachable(empty, `what empties ${where}`);
      const [cross, box] = [(await empty.boundingBox())!, (await field.boundingBox())!];
      expect(cross.x + cross.width, `${where}: out of its field`).toBeLessThanOrEqual(box.x + box.width + 0.5);
      await page.touchscreen.tap(cross.x + 6, cross.y + cross.height / 2);
      await expect(field).toHaveValue("");
      await expect(field).toBeFocused();
    };
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/#/chat");
    await emptied("the search of the list");
    await messagesIn(page, convo.id);
    await page.getByRole("button", { name: t("chat.browse"), exact: true }).click();
    await page.getByRole("button", { name: t("chat.search.open"), exact: true }).click();
    await emptied("the search in a story");
  });

  // The box of tags is several controls, a button in each tag before the line typed in.
  test("the page scrolled by a finger put down on a slider leaves its value, and a finger along it still moves it", async ({ page }) => {
    await page.goto("/#/settings");
    const slider = page.getByRole("slider").first();
    await expect(slider).toHaveValue("100");
    /** Where the slider is, once nothing moves it any more: a touch put down before would be beside it. */
    const still = async () => {
      const at = (await slider.boundingBox())!.y;
      await page.waitForTimeout(150);
      expect((await slider.boundingBox())!.y).toBe(at);
      return at;
    };
    // The page may still be growing above it.
    await expect(async () => {
      await slider.evaluate((el) => el.scrollIntoView({ block: "center" }));
      expect(await still()).toBeLessThan(page.viewportSize()!.height);
    }).toPass();
    const finger = await page.context().newCDPSession(page);
    /** From a place of the slider, by what moves the finger away from it in ten steps. */
    const drag = async (from: number, dx: number, dy: number) => {
      const box = (await slider.boundingBox())!;
      const [x, y] = [box.x + box.width * from, box.y + box.height / 2];
      await finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let step = 1; step <= 10; step++) {
        await finger.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * step) / 10, y: y + (dy * step) / 10 }] });
      }
      await finger.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const before = (await slider.boundingBox())!.y;
    await drag(0.8, 0, -160);
    await expect.poll(async () => (await slider.boundingBox())!.y, "the page did not scroll").toBeLessThan(before - 50);
    await expect(slider).toHaveValue("100");
    // The page goes on for a moment after the finger is gone.
    await expect(still).toPass();
    await drag(0.2, 60, 0);
    await expect(slider).not.toHaveValue("100");
  });

  test("a touch on the word Tags, or in the empty part of its box, takes no tag away", async ({ page, request }) => {
    const card = await makeCharacter(request, { tags: ["sea", "night"] });
    await page.goto(`/#/characters/${card.id}/edit`);
    const group = page.getByRole("group", { name: t("characters.form.tagsLabel"), exact: true });
    const typed = group.getByRole("textbox", { name: t("characters.form.tagsLabel"), exact: true });
    const kept = group.getByRole("button", { name: /^Remove/ });
    await expect(kept).toHaveCount(2);
    await settled(page, true);
    await group.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const word = (await group.getByText(t("characters.form.tagsLabel"), { exact: true }).boundingBox())!;
    const box = (await group.locator(".field").boundingBox())!;
    for (const [where, x, y] of [
      ["the word", word.x + 12, word.y + word.height / 2],
      ["the box's corner", box.x + box.width - 5, box.y + 5],
    ] as const) {
      await page.evaluate(() => (document.activeElement as HTMLElement).blur());
      await page.touchscreen.tap(x, y);
      await expect(typed, `${where} does not lead to the line typed in`).toBeFocused();
      await expect(kept, `${where} took a tag away`).toHaveCount(2);
    }
    // And a button named by its tag still takes that one.
    await group.getByRole("button", { name: "Remove sea", exact: true }).tap();
    await expect(kept).toHaveCount(1);
  });

  test("the header of a conversation, and the list of them, can be hit", async ({ page, request }) => {
    const convo = await withFacts(request);
    await messagesIn(page, convo.id);
    await expectAllReachable(page.locator("header a, header button"), "a control in the header");
    await expectInsideTheirParents(page.locator("header"), "in the header");

    await page.goto("/#/chat");
    const rename = page.getByRole("button", { name: "Rename" }).first();
    await expect(rename).toBeVisible();
    await settled(page, true);
    await expect.poll(() => seen(rename), "Rename is not visible without hover").toBeGreaterThan(0.5);
    await expectAllReachable(page.locator("a.group button"), "an action on a conversation in the list");
  });

  test("a long title does not take the buttons beside it", async ({ page, request }) => {
    const convo = await withALongTitle(request);
    for (const width of [412, 390, 360, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await messagesIn(page, convo.id);
      await page.locator("aside:visible:has(textarea)").waitFor({ state: "hidden" });

      // The title is cut, not spread: it is wider than its place, if it is not.
      // By its own title: the avatar beside it has a title too.
      const title = page.getByTitle("Rename conversation");
      // Cut in the part of it that gives way, the words before a branch's number.
      expect(
        await title.locator("span").evaluateAll((spans) => spans.some((span) => span.scrollWidth > span.clientWidth)),
        `the title is not cut at ${width}px, so it is not what is being tested`,
      ).toBe(true);
      await expectInsideTheirParents(page.locator("header"), `with a long title at ${width}px`);
      await expectReachable(title, "the title");

      // And the button beside it opens what it says it opens, by a real touch
      // in the middle of it.
      const opener = panelOpener(page);
      await expectReachable(opener, "the memory and settings button");
      const box = (await opener.boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await expect(page.locator("aside:visible:has(textarea)"), `the button did not open the panel at ${width}px`).toBeVisible();
      await page.locator("aside:visible:has(textarea)").getByRole("button", { name: "Close panel" }).click();

      // While the title is being edited the text box that takes its place is as
      // wide as the box it is in, and stays clear of the button beside it,
      // which is still the button it was.
      const at = (await title.boundingBox())!;
      await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
      const editor = page.locator("header input");
      await expect(editor, `the title did not turn into a text box at ${width}px`).toBeVisible();
      const [field, room, beside] = await Promise.all([
        editor.boundingBox(),
        editor.locator("xpath=..").boundingBox(),
        opener.boundingBox(),
      ]);
      expect(field!.x + field!.width, `the text box for the title is wider than its place at ${width}px`).toBeLessThanOrEqual(room!.x + room!.width + 0.5);
      expect(field!.x + field!.width, `the text box for the title runs under the button beside it at ${width}px`).toBeLessThanOrEqual(beside!.x + 0.5);
      await expectReachable(opener, "the memory and settings button, while the title is edited");
      await page.touchscreen.tap(beside!.x + beside!.width / 2, beside!.y + beside!.height / 2);
      await expect(page.locator("aside:visible:has(textarea)"), `the button did not open the panel while the title was edited at ${width}px`).toBeVisible();
      await page.locator("aside:visible:has(textarea)").getByRole("button", { name: "Close panel" }).click();
    }
  });

});

test.describe("with a mouse", () => {
  test.skip(({ isMobile }) => isMobile, "a mouse is what a laptop has");

  test("what shows on hover still shows on hover, and nothing has grown", async ({ page, request }) => {
    const convo = await withFacts(request);
    const panel = await panelOf(page, convo.id);

    const rows = panel.locator("div.group\\/fact");
    const forget = rows.first().getByRole("button", { name: "Forget this fact" });
    const pin = rows.first().getByRole("button", { name: /^Pin/ });

    // Away from the row it is not there, and over the row it is.
    await page.mouse.move(2, 2);
    await expect(forget).toHaveCSS("opacity", "0");
    await rows.first().hover();
    await expect(forget).toHaveCSS("opacity", "1");
    await page.mouse.move(2, 2);
    await expect(forget).toHaveCSS("opacity", "0");

    // The cross still changes colour over it, with a transition.
    expect(await forget.evaluate((el) => getComputedStyle(el).transitionProperty), "no colour transition on the cross").toContain("color");

    // No reachable area added where a pointer is precise, and no taller rows.
    for (const small of [forget, pin]) {
      const box = (await small.boundingBox())!;
      expect(Math.max(box.width, box.height)).toBeLessThanOrEqual(16);
      expect(await small.evaluate((el) => getComputedStyle(el, "::after").content), "reachable area added on a mouse").toBe("none");
    }
    expect((await rows.first().boundingBox())!.height, "a fact row is taller than it was").toBeLessThan(40);

    // A card's button is for the mouse to find.
    await page.goto("/#/");
    const start = page.getByRole("button", { name: "Start", exact: true }).first();
    await page.mouse.move(2, 2);
    await expect(start).toHaveCSS("opacity", "0");
    await start.locator("xpath=ancestor::a[1]").hover();
    await expect(start).toHaveCSS("opacity", "1");

    // What a finger is given room for, a mouse is not: the browser's own cross in a search, the buttons,
    // the sliders and the box a conversation is renamed in at the size they had.
    const high = async (one: Locator) => (await one.boundingBox())!.height;
    await page.goto("/#/chat");
    await page.getByRole("searchbox").fill("e");
    await expect(page.getByRole("button", { name: t("common.clearSearch"), exact: true })).toHaveCount(0);
    await page.getByRole("searchbox").fill("");
    await page.locator("a.group").first().hover();
    await page.locator("a.group").first().getByRole("button", { name: t("chatList.renameLabel"), exact: true }).click();
    expect(await high(page.locator("a.group input")), "the box to rename in").toBeLessThan(30);
    await page.goto("/#/settings");
    for (const slider of await page.getByRole("slider").all()) expect(await high(slider), "a slider").toBeLessThan(20);
    await page.goto("/#/characters/new");
    expect(await high(page.getByRole("button", { name: t("lorebook.addEntryButton"), exact: true })), "a small button").toBeLessThan(34);

    // A narrow window is not a touch screen: the fields keep their size.
    await page.setViewportSize({ width: 600, height: 800 });
    await page.goto("/#/settings");
    const menu = page.locator("main select.field").first();
    await expect(menu).toBeVisible();
    expect((await menu.boundingBox())!.height, "a menu grew in a narrow window with a mouse").toBeLessThan(42);
  });

});
