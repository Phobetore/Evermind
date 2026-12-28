import { expect, test, type Locator, type Page } from "@playwright/test";
import { eachScreen, labelsThatPress, tooSmall, underTheEdges, type Made } from "../e2e/phone";
import { misfits, t } from "../e2e/fixtures";
import { conversationWith, open, seed, speaks, spent, withPortrait } from "./fixtures";

/** The narrowest frame the platform gives an app on a phone. */
test.use({ viewport: { width: 320, height: 640 } });

test("nothing scrolls sideways at 320 px", async ({ page }) => {
  const convo = await conversationWith(page, ["A question with a word far too long to fit: " + "x".repeat(80), "An answer."], {
    name: "A name long enough to run past the edge of a narrow phone",
  });
  await withPortrait(page, convo.character_id);
  const title = `An evening ${"y".repeat(80)}`;
  await seed(page, ({ data }, { id, title }) => data.conversations.update(id, { title }), { id: convo.id, title });
  await spent(page, { id: convo.id, title, character: { id: convo.character_id, name: "A name long enough to run past the edge of a narrow phone" } }, 3);

  for (const route of [
    "/", "/chat", `/chat/${convo.id}`, `/characters/${convo.character_id}`, `/characters/${convo.character_id}/edit`,
    "/characters/new", "/personas", "/settings", "/settings/way/balanced",
    "/spending", "/spending?cut=card", "/spending?cut=conversation", "/spending?cut=use",
    "/spending?cut=model&key=qwen3.8-flash", `/spending?cut=card&key=${convo.character_id}`, `/spending?cut=conversation&key=${convo.id}`,
  ]) {
    await open(page, route);
    // Spending already open would keep the cut it was on.
    if (route.startsWith("/spending")) await page.reload();
    if (route.includes("key=")) await expect(page.locator("[data-line-detail] h3").first()).toBeVisible();
    await expect(page.locator("main")).not.toBeEmpty();
    // What a page draws once its data has come.
    await page.waitForLoadState("networkidle");
    // The document never grows wider: the shell hides what overflows it, and a page scrolls inside
    // `main` and the boxes made to scroll up and down. Those are what must not scroll sideways;
    // the rows made to scroll sideways (tags, code) are not among them.
    const { measured, wider } = await page.evaluate(() => {
      const boxes = [document.scrollingElement!, ...document.querySelectorAll<HTMLElement>(".overflow-y-auto")];
      return {
        measured: boxes.map((box) => box.tagName.toLowerCase()),
        wider: boxes.filter((box) => box.scrollWidth > box.clientWidth).map((box) => box.tagName.toLowerCase() + "." + box.className),
      };
    });
    expect(measured, `${route} scrolls inside main`).toContain("main");
    expect(wider, `${route} scrolls sideways`).toEqual([]);
  }
});

// The phone's own text, then the largest it sets, which a page draws from a root twice as large.
for (const locale of ["en", "fr", "de", "es"]) {
  test(`what a conversation is, and what is done with a message, are said whole at 320 px, in ${locale}`, async ({ page, hasTouch }) => {
    test.skip(!hasTouch, "a phone's width, and what is drawn under a finger");
    const say = (key: string) => t(key, undefined, locale);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const convo = await conversationWith(page, ["Is there bread?", "There is."], { name: "Wilhelmina von Hohenstein", kind: "scenario" });
    // The store finds a message in a conversation it has read.
    await seed(page, async ({ data }, id) => data.messages.branch((await data.conversations.get(id)).messages!.at(-1)!.id), convo.id);
    await speaks(page, locale);
    const holds = async (screen: string, within: string) => {
      // The ordinary one last, which the page keeps.
      for (const root of ["32px", "16px"]) {
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), root);
        // A button goes from one size to the other by transitions, each over in a moment, but one sets off the next:
        // measured before the last, it still has the size of the other root.
        await page.evaluate(async () => {
          const moving = () => document.getAnimations().filter((one) => one instanceof CSSTransition);
          do {
            await Promise.allSettled(moving().map((one) => one.finished));
            await new Promise((framed) => requestAnimationFrame(framed));
          } while (moving().length > 0);
        });
        expect.soft(await misfits(page, within, { words: true }), `${screen}, a root of ${root}`).toEqual([]);
      }
    };

    await open(page, "/chat");
    const branch = page.locator("main a", { hasText: say("chatList.forkedBadge") });
    await branch.getByRole("heading").click();
    await page.locator("textarea").first().fill("Not sent yet");
    await open(page, "/chat");
    // Each in words: its icon says it to nobody, and no finger can point at it to be told.
    for (const badge of ["chat.panel.kindScenario", "chatList.forkedBadge", "chatList.draftBadge"]) {
      await expect(branch.getByText(say(badge), { exact: true })).toBeVisible();
      expect((await branch.getByText(say(badge), { exact: true }).boundingBox())!.width, `${badge} is said to a screen reader alone`).toBeGreaterThan(20);
    }
    await holds("the badges", "main a:has(h2):has([title])");
    await page.getByRole("button", { name: say("chatList.renameLabel") }).first().click();
    await holds("a conversation being renamed", "main");

    await open(page, `/chat/${convo.id}`);
    await page.locator("[data-message-id]").last().getByTitle(say("chat.message.editTitle"), { exact: true }).click();
    await holds("a message being changed", "[data-message-id]:has(textarea) [data-message-text]");
    const column = (await page.locator("[data-message-text]:has(textarea)").boundingBox())!;
    for (const name of [say("common.save"), say("common.cancel")]) {
      const button = (await page.locator("[data-message-text]").getByRole("button", { name, exact: true }).boundingBox())!;
      expect(button.x + button.width, `${name} is out of the message's column`).toBeLessThanOrEqual(column.x + column.width + 0.5);
    }
    await page.getByTitle(say("chat.header.renameTitle"), { exact: true }).click();
    await holds("the title being changed", "header");
  });
}

/** The library of a person who has been playing: what each of the main screens draws at its fullest. */
async function played(page: Page): Promise<Made> {
  const name = "Wilhelmina von Hohenstein";
  const title = "An evening at the lighthouse, the night the lamp went out";
  const convo = await conversationWith(page, ["Is there bread?", "There is, and *the lamp* is lit.", "Then I stay."], {
    name, card_rules: 2, tags: ["sea", "night", "slow", "mystery"], creator: "Somebody", creator_notes: "Play her slowly.",
    alternate_greetings: ["The lamp was still warm.", "Rain ran down the glass."],
    lore_entries: [{ keys: ["lamp", "lighthouse"], content: "It has been out for ten years." }],
  });
  await withPortrait(page, convo.character_id);
  await seed(page, async ({ data, story }, { id, title, card }) => {
    await data.conversations.update(id, { title, summary: "They met at the lighthouse." });
    // Two versions of the last reply, for the arrows between them.
    const last = { id: crypto.randomUUID().replace(/-/g, ""), role: "assistant", variants: ["*She sets the table.* Sit.", "Another."], active_index: 0, meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00" };
    await story.append(id, last as never, last.id);
    for (const content of ["She keeps the key.", "The ferry runs on Tuesdays only.", "He takes no sugar."]) await data.memories.create(id, { content });
    const [first] = await data.memories.list(id);
    await data.memories.remove(first.id);
    await data.personas.create({ name: "Owen Lichtenstein", description: "A tired traveller.", is_default: true });
    await data.conversations.create({ character_id: card } as never);
  }, { id: convo.id, title, card: convo.character_id });
  await spent(page, { id: convo.id, title, character: { id: convo.character_id, name } }, 3);
  return { card: convo.character_id, name, convo: convo.id, title };
}

// The platform's page is as wide and high as the phone, and its keyboard opens over the frame without a word
// to it. No emulation opens one: here the window gets shorter around a frame that keeps its height, whose
// foot is then as far out of sight.
test.describe("under a phone's keyboard", () => {
  test.skip(({ hasTouch }) => !hasTouch, "a computer's keyboard hides nothing");
  const [WIDTH, TALL, LEFT] = [390, 812, 457];

  const opened = async (page: Page, route: string) => {
    await page.setViewportSize({ width: WIDTH, height: TALL });
    await page.goto("/frame.html");
    await page.locator("iframe").evaluate((frame: HTMLIFrameElement, { src, tall }) => {
      frame.style.height = `${tall}px`;
      frame.src = src;
    }, { src: `./index.html#${route}`, tall: TALL });
    return page.frameLocator("iframe");
  };
  /** The keyboard up under this field, and what must then be over it. */
  const typedIn = async (page: Page, field: Locator, seen: Locator) => {
    await field.tap();
    await page.setViewportSize({ width: WIDTH, height: LEFT });
    await expect(async () => {
      const box = (await seen.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(LEFT + 0.5);
    }).toPass({ timeout: 5_000 });
  };

  test("the box a message is typed in comes up over it with the row under it", async ({ page }) => {
    const convo = await conversationWith(page, ["Is there bread?", "There is."]);
    const app = await opened(page, `/chat/${convo.id}`);
    await typedIn(page, app.locator("textarea").first(), app.locator("[data-chat-input]"));
    await expect(app.locator("[data-way-chip]")).toBeInViewport({ ratio: 1 });
  });

  test("so does a field at the foot of a form, clear of the bar", async ({ page }) => {
    const app = await opened(page, "/characters/new");
    await app.getByRole("button", { name: "Advanced settings" }).click();
    const field = app.getByLabel("Version", { exact: true });
    await field.evaluate((el) => el.scrollIntoView({ block: "end" }));
    await typedIn(page, field, field);
    const [box, bar] = [(await field.boundingBox())!, (await app.getByRole("navigation").boundingBox())!];
    expect(box.y + box.height, "the bar is over the field").toBeLessThanOrEqual(bar.y + 0.5);
  });
});

test.describe("under a finger", () => {
  test.skip(({ hasTouch }) => !hasTouch, "a phone is where thumbs are");
  test.beforeEach(({ page }) => page.emulateMedia({ reducedMotion: "reduce" }));

  // The narrowest phone, and a tablet held upright, where the layout is the computer's.
  for (const [width, height] of [[320, 568], [768, 1024]]) {
    test(`every control of every screen answers across 44 px at ${width}px`, async ({ page }) => {
      test.slow();
      const made = await played(page);
      await page.setViewportSize({ width, height });
      const found: string[] = [];
      await eachScreen(page, made, async (screen, within) => {
        const wrong = [...await tooSmall(page, within), ...await labelsThatPress(page)];
        found.push(...wrong.map((one) => `${screen}: ${one}`));
      });
      expect(found).toEqual([]);
    });
  }
});

// The platform's mobile shell gives the app the whole screen, and says what its edges take in variables of
// its own, on the page: a phone held upright, then on its side.
for (const [held, size, edges] of [
  ["upright", { width: 390, height: 844 }, { top: 47, right: 0, bottom: 34, left: 0 }],
  ["on its side", { width: 844, height: 390 }, { top: 0, right: 47, bottom: 21, left: 47 }],
] as const) {
  test(`nothing is drawn under the edges of a phone held ${held}`, async ({ page, hasTouch }) => {
    test.skip(!hasTouch, "a phone is what has edges");
    test.slow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const made = await played(page);
    await page.setViewportSize(size);
    await page.addInitScript((edges) => document.addEventListener("DOMContentLoaded", () => {
      for (const [side, px] of Object.entries(edges)) document.documentElement.style.setProperty(`--anna-safe-area-${side}`, `${px}px`);
    }), edges);
    const found: string[] = [];
    await eachScreen(page, made, async (screen, within) => {
      found.push(...(await underTheEdges(page, edges, within)).map((one) => `${screen}: ${one}`));
    });
    expect(found).toEqual([]);
  });
}
